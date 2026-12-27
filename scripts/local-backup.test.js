/**
 * The Android app without a server: its backup, restoring it, and Clear All
 * Data, through the app's own code (scripts/fixtures/native-sync) as three
 * phones on real SQLite files.
 *
 * - Every table on the phone is in the backup, or listed here with the reason.
 * - A new phone gets everything back, with the diary and meals pointing at
 *   the right foods and the pictures there; restoring twice, or on the phone
 *   the backup was made on, doubles nothing and keeps what was made since.
 * - No key or password is in the file.
 * - A read, a write or a picture that fails says so: no half backup, no half
 *   restore. A file that isn't a backup changes nothing.
 * - An older backup still restores.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, renameSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = new URL('./fixtures/native-sync/', import.meta.url);
const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let skip = false;
try { createRequire(new URL('../server/package.json', import.meta.url))('better-sqlite3'); } catch { skip = 'server packages missing'; }
const dir = mkdtempSync(join(tmpdir(), 'nt-local-backup-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Run `code` on the phone called `name` (its database and files stay between runs). */
function phone(name, code) {
  const script = `
    import * as fs from 'node:fs';
    const { open } = await import(${JSON.stringify(new URL('app.mjs', fixtures).href)});
    const p = await open();
    const dir = ${JSON.stringify(dir)};
    const lb = await import(p.src + 'lib/local-backup.js');
    const { DB } = await import(p.src + 'lib/db.js');
    const { NtApi } = await import(p.src + 'lib/api.js');
    const { Filesystem, Directory } = await import('@capacitor/filesystem');
    const db = await p.dbn.getDb();
    const q = async (sql, v = []) => (await db.query(sql, v)).values;
    const all = async (skip = []) => { const o = {}; for (const t of ['foods', 'meals', 'diary', 'activity_log', 'fasts', 'wellness_data', 'workouts', 'goal_history']) o[t] = (await q('SELECT * FROM ' + t + ' ORDER BY id')).map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !skip.includes(k)))); return o; };
    const save = async (file) => fs.writeFileSync(dir + '/' + file, Buffer.from(await (await lb.exportLocalBackup()).arrayBuffer()));
    const restore = async (file) => { try { return (await lb.importLocalBackup(fs.readFileSync(dir + '/' + file))).counts; } catch (e) { return { failed: e.code || e.message }; } };
    // The web is out of reach, except this one picture.
    globalThis.fetch = async url => { if (String(url) === 'https://pictures.example/oats.png') return new Response(Buffer.from('OATS'), { headers: { 'content-type': 'image/png' } }); throw new Error('offline'); };
    ${code}`;
  const r = spawnSync(process.execPath, ['--import', fileURLToPath(new URL('register.mjs', fixtures)), '--input-type=module', '-e', script],
    { cwd: root, encoding: 'utf8', timeout: 60000, env: { ...process.env, PHONE_DB: join(dir, name), NT_SERVER: '', NT_TOKEN: '' } });
  const line = r.stdout.split('\n').find(l => l.startsWith('RESULT '));
  assert.ok(line, `${name}: ${r.stderr}\n${r.stdout}`);
  return JSON.parse(line.slice(7));
}

const LEFT_OUT = {
  user_settings: 'in settings.json, from where the app reads them, without keys and passwords',
  diary_tombstones: 'what was deleted from a day, for the other devices of a server; a restored entry takes its own away',
  diary_completion_ops: 'marks on their way to a server',
  sync_meta: "this phone's sync bookkeeping and install id",
  sync_log: 'a log',
  coach_messages: 'only with a server, which keeps them',
  coach_recommendations: 'only with a server, which keeps them',
};

test('every table on the phone is in its backup', () => {
  const tables = [...read('src/lib/restore-local.js').match(/BACKUP_TABLES = \[([^\]]*)\]/)[1].matchAll(/'(\w+)'/g)].map(m => m[1]);
  const schema = new Set([...read('src/lib/db-native.js').matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(/g)].map(m => m[1]));
  assert.ok(schema.size >= 15, 'found the schema');
  for (const t of schema) {
    assert.notEqual(tables.includes(t), t in LEFT_OUT, `${t}: add it to BACKUP_TABLES in src/lib/restore-local.js, or to LEFT_OUT here with a reason`);
  }
});

