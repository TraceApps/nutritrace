/**
 * The burn behind a Dynamic calorie goal, worked out on the phone when the
 * server can't be reached. Before, only Adaptive had that: offline, a Dynamic
 * goal fell back to the fixed one, in the Diary and for "Goal Reached" (#375).
 * The phone's answer is checked against the server's own function.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'nt-calories-out-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.DB_PATH = join(dir, 'server.db');
process.env.UPLOADS_PATH = join(dir, 'uploads');
process.env.JWT_SECRET = 'calories-out-test-only';
const { default: db } = await import('../server/db.js');
const { caloriesOutFor } = await import('../server/lib/effective-goal.js');
after(() => db.close());

const REGISTER = new URL('./fixtures/native-sync/register.mjs', import.meta.url).href;
const APP = new URL('./fixtures/native-sync/app.mjs', import.meta.url).href;
let n = 0;
// Runs `body` on a phone in server mode whose server doesn't answer.
function phone(body) {
  const file = join(dir, `phone-${++n}.mjs`);
  writeFileSync(file, `import { open } from ${JSON.stringify(APP)};\nconst t = await open();\nconst sql = await t.dbn.getDb();\n`
    + `const burn = (date, source, value) => sql.run("INSERT OR REPLACE INTO wellness_data (user_id, date, source, metric_type, value) VALUES (?, ?, ?, 'calories_out', ?)", [t.dbn.LOCAL_USER_ID, date, source, value]);\n${body}`);
  const out = execFileSync(process.execPath, ['--import', REGISTER, file], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, PHONE_DB: join(dir, `phone-${n}.db`), NT_SERVER: 'http://127.0.0.1:9', NT_TOKEN: 'x' },
  });
  return JSON.parse(out.split('\n').find(l => l.startsWith('RESULT ')).slice(7));
}

const SOURCES = ['garmin', 'health_connect', 'fitbit', 'lifttrace'];
test('offline, the phone gives the burn the server would, for every mix of sources', () => {
  const cases = [];
  for (let mix = 0; mix < 16; mix++) for (const fill of [true, false]) {
    cases.push({ user: 100 + cases.length, date: new Date(Date.UTC(2026, 0, 2 + cases.length * 3)).toISOString().slice(0, 10), fill, rows: SOURCES.filter((_, i) => mix & (1 << i)).map((s, i) => [s, 1000 + i * 100]) });
  }
  const before = (date) => new Date(Date.parse(date + 'T12:00:00Z') - 86_400_000).toISOString().slice(0, 10);
  db.pragma('foreign_keys = OFF');
  const expected = cases.map(c => {
    for (const [source, value] of c.rows) db.prepare("INSERT INTO wellness_data (user_id, date, source, metric_type, value) VALUES (?, ?, ?, 'calories_out', ?)").run(c.user, before(c.date), source, value);
    // The day itself has a row too, which must not be the one read.
    db.prepare("INSERT INTO wellness_data (user_id, date, source, metric_type, value) VALUES (?, ?, 'garmin', 'calories_out', 9999)").run(c.user, c.date);
    return caloriesOutFor(c.user, c.date, { overlapFill: c.fill });
  });
  const got = phone(`
const cases = ${JSON.stringify(cases.map(c => ({ ...c, before: before(c.date) })))};
const { DB } = await import(t.src + 'lib/db.js');
const out = [];
for (const c of cases) {
  for (const [source, value] of c.rows) await burn(c.before, source, value);
  await burn(c.date, 'garmin', 9999);
  DB.setSetting('lifttraceOverlapFill', c.fill);
  out.push(await t.api.get('/api/wellness/calories-out?date=' + c.date));
}
t.done(out);`);
  assert.deepEqual(got, expected);
  assert.ok(expected.some(e => e.source === 'lifttrace') && expected.some(e => e.calories_out === null), 'the mixes cover both ends');
});

test('offline with a Dynamic goal, calories celebrate at the Dynamic figure, not at the fixed goal', () => {
  const got = phone(`
const { DB } = await import(t.src + 'lib/db.js');
const { checkGoals } = await import(t.src + 'lib/notifications.js');
const today = new Date().toLocaleDateString('sv-SE');
await burn(new Date(Date.parse(today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10), 'garmin', 3000);
DB.setSetting('calorieGoalMode', 'dynamic');
const goals = { calories: { sharedGoal: true, max: 2200 } };
const said = () => (JSON.parse(localStorage.getItem('_celebratedToday') || '{}').keys || []).some(k => k.startsWith('calories_'));
const out = [];
for (const calories of [2200, 2999, 3000]) { await checkGoals(goals, { calories }); out.push(said()); }
t.done(out);`);
  assert.deepEqual(got, [false, false, true]);
});
