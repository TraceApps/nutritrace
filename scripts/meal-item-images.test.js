/**
 * Ingredient pictures only one phone could open (server/lib/meal-item-images.js):
 * Android app versions before the fix saved a meal's ingredient pictures by
 * the phone's offline copy. The server puts the food's own picture there,
 * or none, on every save and once for the meals saved before.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nt-meal-item-images-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.UPLOADS_PATH = join(temp, 'uploads');
process.env.LOG_LEVEL = 'error';
const { default: db } = await import('../server/db.js');
const { repairItemImages, repairStoredMealItems, phoneOnlyImage } = await import('../server/lib/meal-item-images.js');
const { createMeal, updateMeal } = await import('../server/lib/meal-save.js');
after(() => { db.close(); rmSync(temp, { recursive: true, force: true }); });

const COPY = 'https://app.nutritrace.local/_capacitor_file_/data/user/0/com.nutritrace.app/files/image_cache/9a82x.jpg';
const FILE = 'file:///data/user/0/com.nutritrace.app/files/uploads/1790000000000.jpg';
const VIA_APP = `https://app.nutritrace.local/_server-media/${encodeURIComponent('http://192.168.1.20:3001/uploads/x.jpg')}`;
const COOKTRACE = 'http://cooktrace.example:3003/uploads/1789000000000-abc.png';

db.prepare("INSERT INTO foods (name, img_url) VALUES ('Bread', '/uploads/bread.jpg')").run();
const breadId = db.prepare("SELECT id FROM foods WHERE name = 'Bread'").get().id;
const sent = () => [
  { name: 'Bread', food_server_id: breadId, portion: 50, unit: 'g', imgUrl: COPY },
  { name: 'Egg', portion: 1, unit: '', imgUrl: COOKTRACE },
  { name: 'Ghost', portion: 1, unit: 'g', imgUrl: FILE },
  { name: 'Salt', portion: 1, unit: 'g' },
  { name: 'Oats', portion: 40, unit: 'g', imgUrl: '/uploads/oats.jpg' },
  { name: 'Pear', portion: 1, unit: '', imgUrl: VIA_APP },
];
// Bread: the food's own. Ghost: no food has one, so the phone's stays (it
// still shows there). Pear: the address the app's path stood for.
const fixed = ['/uploads/bread.jpg', COOKTRACE, FILE, undefined, '/uploads/oats.jpg', 'http://192.168.1.20:3001/uploads/x.jpg'];

test('what counts as a picture only one phone can open', () => {
  for (const u of [COPY, FILE, VIA_APP]) assert.ok(phoneOnlyImage(u), u);
  for (const u of [COOKTRACE, '/uploads/a.jpg', 'https://images.openfoodfacts.org/images/products/1/front.jpg', '', null]) {
    assert.ok(!phoneOnlyImage(u), String(u));
  }
});

test("such a picture becomes the food's own, else what the app's path stood for; the rest stay", () => {
  assert.deepEqual(repairItemImages(sent(), null).map(i => i.imgUrl), fixed);
  const clean = [{ name: 'Oats', imgUrl: '/uploads/oats.jpg' }];
  assert.equal(repairItemImages(clean, null), clean, 'nothing to repair: the same array');
  const unknown = [{ name: 'Ghost', imgUrl: FILE }];
  assert.equal(repairItemImages(unknown, null), unknown, 'nothing better known: the same array');
  assert.equal(repairItemImages(null, null), null);
});

test('a meal saved through the API (an app not yet updated) is stored repaired', () => {
  const { row } = createMeal(null, { name: 'Toast', items: sent(), is_recipe: true }, null);
  assert.deepEqual(JSON.parse(row.items).map(i => i.imgUrl), fixed);
  const saved = updateMeal(row, { items: sent() }, null);
  assert.deepEqual(JSON.parse(saved.items).map(i => i.imgUrl), fixed);
});

test('the sync push repairs a pushed meal the same way', () => {
  const sync = readFileSync(new URL('../server/routes/sync.js', import.meta.url), 'utf8');
  const loop = sync.slice(sync.indexOf('// ── Meals', sync.indexOf('for (const m of meals) {')));
  assert.match(loop.slice(0, 400), /if \(Array\.isArray\(m\.items\)\) m\.items = repairItemImages\(m\.items, u\);/);
});

test('meals saved before are repaired once, keep their edit time, and reach the phones', () => {
  const insert = db.prepare("INSERT INTO meals (name, items, is_recipe, updated_at) VALUES (?, ?, 1, '2000-01-01 00:00:00')");
  const id = insert.run('Old toast', JSON.stringify(sent())).lastInsertRowid;
  const clean = insert.run('Porridge', JSON.stringify([{ name: 'Oats', imgUrl: '/uploads/oats.jpg' }])).lastInsertRowid;
  const gone = insert.run('Deleted toast', JSON.stringify(sent())).lastInsertRowid;
  db.prepare("UPDATE meals SET deleted_at = datetime('now') WHERE id = ?").run(gone);
  const times = JSON.stringify({ _base: '2000-01-01T00:00:00.000Z', items: '2000-01-01T00:00:00.000Z' });
  db.prepare("UPDATE meals SET field_times = ? WHERE id = ?").run(times, id);
  db.prepare("UPDATE meals SET changed_at = '2000-01-01 00:00:00' WHERE id IN (?, ?)").run(id, clean);

  assert.ok(repairStoredMealItems() >= 1);
  const row = db.prepare('SELECT * FROM meals WHERE id = ?').get(id);
  assert.deepEqual(JSON.parse(row.items).map(i => i.imgUrl), fixed);
  assert.equal(row.updated_at, '2000-01-01 00:00:00', 'the edit time stays');
  assert.equal(row.field_times, times, "the items' edit time stays, so a phone's offline edit still wins");
  assert.ok(row.changed_at > '2000-01-01 00:00:00', 'phones pull the repaired meal');
  assert.equal(db.prepare('SELECT changed_at FROM meals WHERE id = ?').get(clean).changed_at, '2000-01-01 00:00:00', 'a clean meal is not touched');
  assert.equal(JSON.parse(db.prepare('SELECT items FROM meals WHERE id = ?').get(gone).items)[0].imgUrl, COPY, 'a deleted meal is left alone');
  assert.equal(repairStoredMealItems(), 0, 'once');
});
