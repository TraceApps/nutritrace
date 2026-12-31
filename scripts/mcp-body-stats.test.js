/**
 * get_body_stats against a real temp SQLite database (#353): what the Diary
 * page and log_body_stat save can be read back over MCP.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const TMP_DB = path.join(os.tmpdir(), `mcp-body-stats-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = TMP_DB;
process.env.NODE_ENV = 'test';

let db, registerReadTools, registerWriteTools;
try {
  ({ default: db } = await import('../server/db.js'));
  ({ registerReadTools, registerWriteTools } = await import('../server/lib/mcp/tools/index.js'));
} catch (e) {
  test('get_body_stats suite skipped (native module unavailable)', { skip: true }, () => {});
  console.warn(`[mcp-body-stats] skipping: ${(e?.message || String(e)).split('\n')[0]}`);
  process.exit(0);
}

class MockServer {
  constructor() { this.tools = new Map(); }
  registerTool(name, _def, handler) { this.tools.set(name, handler); }
  async call(name, args = {}) { return this.tools.get(name)(args); }
}

let me, other, server;
const day = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString('sv-SE'); };
const read = async (args) => (await server.call('get_body_stats', args)).structuredContent;
const save = (userId, date, stats, deletedAt = null) => db.prepare(
  `INSERT INTO diary (user_id, date, items, body_stats, water, updated_at, deleted_at)
   VALUES (?, ?, '[]', ?, '[]', datetime('now'), ?)`
).run(userId, date, typeof stats === 'string' ? stats : JSON.stringify(stats), deletedAt);

before(() => {
  const user = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'x', 'user')");
  me = user.run('body-stats-me').lastInsertRowid;
  other = user.run('body-stats-other').lastInsertRowid;
  server = new MockServer();
  registerReadTools(server, { userId: me });
  registerWriteTools(server, { userId: me });
});

after(() => {
  try { db.close(); } catch { /* ignore */ }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + suffix); } catch { /* ignore */ }
  }
});

test('reads back every stat log_body_stat can write', async () => {
  const stats = { weight: 84.5, body_fat: 21, waist: 90, hips: 100, neck: 38, chest: 104, biceps: 35, thighs: 58, calves: 38 };
  await server.call('log_body_stat', { date: '2026-01-01', stats });
  assert.deepEqual(await read({ start: '2026-01-01', end: '2026-01-01' }), {
    start: '2026-01-01', end: '2026-01-01', entries: [{ date: '2026-01-01', stats }], count: 1,
  });
});

test('body water typed on the Diary page is returned, alone or with a weight', async () => {
  save(me, '2026-03-01', { body_water: 55 });
  save(me, '2026-03-02', { weight: 80, weight_unit: 'kg', body_water: '54.5' });
  const { entries } = await read({ start: '2026-03-01', end: '2026-03-02' });
  assert.deepEqual(entries, [
    { date: '2026-03-01', stats: { body_water: 55 } },
    { date: '2026-03-02', stats: { weight: 80, body_water: 54.5 } },
  ]);
});

test('a weight or length of 0 counts as none, a percentage of 0 does not', async () => {
  save(me, '2026-03-03', { weight: 0, weight_unit: 'kg', waist: 0, lengths_unit: 'cm' });
  save(me, '2026-03-04', { weight: 0, weight_unit: 'kg', body_fat: 0 });
  const { entries } = await read({ start: '2026-03-03', end: '2026-03-04' });
  assert.deepEqual(entries, [{ date: '2026-03-04', stats: { body_fat: 0 } }]);
});

test('a range with more than 366 days of values asks for a narrower one', async () => {
  const at = (n) => new Date(Date.UTC(2020, 0, 1 + n)).toISOString().slice(0, 10);
  // Days without a value don't count towards the limit.
  db.transaction(() => { for (let n = 0; n < 400; n++) save(me, at(n), n < 367 ? { body_fat: 20 } : {}); })();
  assert.equal((await read({ start: at(1), end: at(399) })).count, 366);
  const over = await server.call('get_body_stats', { end: at(399) });
  assert.equal(over.isError, true);
  assert.match(over.content[0].text, /367 days.*limit is 366/);
});

test('values entered in lb and in come back in kg and cm', async () => {
  save(me, '2026-01-02', { weight: 180, weight_unit: 'lb', waist: '36', lengths_unit: 'in', body_fat: 20 });
  const { entries } = await read({ start: '2026-01-02', end: '2026-01-02' });
  assert.deepEqual(entries, [{ date: '2026-01-02', stats: { weight: 81.6, body_fat: 20, waist: 91.4 } }]);
});

test('values saved without a unit are set apart, not passed off as kg or cm', async () => {
  save(me, '2026-01-03', { weight: 180, waist: 36, lengths_unit: 'in', body_fat: 20 });
  save(me, '2026-01-04', { weight: 80, weight_unit: 'kg', hips: 40 });
  const { entries } = await read({ start: '2026-01-03', end: '2026-01-04' });
  assert.deepEqual(entries, [
    { date: '2026-01-03', stats: { body_fat: 20, waist: 91.4 }, unit_unknown: { weight: 180 } },
    { date: '2026-01-04', stats: { weight: 80 }, unit_unknown: { hips: 40 } },
  ]);
});

test('leaves out deleted days, days without a value, unreadable days and other accounts', async () => {
  const kg = { weight: 70, weight_unit: 'kg' };
  save(me, '2026-02-01', kg, '2026-02-02 00:00:00');
  save(me, '2026-02-02', {});
  save(me, '2026-02-03', { weight: '', waist: null, weight_unit: 'kg' });
  save(me, '2026-02-04', 'not json');
  save(other, '2026-02-05', kg);
  assert.deepEqual((await read({ start: '2026-02-01', end: '2026-02-28' })).entries, []);
});

test('defaults to the last 90 days, and one bound leaves the other side open', async () => {
  const kg = { weight: 70, weight_unit: 'kg' };
  for (const n of [91, 90, 0, -1]) save(other, day(n), kg);
  const theirs = new MockServer();
  registerReadTools(theirs, { userId: other });
  const dates = async (args) => (await theirs.call('get_body_stats', args)).structuredContent.entries.map(e => e.date);
  assert.deepEqual(await dates({}), [day(90), day(0)]);
  assert.deepEqual(await dates({ start: day(0) }), [day(0), day(-1)]);
  assert.ok((await dates({ end: day(90) })).includes(day(91)));
});

test('refuses an impossible date and a reversed range', async () => {
  assert.equal((await server.call('get_body_stats', { start: '2026-02-30' })).isError, true);
  assert.equal((await server.call('get_body_stats', { start: '2026-02-02', end: '2026-02-01' })).isError, true);
});
