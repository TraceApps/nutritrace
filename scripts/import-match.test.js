/**
 * Importing a JSON export into a server that has data already.
 * - Again into the same server: every food, meal, recipe and activity was
 *   added a second time.
 * - Into another server: diary items and ingredients kept the old server's
 *   ids, so they took the units, barcode and photo of whatever food has that
 *   number here.
 * - An item deleted from a day since the export came back, and the next save
 *   of that day took it away again.
 * - What was logged in a day since the export was gone, though the row says
 *   importing doesn't erase what is here.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-import-match-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.UPLOADS_PATH = join(temp, 'uploads');
mkdirSync(process.env.UPLOADS_PATH, { recursive: true });
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'import-match-test-only-0123456789abcdef';

const { default: db } = await import('../server/db.js');
const { default: express } = await import('../server/node_modules/express/index.js');
const routes = {};
for (const r of ['data', 'foods', 'meals', 'diary', 'activity']) routes[r] = (await import(`../server/routes/${r}.js`)).default;

db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('single_user_mode', '1')`).run();
let asUser = null;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req, _res, next) => { if (asUser) req.user = { id: asUser, role: 'admin' }; next(); });
for (const [k, r] of Object.entries(routes)) app.use(`/api/${k}`, r);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); db.close(); rmSync(temp, { recursive: true, force: true }); });
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  assert.ok(r.ok, `${method} ${path} ${r.status} ${t}`);
  return JSON.parse(t);
};
// As Settings > Import & Export makes it.
const exported = async () => ({
  foodList: await api('GET', '/api/foods'), meals: await api('GET', '/api/meals'), recipes: await api('GET', '/api/meals?recipes=1'),
  diary: await api('GET', '/api/diary'), activity: await api('GET', '/api/activity?from=1900-01-01&to=2999-12-31'),
});
const names = l => l.map(x => x.name).sort();
const wipe = () => { for (const t of ['foods', 'meals', 'diary', 'activity_log', 'fasts', 'diary_tombstones']) db.prepare(`DELETE FROM ${t}`).run(); };

async function fill() {
  const gone = await api('POST', '/api/foods', { name: 'Stale Bread', nutrition: { calories: 1 } });
  const oats = await api('POST', '/api/foods', { name: 'Oats', nutrition: { calories: 380 }, portion: 100, unit: 'g', barcode: '111', alt_units: [{ abbr: 'cup', grams: 80 }] });
  const milk = await api('POST', '/api/foods', { name: 'Milk', nutrition: { calories: 60 }, portion: 100, unit: 'ml' });
  db.prepare('UPDATE foods SET favorite = 1 WHERE id = ?').run(milk.id);
  const base1 = await api('POST', '/api/meals', { name: 'Overnight Base', is_recipe: true, nutrition: {}, items: [{ id: milk.id, name: 'Milk', portion: 200, unit: 'ml' }] });
  const meal = await api('POST', '/api/meals', { name: 'Porridge', nutrition: { calories: 500 }, items: [
    { id: oats.id, name: 'Oats', portion: 80, unit: 'g' }, { id: base1.id, is_recipe: 1, name: 'Overnight Base', portion: 1, unit: 'g' }] });
  const at = new Date().toISOString();
  await api('PUT', '/api/diary/2026-10-01', { water: [{ uuid: 'w1', amount: 250 }], items: [
    { uuid: 'a', meal: 0, name: 'Oats', id: oats.id, portion: 1, unit: 'cup', quantity: 1, addedAt: at },
    { uuid: 'b', meal: 0, name: 'Porridge', id: meal.id, food_server_id: meal.id, is_recipe: 1, portion: 1, unit: 'g', quantity: 1, addedAt: at },
    { uuid: 'c', meal: 0, name: 'Stale Bread', id: gone.id, portion: 1, unit: 'g', quantity: 1, addedAt: at },
  ] });
  await api('POST', '/api/activity', { date: '2026-10-01', name: 'Walk', kcal: 120 });
  await api('POST', '/api/activity', { date: '2026-10-01', name: 'Walk', kcal: 120 });
  db.prepare('DELETE FROM foods WHERE id = ?').run(gone.id);
  return { gone, oats, milk, base1, meal };
}

for (const accounts of [false, true]) {
  test(`${accounts ? 'with accounts' : 'single-user'}: an export imported again adds nothing, and brings back what changed`, async () => {
    wipe();
    asUser = accounts ? Number(db.prepare(`INSERT INTO users (username, password_hash, role) VALUES ('sam', 'x', 'admin')`).run().lastInsertRowid) : null;
    const { oats, milk } = await fill();
    const data = await exported();
    await api('PUT', `/api/foods/${oats.id}`, { ...oats, name: 'Oats, changed', nutrition: { calories: 1 } });
    await api('DELETE', `/api/foods/${milk.id}`);
    await api('PUT', '/api/diary/2026-10-01', { items: [], deleted_uuids: { items: ['a'], water: ['w1'] } });
    for (let i = 0; i < 3; i++) await api('POST', '/api/data/import', data);
    const now = await exported();
    assert.deepEqual(names(now.foodList), ['Milk', 'Oats']);
    assert.equal(now.foodList.find(f => f.name === 'Oats').id, oats.id, 'the same row, as it was');
    assert.equal(now.foodList.find(f => f.name === 'Oats').nutrition.calories, 380);
    assert.equal(now.foodList.find(f => f.name === 'Milk').favorite, 1);
    assert.deepEqual([names(now.meals), names(now.recipes), names(now.activity)], [['Porridge'], ['Overnight Base'], ['Walk', 'Walk']]);
    // Milk was deleted: it came back as a new row, and the recipe follows it.
    const back = now.foodList.find(f => f.name === 'Milk').id;
    assert.equal(now.recipes[0].items[0].id, back);
    // Saved again (any phone or tab): what the import brought back stays.
    const day = await api('PUT', '/api/diary/2026-10-01', { items: [] });
    assert.deepEqual([day.items.map(i => i.uuid).sort(), day.water.length], [['a', 'b', 'c'], 1]);
  });

  test(`${accounts ? 'with accounts' : 'single-user'}: imported into another server, the diary and meals follow their foods`, async () => {
    wipe();
    asUser = accounts ? Number(db.prepare(`SELECT id FROM users WHERE username = 'sam'`).get().id) : null;
    const was = await fill();
    const data = await exported();
    // The other server: other foods under those numbers.
    wipe();
    for (let i = 0; i < 6; i++) await api('POST', '/api/foods', { name: `Other ${i}`, nutrition: {}, barcode: `9${i}` });
    db.prepare(`UPDATE foods SET created_at = '2025-01-01 00:00:00'`).run();
    const others = db.prepare('SELECT id FROM foods ORDER BY id').all().map(r => r.id);
    Object.values(was).slice(0, 3).forEach((f, i) => db.prepare('UPDATE foods SET id = ? WHERE id = ?').run(f.id, others[i]));
    for (let i = 0; i < 4; i++) await api('POST', '/api/meals', { name: `Dish ${i}`, items: [], nutrition: {} });
    const dishes = db.prepare('SELECT id FROM meals ORDER BY id').all().map(r => r.id);
    db.prepare('UPDATE meals SET id = ? WHERE id = ?').run(was.meal.id, dishes[0]);
    await api('POST', '/api/data/import', data);
    await api('POST', '/api/data/import', data);
    const now = await exported();
    const food = n => now.foodList.find(f => f.name === n), meal = n => [...now.meals, ...now.recipes].find(m => m.name === n);
    assert.equal(now.foodList.length, 8);
    assert.notEqual(food('Oats').id, was.oats.id);
    assert.equal(food('Oats').created_at, was.oats.created_at, 'when it was made comes along');
    assert.deepEqual(meal('Porridge').items.map(i => i.id), [food('Oats').id, meal('Overnight Base').id]);
    assert.equal(meal('Overnight Base').items[0].id, food('Milk').id);
    const [a, b, c] = ['a', 'b', 'c'].map(u => now.diary[0].items.find(i => i.uuid === u));
    assert.deepEqual([a.id, a.food_server_id, b.id], [food('Oats').id, food('Oats').id, meal('Porridge').id]);
    assert.equal(c.id, undefined, 'a food that is nowhere names none here');
    // The day as the app reads it: the item's own food's barcode and units.
    const read = (await api('GET', '/api/diary/2026-10-01')).items.find(i => i.uuid === 'a');
    assert.equal(read.barcode ?? '111', '111');
  });
}

test("an Android app's export: its own ids and the server's both find the food", async () => {
  wipe();
  for (let i = 0; i < 5; i++) await api('POST', '/api/foods', { name: `Other ${i}`, nutrition: {} });
  await api('POST', '/api/data/import', {
    foodList: [{ id: 1, server_id: 40, name: 'Rye' }, { id: 2, server_id: null, name: 'Plum' }],
    meals: [{ id: 1, server_id: null, name: 'Snack', is_recipe: false, items: [{ id: 2, server_id: null, food_device: 'p1', name: 'Plum' }, { id: 1, server_id: 40, name: 'Rye' }] }],
    diary: [{ date: '2026-10-02', items: [
      { uuid: 'x', id: 1, food_server_id: 40, name: 'Rye' }, { uuid: 'y', id: 2, food_server_id: null, food_device: 'p1', name: 'Plum' },
      { uuid: 'z', id: 1, food_server_id: null, food_device: 'p2', name: 'Something Else' }] }],
  });
  const now = await exported();
  const id = n => now.foodList.find(f => f.name === n).id;
  assert.deepEqual(now.diary[0].items.map(i => i.food_server_id), [id('Rye'), id('Plum'), undefined]);
  assert.deepEqual(now.meals[0].items.map(i => i.id), [id('Plum'), id('Rye')]);
});

test('a food brought in from a list that is here already leaves the one here as it is', async () => {
  wipe();
  await api('POST', '/api/foods', { name: 'Kefir', nutrition: { calories: 50 }, portion: 100, unit: 'g', notes: 'Mine' });
  await api('POST', '/api/data/import', { foodList: [{ name: 'Kefir', nutrition: { calories: 50 }, portion: 100, unit: 'g' }] });
  const { foodList } = await exported();
  assert.deepEqual(foodList.map(f => [f.name, f.notes]), [['Kefir', 'Mine']]);
});

test('a day keeps what was logged in it since the export', async () => {
  wipe();
  const at = '2026-10-03T08:00:00.000Z';
  const old = { date: '2026-10-03', notes: '', water: [{ amount: 250 }, { amount: 250 }], bodyStats: { weight: 80, weight_unit: 'kg' },
    items: [{ meal: 0, name: 'Toast', portion: 40, unit: 'g', quantity: 1, addedAt: at }] };
  // From before entries had ids: imported twice, each is there once.
  await api('POST', '/api/data/import', { diary: [old] });
  await api('POST', '/api/data/import', { diary: [old] });
  const read = () => api('GET', '/api/diary/2026-10-03');
  let day = await read();
  assert.deepEqual([names(day.items), day.water.length], [['Toast'], 2]);
  const data = await exported();
  await api('PUT', '/api/diary/2026-10-03', { items: [...day.items.map(i => ({ ...i, name: 'Toast, changed', updatedAt: new Date().toISOString() })), { uuid: 'new', meal: 1, name: 'Soup', portion: 1, unit: 'g', quantity: 1 }],
    water: [], notes: 'Felt good', body_stats: { waist: 80, lengths_unit: 'cm' } });
  await api('POST', '/api/data/import', data);
  day = await read();
  assert.deepEqual(names(day.items), ['Soup', 'Toast'], 'the entry as exported, and the one logged since');
  assert.deepEqual([day.notes, day.body_stats.weight, day.body_stats.waist, day.water.length], ['Felt good', 80, 80, 2]);
});
