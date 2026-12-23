/**
 * A food's, a meal's and an ingredient's picture is kept by its own
 * address (src/lib/image-address.js), never by the address a screen showed
 * it by: the phone's offline copy, this server's full address, the app's
 * path for a plain-HTTP server. Only this server's /uploads/ is shortened:
 * a recipe brought from CookTrace keeps CookTrace's full address (its API
 * gives http(s)://<cooktrace>/uploads/...), which shortened pointed at a
 * picture this server doesn't have.
 *
 * The Use Locally cases run the app's own api-native.js and db-native.js
 * on SQLite (scripts/fixtures/native-sync), as a phone.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { keptImageAddress, ownUploadPath } from '../src/lib/image-address.js';

const SERVER = 'http://192.168.1.20:3001';
const OWN = 'https://app.nutritrace.local';
const COPY = `${OWN}/_capacitor_file_/data/user/0/com.nutritrace.app/files/image_cache/9a82x.jpg`;
const PHONE = `${OWN}/_capacitor_file_/data/user/0/com.nutritrace.app/files/uploads/1790000000000.jpg`;
const FILE = 'file:///data/user/0/com.nutritrace.app/files/uploads/1790000000000.jpg';
const COOKTRACE = 'http://cooktrace.example:3003/uploads/1789000000000-abc.png';
const restore = u => (u === COPY ? '/uploads/bread.jpg' : null);

test("only this server's uploads are shortened", () => {
  assert.equal(ownUploadPath(`${SERVER}/uploads/a.jpg`, SERVER), '/uploads/a.jpg');
  assert.equal(ownUploadPath(`${SERVER}/uploads/a.jpg`, SERVER + '/'), '/uploads/a.jpg');
  assert.equal(ownUploadPath('https://food.example/nt/uploads/a.jpg', 'https://food.example/nt'), '/uploads/a.jpg', 'a server under a path');
  assert.equal(ownUploadPath(COOKTRACE, SERVER), COOKTRACE);
  assert.equal(ownUploadPath(`${SERVER}/uploads/a.jpg`, ''), `${SERVER}/uploads/a.jpg`, 'no server: as it is');
  assert.equal(ownUploadPath('/uploads/a.jpg', SERVER), '/uploads/a.jpg');
});

test('connected: what the server is sent', () => {
  const opts = { restore, server: SERVER };
  assert.equal(keptImageAddress(COPY, opts), '/uploads/bread.jpg', 'an offline copy, by its original');
  assert.equal(keptImageAddress(COPY.replace('9a82x', 'zzzz'), opts), '', 'a copy the map no longer knows: nothing the server could show');
  assert.equal(keptImageAddress(PHONE, opts), FILE, 'a file on this phone: by its own address, until the phone sends the picture');
  assert.equal(keptImageAddress(`${SERVER}/uploads/a.jpg`, opts), '/uploads/a.jpg');
  assert.equal(keptImageAddress(COOKTRACE, opts), COOKTRACE, "CookTrace's picture keeps CookTrace's address");
  assert.equal(keptImageAddress('https://images.openfoodfacts.org/images/products/x/front.400.jpg', opts),
    'https://images.openfoodfacts.org/images/products/x/front.400.jpg');
  assert.equal(keptImageAddress('/uploads/a.jpg', opts), '/uploads/a.jpg');
  assert.equal(keptImageAddress('', opts), '');
  assert.equal(keptImageAddress(null, opts), null);
  globalThis.window = { location: { origin: OWN } };
  try {
    const viaApp = `${OWN}/_server-media/${encodeURIComponent(`${SERVER}/uploads/a.jpg`)}`;
    assert.equal(keptImageAddress(viaApp, opts), '/uploads/a.jpg', 'through the app for a plain-HTTP server');
  } finally { delete globalThis.window; }
});

test('Use Locally: a picture only this phone has is kept', () => {
  const opts = { restore, server: SERVER, onPhone: true };
  assert.equal(keptImageAddress(PHONE, opts), FILE, 'shown through the app, kept as the file it is');
  assert.equal(keptImageAddress('file:///data/user/0/com.nutritrace.app/files/uploads/1.jpg', opts), 'file:///data/user/0/com.nutritrace.app/files/uploads/1.jpg');
  assert.equal(keptImageAddress(COPY, opts), '/uploads/bread.jpg', 'a known copy still by its original');
  const unknown = COPY.replace('9a82x', 'zzzz');
  assert.equal(keptImageAddress(unknown, opts), unknown, 'a copy the map no longer knows: still shows here');
});

let ready = false;
try {
  createRequire(new URL('../server/package.json', import.meta.url))('better-sqlite3');
  await import('./fixtures/native-sync/register.mjs');
  ready = true;
} catch { /* better-sqlite3 not built for this Node: the phone cases skip */ }

