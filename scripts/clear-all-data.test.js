/**
 * Settings > Clear All Data on a server, with and without accounts: every
 * table that holds what someone logged or saved is empty for them, nobody
 * else's is touched, and a day logged in again starts empty. The row's text
 * names what goes and what stays; this checks it against the database.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-clear-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.UPLOADS_PATH = join(temp, 'uploads');
mkdirSync(process.env.UPLOADS_PATH);
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'clear-all-data-test-only-0123456789abcdef';
const { default: db } = await import('../server/db.js');
const { default: express } = await import('../server/node_modules/express/index.js');
const routes = {};
for (const r of ['data', 'foods', 'meals', 'diary', 'activity', 'fasts']) routes[r] = (await import(`../server/routes/${r}.js`)).default;
db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('single_user_mode', '1')`).run();
let asUser = null;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { if (asUser) req.user = { id: asUser, role: 'user' }; next(); });
for (const [k, r] of Object.entries(routes)) app.use(`/api/${k}`, r);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); db.close(); rmSync(temp, { recursive: true, force: true }); });
const api = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  assert.ok(r.ok, `${method} ${path} ${r.status}`);
  return r.json();
};

// Kept, and why. Everything else with a user_id is what someone logged.
const KEPT = {
  user_settings: 'settings', goal_history: 'goals', diary_tombstones: 'what was deleted, for the other devices', sync_deletions: 'what was deleted, for the other devices',
  food_shares: "who a food is shared with; it goes with the food", meal_shares: 'who a meal is shared with; it goes with the meal',
  fitbit_tokens: 'credentials', google_health_tokens: 'credentials', withings_tokens: 'credentials', garmin_tokens: 'credentials', garmin_personal: 'credentials',
  password_reset_tokens: 'the account', api_tokens: 'credentials', webhooks: 'settings', oauth_state: 'sign-in', user_email_changes: 'the account',
};
const CLEARED = ['foods', 'meals', 'diary', 'activity_log', 'fasts', 'wellness_data', 'workouts', 'ai_chat_history'];
const live = (t, u) => db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE user_id IS ?${db.prepare(`PRAGMA table_info(${t})`).all().some(c => c.name === 'deleted_at') ? ' AND deleted_at IS NULL' : ''}`).get(u).n;

test('every table with an owner is cleared, or kept for a reason', () => {
  for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all()) {
    if (!db.prepare(`PRAGMA table_info(${name})`).all().some(c => c.name === 'user_id')) continue;
    if (/two_step|totp|passkey|recovery|link|oidc|session|device|identit/i.test(name)) continue; // signing in
    assert.notEqual(CLEARED.includes(name), name in KEPT, `${name}: clear it in server/routes/data.js, or add it to KEPT here with a reason`);
  }
});

async function fill(u) {
  await api('POST', '/api/foods', { name: 'Oats', nutrition: {} });
  await api('POST', '/api/meals', { name: 'Porridge', items: [], nutrition: {} });
  await api('PUT', '/api/diary/2026-10-01', { items: [{ uuid: 'a', name: 'Oats', meal: 0 }], water: [{ uuid: 'w', amount: 250 }], notes: 'Hello', body_stats: { weight: 80, weight_unit: 'kg' } });
  await api('PUT', '/api/diary/2026-10-01/completion', { completed: true });
  await api('POST', '/api/activity', { date: '2026-10-01', name: 'Walk', kcal: 100 });
  await api('POST', '/api/fasts/start', { goal_hours: 16 });
  db.prepare(`INSERT INTO wellness_data (user_id, date, source, metric_type, value) VALUES (?, '2026-10-01', 'garmin', 'steps', 1)`).run(u);
  db.prepare(`INSERT INTO workouts (user_id, source, source_id, date) VALUES (?, 'garmin', '1', '2026-10-01')`).run(u);
  db.prepare(`INSERT INTO ai_chat_history (user_id, role, content) VALUES (?, 'user', 'hi')`).run(u);
}
async function check(u) {
  for (const t of CLEARED) assert.ok(live(t, u) > 0, `${t} had something`);
  await api('DELETE', '/api/data');
  for (const t of CLEARED) assert.equal(live(t, u), 0, t);
  const day = await api('PUT', '/api/diary/2026-10-01', { items: [{ uuid: 'b', name: 'Soup', meal: 0 }] });
  assert.deepEqual([day.items.map(i => i.uuid), day.water, day.notes || '', day.body_stats, day.completed_at], [['b'], [], '', {}, null]);
}

test('without accounts, where rows have no owner', async () => { await fill(null); await check(null); });

test('with accounts, only their own', async () => {
  const [sam, kim] = ['sam', 'kim'].map(n => Number(db.prepare(`INSERT INTO users (username, password_hash, role) VALUES (?, 'x', 'user')`).run(n).lastInsertRowid));
  asUser = kim; await fill(kim);
  asUser = sam; await fill(sam); await check(sam);
  for (const t of CLEARED) assert.ok(live(t, kim) > 0, `${t} of someone else stays`);
});

test('the row says what goes and what stays', () => {
  const en = JSON.parse(readFileSync(new URL('../src/i18n/en.json', import.meta.url), 'utf8')).settings_backup;
  for (const text of [en.danger.clear_data_what, en.dialogs.clear_data_ask]) {
    assert.match(text, /diary, body stats, foods, meals, recipes, activities, fasts, wellness data, workouts, and the Trace chat\. Settings, goals, and coaching are kept/);
  }
});
