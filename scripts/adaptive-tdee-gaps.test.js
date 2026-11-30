/**
 * Adaptive TDEE: days missing from the diary must not make the weight trend
 * look faster. Checks the server's calculation and the phone's copy.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-adaptive-tdee-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'adaptive-tdee-test-only';
after(() => rmSync(temp, { recursive: true, force: true }));

let ready = false;
try {
  createRequire(new URL('../server/package.json', import.meta.url))('better-sqlite3');
  ready = true;
} catch { /* better-sqlite3 not built for this Node: the cases skip */ }

// 35 days up to today, losing 0.5 kg a week. No food logged on days 10 to 23.
const rows = Array.from({ length: 35 }, (_, day) => [
  new Date(Date.now() - (34 - day) * 86400000).toISOString().slice(0, 10),
  JSON.stringify(day < 10 || day > 23 ? [{ name: 'meal', nutrition: { calories: 1800 }, quantity: 1 }] : []),
  JSON.stringify({ weight: 70 - (0.5 / 7) * day, weight_unit: 'kg' }),
]);

function check(result) {
  assert.equal(result.daysAvailable, 21);
  assert.equal(result.trendKgPerWeek, -0.5);
  assert.equal(result.tdee, 2350); // 1800 + (0.5 / 7) * 7700
}

test('server: missing diary days do not change the weight trend', async (t) => {
  if (!ready) return t.skip('better-sqlite3 is not built for this Node');
  const { default: db } = await import('../server/db.js');
  t.after(() => db.close());
  const { computeAdaptiveTdee } = await import('../server/lib/adaptive-tdee.js');
  const userId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')")
    .run('adaptive-tdee-test', 'x').lastInsertRowid);
  const insert = db.prepare('INSERT INTO diary (user_id, date, items, body_stats) VALUES (?, ?, ?, ?)');
  for (const row of rows) insert.run(userId, ...row);
  check(computeAdaptiveTdee(userId));
});

test('phone: missing diary days do not change the weight trend', async (t) => {
  if (!ready) return t.skip('better-sqlite3 is not built for this Node');
  await import('./fixtures/native-sync/register.mjs');
  const { getDb, LOCAL_USER_ID } = await import('../src/lib/db-native.js');
  const { computeAdaptiveTdeeLocal } = await import('../src/lib/adaptive-tdee-local.js');
  const db = await getDb();
  for (const row of rows) {
    await db.run('INSERT INTO diary (user_id, date, items, body_stats) VALUES (?, ?, ?, ?)', [LOCAL_USER_ID, ...row]);
  }
  check(await computeAdaptiveTdeeLocal());
});