test('Use Locally: a meal, its ingredients and a food keep their pictures by their own address', async (t) => {
  if (!ready) return t.skip('better-sqlite3 is not built for this Node');
  delete process.env.NT_SERVER;
  const platform = await import('./fixtures/native-sync/platform.mjs');
  const { NtApiNative: api } = await import('../src/lib/api-native.js');
  const { getDb } = await import('../src/lib/db-native.js');
  const one = async (table, id) => (await (await getDb()).query(`SELECT img_url${table === 'meals' ? ', items' : ''} FROM ${table} WHERE id = ?`, [id])).values[0];
  // Connected once before: the offline copies are still in the map.
  platform.setImageMap({ '/uploads/bread.jpg': COPY });
  const meal = await api.createMeal({
    name: 'Toast', imgUrl: COPY, is_recipe: 1,
    items: [
      { name: 'Bread', portion: 50, unit: 'g', quantity: 1, nutrition: {}, imgUrl: COPY },
      { name: 'Egg', portion: 1, unit: '', quantity: 1, nutrition: {}, imgUrl: COOKTRACE },
      { name: 'Jam', portion: 20, unit: 'g', quantity: 1, nutrition: {}, imgUrl: PHONE },
      { name: 'Salt', portion: 1, unit: 'g', quantity: 1, nutrition: {} },
    ],
  });
  let row = await one('meals', meal.id);
  assert.equal(row.img_url, '/uploads/bread.jpg', "the meal's picture by its original, not the phone's copy");
  assert.deepEqual(JSON.parse(row.items).map(i => i.imgUrl), ['/uploads/bread.jpg', COOKTRACE, FILE, undefined]);
  // Saved again from the screen: the same.
  await api.updateMeal(meal.id, { ...(await api.getMeal(meal.id)), name: 'Toast and jam' });
  row = await one('meals', meal.id);
  assert.equal(row.img_url, '/uploads/bread.jpg');
  assert.deepEqual(JSON.parse(row.items).map(i => i.imgUrl), ['/uploads/bread.jpg', COOKTRACE, FILE, undefined]);
  const food = await api.createFood({ name: 'Rye', imgUrl: COPY, nutrition: {} });
  assert.equal((await one('foods', food.id)).img_url, '/uploads/bread.jpg');
  const local = await api.createFood({ name: 'Plum', imgUrl: PHONE, nutrition: {} });
  assert.equal((await one('foods', local.id)).img_url, FILE, 'a file on this phone stays');
  platform.setImageMap({});
});

test('a file on the phone shows through the app\'s address; each restore names its own files', () => {
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(read('../src/lib/platform.js'), /if \(path\.startsWith\('file:'\)\) return isNative \? Capacitor\.convertFileSrc\(path\) : path;/);
  assert.match(read('../src/lib/local-backup.js'), /const stamp = Date\.now\(\);/);
  assert.match(read('../src/lib/local-backup.js'), /path: `nutritrace-images\/\$\{stamp\}-\$\{filename\}`/);
});

test('the phone reads only its own pictures, whatever a row says', async () => {
  const { isPhonePicture, surelyThisPhones } = await import('../src/lib/phone-pictures.js');
  const at = 'file:///data/user/0/com.nutritrace.app/files/';
  for (const u of ['uploads/img_1790000000000_a.jpg', 'nutritrace-images/food-1.jpg']) assert.ok(isPhonePicture(at + u), u);
  for (const u of ['uploads/..%2f..%2fshared_prefs%2fx.xml', 'uploads/../databases/x.db', 'databases/x.db', 'uploads/a/b.jpg', 'uploads/a.jpg?x']) assert.ok(!isPhonePicture(at + u), u);
  assert.ok(!isPhonePicture('/uploads/a.jpg') && !isPhonePicture(null));
  assert.ok(surelyThisPhones(at + 'uploads/img_1790000000000_a.jpg') && surelyThisPhones(at + 'nutritrace-images/1790000000000-food-1.jpg'));
  assert.ok(!surelyThisPhones(at + 'nutritrace-images/food-1.jpg'), 'a name every phone had');
  const { phoneFileAddress } = await import('../src/lib/image-address.js');
  assert.equal(phoneFileAddress(PHONE), FILE);
  assert.equal(phoneFileAddress(COPY), COPY);
  assert.match(readFileSync(new URL('../src/components/settings/SettingsImportExport.svelte', import.meta.url), 'utf8'), /imgUrl: phoneFileAddress\(item\.imgUrl\)/);
});