// A phone in use: a deleted food first, so ids don't start at 1.
const FILL = `
  const photo = async (n, data) => (await Filesystem.writeFile({ path: 'uploads/img_179000000000' + n + '_a.png', data: Buffer.from(data).toString('base64'), directory: Directory.Data })).uri;
  const gone = await NtApi.createFood({ name: 'Stale Bread', nutrition: {} });
  const oats = await NtApi.createFood({ name: 'Oats', brand: 'Mill', nutrition: { calories: 380 }, portion: 100, unit: 'g', barcode: '111', categories: ['Grain', 'Breakfast'], alt_units: [{ abbr: 'cup', grams: 80 }], imgUrl: 'https://pictures.example/oats.png' });
  const milk = await NtApi.createFood({ name: 'Milk', nutrition: { calories: 60 }, portion: 100, unit: 'ml', imgUrl: await photo(1, 'MILK') });
  await NtApi.createFood({ name: 'Kefir', nutrition: {}, imgUrl: 'https://offline.example/kefir.jpg' });
  await NtApi.deleteFood(gone.id);
  const base = await NtApi.createMeal({ name: 'Overnight Base', is_recipe: 1, servings: 2, nutrition: {}, items: [{ ...milk, server_id: null, portion: 200, quantity: 1 }] });
  const meal = await NtApi.createMeal({ name: 'Porridge', nutrition: { calories: 500 }, items: [{ ...oats, server_id: null, portion: 80, quantity: 1 }] });
  const install = await p.dbn.dbInstallId(), at = '2026-12-01T08:00:00.000Z';
  const item = (uuid, f, more = {}) => ({ uuid, meal: 0, id: f.id, food_server_id: null, food_device: install, name: f.name, portion: 1, unit: 'g', quantity: 1, nutrition: {}, addedAt: at, ...more });
  await NtApi.saveDiaryDate('2026-12-01', { items: [item('a', oats), item('b', milk, { imgUrl: milk.imgUrl }), item('c', base, { is_recipe: 1 }), item('d', gone)],
    water: [{ uuid: 'w', amount: 250 }], body_stats: { weight: 80, weight_unit: 'kg' }, notes: 'Slept well' });
  await db.run("UPDATE diary SET completed_at = '2026-12-01 21:00:00', completed_meals = '[0,2]' WHERE date = '2026-12-01'");
  await NtApi.createActivity({ date: '2026-12-01', name: 'Walk', kcal: 120, met: 3.5 });
  await NtApi.createActivity({ date: '2026-12-01', name: 'Walk', kcal: 120, met: 3.5 });
  await db.run("INSERT INTO fasts (user_id, start_at, end_at, goal_hours, notes) VALUES (1, '2026-11-30T20:00:00.000Z', '2026-12-01T12:00:00.000Z', 16, 'Easy'), (1, '2026-12-01T20:00:00.000Z', NULL, 18, NULL)");
  await p.dbn.dbUpsertWellness('2026-12-01', 'health_connect', 'steps', 9000, { a: 1 });
  await p.dbn.dbUpsertWellness('2026-12-01', 'garmin', 'steps', 9100, {});
  await p.dbn.dbUpsertWorkoutLocal({ source: 'health_connect', source_id: 's1', date: '2026-12-01', activity_type: 'run', duration_ms: 1000, calories: 300, has_gps: false });
  await p.dbn.dbUpsertSetting('waterGoalMl', 3100);
  await p.dbn.dbCaptureGoalHistory('2026-11-30', { changedAt: '2026-11-30T09:00:00.000Z', changedKeys: ['waterGoalMl'] });
  for (const [k, v] of Object.entries({ waterGoalMl: 3100, appearance: 'dark', forceMobileLayout: true, hiddenNutriments: ['iron'], localUserName: 'Sam', localUserAvatar: await photo(2, 'SELF'),
    aiApiKey: 'SECRET-1', offPassword: 'SECRET-2', ntfyToken: 'SECRET-3', localBackupSchedule: 'daily', u3_waterGoalMl: 5 })) DB.setSetting(k, v);`;

