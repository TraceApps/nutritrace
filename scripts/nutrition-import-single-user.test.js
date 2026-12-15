/**
 * Single-user mode stores diary rows with user_id NULL, and SQLite never
 * treats two NULLs as a conflict, so ON CONFLICT(date, user_id) cannot
 * update the day. A merge or replace import must change the existing row,
 * not add a second one for the same date (#356); so must an import onto a
 * deleted day and a Withings sync. Duplicates already made are folded into
 * one row at start-up, keeping every part of the day.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-import-single-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'import-single-user-test-only';

const { default: db } = await import('../server/db.js');
const { default: express } = await import('../server/node_modules/express/index.js');
const { default: diary } = await import('../server/routes/diary.js');
const { default: nutritionImport } = await import('../server/routes/nutrition-import.js');
const { default: withings } = await import('../server/routes/withings.js');
const { encrypt } = await import('../server/lib/token-crypto.js');

const app = express();
app.use(express.json());
app.use('/api/diary', diary);
app.use('/api/nutrition-import', nutritionImport);
app.use('/api/wellness/withings', withings);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

const csv = 'Date,Meal,Name,Quantity,Unit,Calories\n2026-04-30,Breakfast,Imported oats,1,cup,150\n';
const importDay = async onDuplicate => {
  const form = new FormData();
  form.append('source', 'spreadsheet');
  form.append('onDuplicate', onDuplicate);
  form.append('file', new Blob([csv], { type: 'text/csv' }), 'day.csv');
  const r = await fetch(`${base}/api/nutrition-import/commit`, { method: 'POST', body: form });
  assert.equal(r.status, 200, await r.text());
};
const names = async () => {
  const day = await fetch(`${base}/api/diary/2026-04-30`).then(r => r.json());
  return day.items.map(i => i.name);
};
const rows = () => db.prepare("SELECT COUNT(*) AS c FROM diary WHERE date = '2026-04-30'").get().c;

test('merge and replace imports update the existing single-user day', async () => {
  const put = await fetch(`${base}/api/diary/2026-04-30`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ name: 'Existing toast', meal: 1, quantity: 1, nutrition: { calories: 80 } }] }),
  });
  assert.equal(put.status, 200);

  await importDay('merge');
  assert.equal(rows(), 1);
  assert.deepEqual(await names(), ['Existing toast', 'Imported oats']);

  await importDay('replace');
  assert.equal(rows(), 1);
  assert.deepEqual(await names(), ['Imported oats']);
});

test('an import onto a deleted day brings it back, still one row', async () => {
  const day = '2026-05-02';
  await fetch(`${base}/api/diary/${day}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ name: 'Gone toast', meal: 1, quantity: 1, nutrition: { calories: 80 } }] }),
  });
  await fetch(`${base}/api/diary/${day}/completion`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ completed: true }),
  });
  await new Promise(r => setTimeout(r, 1100)); // the delete comes a second after the mark
  await fetch(`${base}/api/diary/${day}`, { method: 'DELETE' });
  const form = new FormData();
  form.append('source', 'spreadsheet');
  form.append('onDuplicate', 'merge');
  form.append('file', new Blob([`Date,Meal,Name,Quantity,Unit,Calories\n${day},Breakfast,Imported oats,1,cup,150\n`], { type: 'text/csv' }), 'day.csv');
  const r = await fetch(`${base}/api/nutrition-import/commit`, { method: 'POST', body: form });
  assert.equal(r.status, 200, await r.text());
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM diary WHERE date = ?').get(day).c, 1);
  const got = await fetch(`${base}/api/diary/${day}`).then(x => x.json());
  assert.deepEqual(got.items.map(i => i.name), ['Imported oats'], 'the deleted day comes back with what was imported only');
  assert.equal(db.prepare('SELECT completed_at FROM diary WHERE date = ?').get(day).completed_at, null,
    "the deleted day's completion mark stays deleted, as when the app saves onto it");
});

test('a Withings sync fills the day it already has, not a second row', async (t) => {
  const day = '2026-05-03';
  await fetch(`${base}/api/diary/${day}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ name: 'Lunch', meal: 2, quantity: 1, nutrition: { calories: 500 } }] }),
  });
  db.prepare('INSERT OR REPLACE INTO withings_tokens (user_id, access_token, refresh_token, expires_at) VALUES (0, ?, ?, ?)')
    .run(encrypt('a'), encrypt('r'), new Date(Date.now() + 86400000).toISOString());
  const ts = Math.floor(new Date(`${day}T07:00:00`).getTime() / 1000);
  // Withings' own servers: answered here, never reached.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('withings.net')) return realFetch(url, opts);
    const body = String(url).includes('/measure')
      ? { measuregrps: [{ grpid: 1, date: ts, deviceid: 'd', category: 1, measures: [{ type: 1, value: 80000, unit: -3 }, { type: 6, value: 215, unit: -1 }] }] }
      : {};
    return new Response(JSON.stringify({ status: 0, body }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${base}/api/wellness/withings/sync`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ date: day }),
    });
    assert.equal(r.status, 200, await r.text());
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM diary WHERE date = ?').get(day).c, 1);
  const row = db.prepare('SELECT items, body_stats FROM diary WHERE date = ?').get(day);
  assert.deepEqual(JSON.parse(row.items).map(i => i.name), ['Lunch'], "the day's food stays");
  assert.equal(JSON.parse(row.body_stats).weight_kg, 80, "and the scale's weight joins it");
});

test('duplicate rows already made are folded into the one the app shows, keeping every part of the day', async () => {
  const day = '2026-05-04';
  const ins = db.prepare(`INSERT INTO diary (date, items, body_stats, water, notes, notes_updated_at, completed_at, field_times, deleted_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`);
  // The row the app reads and saves (the lowest id): food, water, a note, a
  // weight corrected to 79 after a Withings copy was made, a waist cleared,
  // marked complete.
  ins.run(day, JSON.stringify([{ uuid: 'a', name: 'Oats', addedAt: '2026-05-04T08:00:00Z' }, { uuid: 'b', name: 'Removed later', addedAt: '2026-05-04T09:00:00Z' }]),
    JSON.stringify({ weight: 79, weight_unit: 'kg' }), JSON.stringify([{ uuid: 'w1', amount: 500 }]), 'Felt good', '2026-05-04T20:00:00Z',
    '2026-05-04 21:00:00', JSON.stringify({ 'body_stats.waist': '2026-05-04T10:00:00.000Z' }), null);
  // A copy a Withings sync or an import added: the old weight and waist, a
  // scale reading, a copy of the oats under a uuid of its own (the uuid
  // backfill gave each copy one), and an egg only it has.
  ins.run(day, JSON.stringify([{ uuid: 'a2', name: 'Oats', addedAt: '2026-05-04T08:00:00Z' }, { uuid: 'e', name: 'Egg', addedAt: '2026-05-04T08:30:00Z' }]),
    JSON.stringify({ weight: 176, weight_unit: 'lb', waist: 90, weight_kg: 80, body_fat_pct: 21 }), '[]', 'Old note', null, null, null, null);
  // A third, deleted long ago: none of it comes back.
  ins.run(day, JSON.stringify([{ uuid: 'x', name: 'Deleted day food' }]), '{}', '[]', 'old', null, null, null, '2026-05-04 07:00:00');
  // From before uuids: two glasses alike in one row are two glasses; their
  // copy in another row is not a third.
  const day2 = '2026-05-06';
  ins.run(day2, '[]', '{}', JSON.stringify([{ amount: 250 }, { amount: 250 }]), null, null, null, null, null);
  ins.run(day2, '[]', '{}', JSON.stringify([{ amount: 250 }]), null, null, null, null, null);
  db.prepare(`INSERT INTO diary_tombstones (user_id, date, kind, uuid) VALUES (NULL, ?, 'item', 'b')`).run(day);
  const keptId = db.prepare('SELECT MIN(id) AS id FROM diary WHERE date = ?').get(day).id;
  // db.js folds them as it opens: open it again.
  const again = (await import('../server/db.js?fold')).default;
  again.close();
  const rows = db.prepare('SELECT * FROM diary WHERE date = ?').all(day);
  assert.equal(rows.length, 1);
  const [r] = rows;
  assert.equal(r.id, keptId, 'the row the app has been showing is the one kept');
  assert.deepEqual(JSON.parse(r.items).map(i => i.name), ['Oats', 'Egg'],
    'one Oats (a copy under another uuid is the same entry), the Egg only the copy had; a removed item stays removed; a deleted row brings nothing back');
  assert.deepEqual(JSON.parse(r.water), [{ uuid: 'w1', amount: 500 }], 'the water stays');
  assert.equal(r.notes, 'Felt good', "the app's note, not the copy's");
  assert.equal(r.completed_at, '2026-05-04 21:00:00');
  assert.deepEqual(JSON.parse(r.body_stats), { weight: 79, weight_unit: 'kg', weight_kg: 80, body_fat_pct: 21 },
    'the corrected weight stays, with its own unit; the cleared waist stays cleared; the scale reading joins it');
  assert.equal(r.deleted_at, null);
  const w2 = db.prepare('SELECT water FROM diary WHERE date = ?').all('2026-05-06');
  assert.equal(w2.length, 1);
  assert.equal(JSON.parse(w2[0].water).length, 2, 'two glasses in the kept row stay two');
});

test('the fold runs after the columns it writes exist, and before the uuid backfill', () => {
  const src = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
  const fold = src.indexOf('// Issue #37: single-user mode (user_id IS NULL) accumulated duplicate diary');
  for (const col of ['completed_at', 'completed_meals', 'field_times', 'notes_updated_at', 'completion_marked_at', 'meal_marks_at']) {
    const added = src.lastIndexOf(`ALTER TABLE diary ADD COLUMN ${col}`);
    assert.ok(added > -1 && added < fold, `${col} is added before the fold`);
  }
  assert.ok(fold < src.indexOf('// ── Diary uuid backfill (Option C'), 'before the uuid backfill');
});

test('an account\'s import onto its deleted day drops that day\'s completion marks too', async () => {
  const u = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('acct', 'x', 'admin')").run().lastInsertRowid);
  const day = '2026-05-05';
  db.prepare(`INSERT INTO diary (user_id, date, items, body_stats, water, completed_at, completion_marked_at, deleted_at, updated_at)
    VALUES (?, ?, '[]', '{}', '[]', '2026-05-05 20:00:00', '2026-05-05T20:00:00.000Z', '2026-05-05 22:00:00', datetime('now'))`).run(u, day);
  const { default: express2 } = await import('../server/node_modules/express/index.js');
  const app2 = express2();
  app2.use((req, _res, next) => { req.user = { id: u, role: 'admin' }; next(); });
  app2.use('/api/nutrition-import', nutritionImport);
  const srv = app2.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  try {
    const form = new FormData();
    form.append('source', 'spreadsheet');
    form.append('onDuplicate', 'merge');
    form.append('file', new Blob([`Date,Meal,Name,Quantity,Unit,Calories\n${day},Breakfast,Imported oats,1,cup,150\n`], { type: 'text/csv' }), 'day.csv');
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/nutrition-import/commit`, { method: 'POST', body: form });
    assert.equal(r.status, 200, await r.text());
  } finally { await new Promise(res => srv.close(res)); }
  const row = db.prepare('SELECT items, completed_at, deleted_at FROM diary WHERE user_id = ? AND date = ?').get(u, day);
  assert.equal(row.deleted_at, null);
  assert.deepEqual(JSON.parse(row.items).map(i => i.name), ['Imported oats']);
  assert.equal(row.completed_at, null);
});
