/**
 * A cleared setting is gone from everything that uses it.
 *
 * Clear All Settings, or a setting removed on a phone and synced, left the
 * old value in the row beside deleted_at, and what reads one setting (push,
 * the reminders, the wearable sign-ins, the import's meal names) went on
 * using it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-cleared-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'cleared-settings-test-only-0123456789abcdef';
const { default: db } = await import('../server/db.js');
const { default: express } = await import('../server/node_modules/express/index.js');
const settings = (await import('../server/routes/settings.js')).default;
const sync = (await import('../server/routes/sync.js')).default;
const user = Number(db.prepare(`INSERT INTO users (username, password_hash, role) VALUES ('sam', 'x', 'admin')`).run().lastInsertRowid);
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = { id: user, role: 'admin' }; next(); });
app.use('/api/settings', settings);
app.use('/api/sync', sync);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); db.close(); rmSync(temp, { recursive: true, force: true }); });
const api = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const row = key => db.prepare('SELECT * FROM user_settings WHERE user_id = ? AND key = ?').get(user, key);
const SET = { pushService: 'gotify', gotifyUrl: 'http://192.0.2.1:9', gotifyToken: 'secret-token', goals: { steps: { min: 9000 } }, notifStepGoal: true };

test('Clear All Settings: no value stays, and push has nowhere to go', async () => {
  await api('PUT', '/api/settings/bulk', { settings: SET });
  assert.ok(row('gotifyToken').value);
  await api('DELETE', '/api/settings');
  for (const k of Object.keys(SET)) assert.deepEqual([row(k).value, !!row(k).deleted_at], [null, true], k);
  const push = await api('POST', '/api/settings/push-test', { service: 'gotify' });
  assert.deepEqual([push.status, /save settings first/.test(push.body.error)], [400, true], 'the old address and token are not used');
  assert.deepEqual((await api('GET', '/api/settings')).body, {});
});

test('a setting removed on a phone goes the same way, the other phones hear of it, and a new value comes back', async () => {
  await new Promise(r => setTimeout(r, 5));
  await api('PUT', '/api/settings', { key: 'goals', value: SET.goals });
  assert.equal(JSON.parse(row('goals').value).steps.min, 9000);
  const at = new Date().toISOString();
  const sent = await api('POST', '/api/sync/push', { settings: [{ key: 'goals', value: JSON.stringify(SET.goals), updated_at: at, deleted_at: at }] });
  assert.equal(sent.status, 200);
  assert.deepEqual([row('goals').value, !!row('goals').deleted_at], [null, true]);
  const pulled = (await api('GET', '/api/sync/pull?since=1970-01-01T00:00:00.000Z')).body.settings.find(s => s.key === 'goals');
  assert.ok(pulled.deleted_at);
  assert.equal(pulled.value, null);
  await new Promise(r => setTimeout(r, 5));
  await api('PUT', '/api/settings', { key: 'goals', value: { steps: { min: 5000 } } });
  assert.deepEqual([JSON.parse(row('goals').value).steps.min, row('goals').deleted_at], [5000, null]);
});

test('settings cleared before this lose their values at the next start, and nothing else about them changes', () => {
  const times = JSON.stringify({ value: '2026-10-01T08:00:00.000Z', deleted_at: '2026-10-02T08:00:00.000Z' });
  const put = db.prepare(`INSERT OR REPLACE INTO user_settings (user_id, key, value, field_times, updated_at, deleted_at) VALUES (?, ?, ?, ?, '2026-10-02 08:00:00', ?)`);
  put.run(user, 'ntfyToken', '"old"', times, '2026-10-02 08:00:00');
  put.run(user, 'ntfyTopic', '"kept"', times, null);
  const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(new URL('../server/db.js', import.meta.url).href)}).then(m => m.default.close())`], { env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([row('ntfyToken').value, row('ntfyToken').field_times, row('ntfyToken').updated_at, row('ntfyToken').deleted_at],
    [null, times, '2026-10-02 08:00:00', '2026-10-02 08:00:00']);
  assert.equal(row('ntfyTopic').value, '"kept"');
});