// What the diary and the meals of a phone point at, by name, and their pictures.
const LINKS = `
  const links = async () => {
    const foods = await q('SELECT * FROM foods WHERE deleted_at IS NULL'), meals = await q('SELECT * FROM meals WHERE deleted_at IS NULL');
    const mine = await p.dbn.dbOwnInstallIds();
    const of = i => (i.food_device && !mine.has(i.food_device) ? 'another phone' : (i.is_recipe ? meals : foods).find(f => f.id === i.id)?.name ?? null);
    const pic = u => { const f = String(u || '').startsWith('file://') ? u.slice(7) : null; return f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : u || null; };
    return {
      foods: Object.fromEntries(foods.map(f => [f.name, pic(f.img_url)])),
      diary: (await q('SELECT items FROM diary')).flatMap(d => JSON.parse(d.items)).map(i => [i.name, of(i)]),
      meals: meals.map(m => [m.name, m.is_recipe, m.servings, JSON.parse(m.items).map(i => [i.name, of(i)])]),
      itemPicture: pic(JSON.parse((await q("SELECT items FROM diary WHERE date = '2026-12-01'"))[0].items).find(i => i.uuid === 'b').imgUrl),
      avatar: pic(DB.getSetting('localUserAvatar')),
    };
  };`;

test('a backup moves everything to a new phone, and restoring it twice doubles nothing', { skip }, async () => {
  const made = phone('old', `${FILL}${LINKS}
    await save('one.zip');
    p.done({ rows: await all(['server_base', 'edit_times']), links: await links() });`);
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(readFileSync(join(dir, 'one.zip')));
  const text = (await Promise.all(Object.values(zip.files).filter(f => /\.json$/.test(f.name)).map(f => f.async('string')))).join('\n');
  assert.doesNotMatch(text, /SECRET|aiApiKey|localBackup|u3_/, 'no key, password, backup schedule or other account');
  assert.match(text, /Stale Bread/, 'the diary names a deleted food');

  // Another phone doesn't have this one's files.
  renameSync(join(dir, 'old.app'), join(dir, 'away.app'));
  // A phone that has a food of its own under the first number.
  const moved = phone('new', `${LINKS}
    DB.setSetting('aiApiKey', 'MINE'); DB.setSetting('localBackupSchedule', 'weekly');
    for (const name of ['Rice', 'Beans', 'Corn']) await NtApi.createFood({ name, nutrition: {} });
    const counts = await restore('one.zip'), links1 = await links(), rows = await all();
    const again = await restore('one.zip');
    p.done({ counts, rows, links: links1, again: await all(), files: fs.readdirSync(process.env.PHONE_DB + '.app/files/nutritrace-images').length,
      settings: ['waterGoalMl', 'appearance', 'forceMobileLayout', 'hiddenNutriments', 'localUserName', 'aiApiKey', 'offPassword', 'localBackupSchedule'].map(k => DB.getSetting(k, null)) });`);
  renameSync(join(dir, 'away.app'), join(dir, 'old.app'));
  assert.deepEqual(moved.counts, { foods: 3, recipes: 1, meals: 1, diary: 1, activity: 2, fasts: 2, wellness: 2, workouts: 1, goal_history: 1, settings: 6 });
  const { Rice, Beans, Corn, ...foods } = moved.links.foods;
  assert.deepEqual(foods, { Oats: 'OATS', Milk: 'MILK', Kefir: 'https://offline.example/kefir.jpg' }, 'pictures too; one out of reach keeps its address');
  assert.deepEqual([moved.links.itemPicture, moved.links.avatar], ['MILK', 'SELF']);
  assert.deepEqual(moved.links.diary, [['Oats', 'Oats'], ['Milk', 'Milk'], ['Overnight Base', 'Overnight Base'], ['Stale Bread', null]]);
  assert.deepEqual(moved.links.meals, [['Overnight Base', 1, 2, [['Milk', 'Milk']]], ['Porridge', 0, null, [['Oats', 'Oats']]]]);
  // Every other column as it was.
  const plain = (rows, drop) => rows.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !['id', 'sync_status', 'server_base', 'edit_times', ...drop].includes(k)))).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  for (const [t, drop] of Object.entries({ foods: ['img_url'], meals: ['img_url', 'items'], diary: ['items'], activity_log: [], fasts: [], wellness_data: [], workouts: [], goal_history: [] })) {
    const had = made.rows[t].filter(r => !r.deleted_at), now = moved.rows[t].filter(r => !['Rice', 'Beans', 'Corn'].includes(r.name) && !(t === 'goal_history' && r.effective_date !== '2026-11-30'));
    assert.ok(had.length, t);
    assert.deepEqual(plain(now, drop), plain(had, drop), t);
  }
  // (Restoring the settings makes today a goal day, at its own time.)
  for (const r of [moved.again, moved.rows]) r.goal_history = r.goal_history.filter(g => g.effective_date === '2026-11-30');
  assert.deepEqual(moved.again, moved.rows, 'a second restore changes nothing');
  assert.equal(moved.files, 3, 'and leaves one copy of each picture');
  assert.deepEqual(moved.settings, [3100, 'dark', true, ['iron'], 'Sam', 'MINE', null, 'weekly'], "the settings; this phone's key and schedule stay");
});

test('on the phone it was made on: what changed comes back, what was made since stays', { skip }, () => {
  const r = phone('old', `${LINKS}
    const before = await links();
    const oats = (await NtApi.getFoods()).find(f => f.name === 'Oats'), milk = (await NtApi.getFoods()).find(f => f.name === 'Milk');
    await NtApi.updateFood(oats.id, { ...oats, name: 'Oats, changed' });
    await NtApi.deleteFood(milk.id);
    await NtApi.createFood({ name: 'Since', nutrition: {} });
    const day = await NtApi.getDiaryDate('2026-12-01');
    await NtApi.saveDiaryDate('2026-12-01', { ...day, items: [...day.items.filter(i => i.uuid !== 'a'), { uuid: 'z', meal: 1, name: 'Soup', portion: 1, unit: 'g', quantity: 1, nutrition: {} }], body_stats: { weight: 80, weight_unit: 'kg', waist: 90, lengths_unit: 'cm' } });
    await NtApi.saveDiaryDate('2026-12-02', { items: [], notes: 'After' });
    const counts = await restore('one.zip');
    const now = await links();
    p.done({ before, now, counts, day: await NtApi.getDiaryDate('2026-12-01'), days: (await q('SELECT date FROM diary')).length, activity: (await q('SELECT id FROM activity_log')).length, oats: [oats.id, (await NtApi.getFoods()).find(f => f.name === 'Oats')?.id] });`);
  assert.deepEqual(Object.keys(r.now.foods).sort(), ['Kefir', 'Milk', 'Oats', 'Since']);
  assert.equal(r.oats[0], r.oats[1], 'the same food, as it was');
  assert.equal(r.now.foods.Milk, 'MILK');
  assert.deepEqual(r.day.items.map(i => i.uuid).sort(), ['a', 'b', 'c', 'd', 'z']);
  assert.deepEqual([r.day.body_stats.weight, r.day.body_stats.waist, r.day.notes], [80, 90, 'Slept well']);
  assert.deepEqual([r.days, r.activity], [2, 2]);
  assert.deepEqual(r.now.meals, r.before.meals);
});

test('what fails says so, and leaves nothing half done', { skip }, () => {
  const r = phone('old', `
    const had = JSON.stringify(await all()), out = {};
    const attempt = async fn => { try { await fn(); return 'done'; } catch (e) { return e.message; } };
    // A table that can't be read, a photo that is there and can't be read.
    const query = db.query;
    db.query = async (sql, v) => { if (/SELECT \\* FROM meals/.test(sql)) throw new Error('disk I/O error'); return query.call(db, sql, v); };
    out.read = await attempt(() => lb.exportLocalBackup());
    db.query = query;
    const readFile = Filesystem.readFile;
    Filesystem.readFile = async o => { if (/img_/.test(o.path)) throw new Error('EACCES'); return readFile(o); };
    out.photo = await attempt(() => lb.exportLocalBackup());
    Filesystem.readFile = readFile;
    await db.run('DELETE FROM foods'); await db.run('DELETE FROM diary');
    const empty = JSON.stringify(await all());
    // A row that can't be stored, a full phone.
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(fs.readFileSync(dir + '/one.zip'));
    zip.file('workouts.json', JSON.stringify([{ source: 'x', source_id: '1', date: '2026-12-01' }, { source: 'x', source_id: '2', date: '2026-12-01', calories: { a: 1 }, gps_data: '[]', user_id: 1 }]));
    zip.file('fasts.json', JSON.stringify([{ start_at: '2026-12-05T00:00:00Z', end_at: null, goal_hours: 'x'.repeat(3) }]));
    zip.file('diary.json', '[{"date":');
    fs.writeFileSync(dir + '/bad.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    out.bad = await restore('bad.zip');
    const set = db.executeSet;
    db.executeSet = async list => set.call(db, [...list, { statement: 'INSERT INTO foods (name) VALUES (NULL)', values: [] }]);
    out.store = await restore('one.zip');
    db.executeSet = set;
    const write = Filesystem.writeFile;
    Filesystem.writeFile = async o => { if (/nutritrace-images/.test(o.path)) throw new Error('No space left'); return write(o); };
    fs.rmSync(process.env.PHONE_DB + '.app/files/uploads', { recursive: true });
    out.full = await restore('one.zip');
    Filesystem.writeFile = write;
    // Not ours.
    fs.writeFileSync(dir + '/x.zip', 'hello');
    fs.writeFileSync(dir + '/y.zip', await new JSZip().file('database.json', '{}').generateAsync({ type: 'nodebuffer' }));
    const newer = await JSZip.loadAsync(fs.readFileSync(dir + '/one.zip'));
    newer.file('manifest.json', JSON.stringify({ version: 3 }));
    fs.writeFileSync(dir + '/newer.zip', await newer.generateAsync({ type: 'nodebuffer' }));
    out.refused = [await restore('x.zip'), await restore('y.zip'), await restore('newer.zip')].map(x => x.failed);
    out.same = JSON.stringify(await all()) === empty;
    out.after = (await restore('one.zip')).foods;
    p.done(out);`);
  assert.equal(r.read, 'disk I/O error', 'no backup without the meals');
  assert.equal(r.photo, 'EACCES', 'no backup without a photo that is there');
  assert.ok(r.bad.failed && r.store.failed, JSON.stringify([r.bad, r.store]));
  assert.equal(r.full.failed, 'No space left');
  assert.deepEqual(r.refused, ['NOT_A_BACKUP', 'NOT_A_BACKUP', 'NEWER_BACKUP']);
  assert.equal(r.same, true, 'nothing changed');
  assert.equal(r.after, 3);
});

test('a backup from before format 2 restores, without its keys', { skip }, () => {
  const r = phone('older', `${LINKS}
    const JSZip = (await import('jszip')).default;
    const install = 'phone-before';
    const zip = new JSZip();
    const files = {
      manifest: { version: 1, exportedAt: '2026-11-01T00:00:00.000Z' },
      foods: [{ id: 4, server_id: null, name: 'Oats', nutrition: { calories: 380 }, category: 'Grain', favorite: 1, created_at: '2026-10-01T08:00:00.000Z', imgUrl: 'images/food-4.jpg', img_url: 'images/food-4.jpg' }],
      meals: [{ id: 2, server_id: null, name: 'Porridge', nutrition: {}, is_recipe: false, items: [{ id: 4, server_id: null, food_device: install, name: 'Oats' }], created_at: '2026-10-01T08:00:00.000Z' }],
      recipes: [], wellness: [], workouts: [{ id: 1, source: 'garmin', source_id: 9, date: '2026-10-01', has_gps: true, gps_data: [[1, 2]] }],
      diary: [{ id: 1, date: '2026-12-01', items: [{ uuid: 'b', id: 4, food_server_id: null, food_device: install, name: 'Oats' }], body_stats: { weight: 80 }, water: [], notes: '', completed_meals: [1] }],
      activity: [{ id: 1, date: '2026-10-01', name: 'Walk', kcal: 100, created_at: '2026-10-01T08:00:00.000Z' }],
      settings: { waterGoalMl: 2000, aiApiKey: 'SECRET' },
    };
    for (const [n, v] of Object.entries(files)) zip.file(n + '.json', JSON.stringify(v));
    zip.file('images/food-4.jpg', 'OLD');
    fs.writeFileSync(dir + '/v1.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    await NtApi.createFood({ name: 'Rice', nutrition: {} });
    const first = await restore('v1.zip'), second = await restore('v1.zip');
    const [food] = await q("SELECT * FROM foods WHERE name = 'Oats'");
    p.done({ first, second, links: await links(), n: Object.fromEntries(Object.entries(await all()).map(([k, v]) => [k, v.length])), food: [food.favorite, food.categories, food.nutrition], gps: (await q('SELECT gps_data FROM workouts'))[0].gps_data, key: DB.getSetting('aiApiKey', null), water: DB.getSetting('waterGoalMl') });`);
  assert.equal(r.first.foods, 1);
  assert.deepEqual([r.n.foods, r.n.meals, r.n.diary, r.n.activity_log, r.n.workouts], [2, 1, 1, 1, 1]);
  assert.deepEqual([r.links.foods.Oats, r.links.diary, r.links.meals[0][3]], ['OLD', [['Oats', 'Oats']], [['Oats', 'Oats']]]);
  assert.deepEqual(r.food, [1, '["Grain"]', '{"calories":380}']);
  assert.equal(r.gps, '[[1,2]]');
  assert.deepEqual([r.key, r.water], [null, 2000]);
});

test("a server's JSON export goes into a phone once, and right", { skip }, () => {
  const r = phone('json', `${LINKS}
    const { restoreRows, rowsFromExport } = await import(p.src + 'lib/restore-local.js');
    for (const name of ['Rice', 'Beans']) await NtApi.createFood({ name, nutrition: {} });
    const data = { foodList: [{ id: 2, name: 'Oats', visibility: 'group', nutrition: {}, imgUrl: '', created_at: '2026-10-01 08:00:00' }],
      meals: [], recipes: [{ id: 1, name: 'Bread', items: [{ id: 2, name: 'Oats' }], nutrition: {} }],
      diary: [{ date: '2026-12-01', items: [{ uuid: 'b', id: 2, name: 'Oats' }, { uuid: 'c', id: 1, name: 'Gone' }] }], fasts: [{ id: 5, start_at: '2026-10-01T00:00:00.000Z', end_at: '2026-10-01T16:00:00.000Z' }], activity: [{ id: 1, date: '2026-10-01', name: 'Walk', kcal: 100 }] };
    for (let i = 0; i < 2; i++) await restoreRows(rowsFromExport(data));
    p.done({ links: await links(), listed: (await NtApi.getFoods()).map(f => f.name).sort(), n: Object.fromEntries(Object.entries(await all()).map(([k, v]) => [k, v.length])) });`);
  assert.deepEqual(r.listed, ['Beans', 'Oats', 'Rice'], 'on screen, whoever it was shared with there');
  assert.deepEqual(r.links.diary, [['Oats', 'Oats'], ['Gone', null]]);
  assert.deepEqual(r.links.meals, [['Bread', 1, 1, [['Oats', 'Oats']]]]);
  assert.deepEqual([r.n.fasts, r.n.activity_log, r.n.diary], [1, 1, 1]);
});

test('Clear All Data takes everything logged and saved, and keeps settings and goals', { skip }, () => {
  const r = phone('new', `
    const id = await p.dbn.dbInstallId(), goals = (await q('SELECT id FROM goal_history')).length;
    const avatar = JSON.parse((await q("SELECT value FROM user_settings WHERE key = 'localUserAvatar'"))[0].value);
    DB.setSetting('localUserAvatar', avatar);
    await db.run("INSERT INTO diary_tombstones (user_id, date, kind, uuid) VALUES (1, '2026-12-01', 'item', 'a')");
    await NtApi.del('/api/data');
    const left = await all();
    p.done({ left: Object.fromEntries(Object.entries(left).map(([k, v]) => [k, v.length])), goals, tombstones: (await q('SELECT uuid FROM diary_tombstones')).length,
      settings: (await q('SELECT key FROM user_settings')).map(r => r.key).includes('waterGoalMl'), same: id === (await q("SELECT value FROM sync_meta WHERE key = 'install_id'"))[0]?.value,
      files: fs.readdirSync(process.env.PHONE_DB + '.app/files/nutritrace-images').map(f => avatar.endsWith(f)) });`);
  const { goal_history, ...left } = r.left;
  assert.ok(Object.values(left).every(n => n === 0), JSON.stringify(left));
  assert.ok(goal_history === r.goals && r.goals > 0, 'the goals of each day stay');
  assert.deepEqual([r.tombstones, r.settings, r.same], [0, true, true], 'the reminders keep their settings, the phone who it is');
  assert.deepEqual(r.files, [true], 'the photos go, the profile photo stays');
});

test('the phone has its backup screens, and says what a file that is not a backup is', () => {
  const page = read('src/components/settings/SettingsBackup.svelte');
  assert.match(page, /await exportLocalBackup\(/);
  assert.match(page, /await importLocalBackup\(file/);
  assert.match(page, /showError\(_restoreError\(e\)\)/);
  assert.match(page, /if \(isNative\) await \(await import\('\.\.\/\.\.\/lib\/db-native\.js'\)\)\.dbClearSettings\(\);/, 'Clear All Settings clears what the reminders read');
  assert.match(page, /if \(!res\.ok\) throw new Error/, 'and a server that refused is not a success');
  const json = read('src/components/settings/SettingsImportExport.svelte');
  assert.match(json, /await restoreRows\(rowsFromExport\(/);
  assert.match(json, /const settings = backupSettings\(DB\.getAllSettings\(\)\);/);
  assert.match(json, /await bulkSet\(backupSettings\(data\.settings\)\);/);
  assert.doesNotMatch(json, /catch \{\}|\.catch\(\(\) => \{\}\)/, 'no hidden failure');
});
