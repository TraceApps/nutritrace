/**
 * A picture of this server's saved by a full address, an earlier one
 * included, goes back to its /uploads/ path (server/lib/own-uploads.js).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nt-own-uploads-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.UPLOADS_PATH = join(temp, 'uploads');
process.env.LOG_LEVEL = 'error';
mkdirSync(join(temp, 'uploads'));
const NAMES = ['1789000000000-0123456789abcdef01234567.png', '1789000000001-0123456789ab.jpg', '1789000000002-k3j2h1g0f9d.webp'];
for (const n of [...NAMES, 'photo.jpg']) writeFileSync(join(temp, 'uploads', n), 'x');
const { default: db } = await import('../server/db.js');
const { ownUploadPath } = await import('../server/lib/own-uploads.js');
const { localizeImage, isExternalUrl } = await import('../server/lib/image-localizer.js');
const { repairItemImages, repairStoredOwnUploads, repairStoredMealItems } = await import('../server/lib/meal-item-images.js');
after(() => { db.close(); rmSync(temp, { recursive: true, force: true }); });

const OLD = `http://192.168.1.20:3001/uploads/${NAMES[0]}`;
const COOKTRACE = 'http://cooktrace.example:3003/uploads/1789000000000-ffffffffffffffffffffffff.png';

test('only a file that is here, by a name this server gave it', () => {
  assert.equal(ownUploadPath(OLD), `/uploads/${NAMES[0]}`);
  assert.equal(ownUploadPath(`https://food.example/nutritrace/uploads/${NAMES[1]}?v=2`), `/uploads/${NAMES[1]}`, 'under a path, with a query');
  assert.equal(ownUploadPath(`https://food.example/uploads/${NAMES[2]}`), `/uploads/${NAMES[2]}`, 'the earliest naming');
  for (const u of [COOKTRACE, 'https://blog.example/uploads/photo.jpg', `/uploads/${NAMES[0]}`, `https://a.example/?u=/uploads/${NAMES[0]}`,
    `https://a.example/uploads/..%2f${NAMES[0]}`, 'https://a.example/uploads/../test.db', '', null, undefined]) assert.equal(ownUploadPath(u), null, String(u));
});

test('a save by a full address stores the path, without fetching it', async () => {
  assert.equal(isExternalUrl(OLD), true);
  assert.equal(await localizeImage(OLD), `/uploads/${NAMES[0]}`);
  assert.equal(isExternalUrl(COOKTRACE), false, 'as before: kept as it is');
  assert.equal(isExternalUrl(`/uploads/${NAMES[0]}`), false);
});

test("ingredients: this server's by its path, an embedded photo as a file of its own", async () => {
  db.prepare('INSERT INTO foods (name, img_url) VALUES (?, ?)').run('Rice', `/uploads/${NAMES[1]}`);
  const bytes = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'), Buffer.alloc(64)]);
  const data = `data:image/png;base64,${bytes.toString('base64')}`, broken = 'data:image/png;base64,AAAA';
  const saved = await localizeImage(data);
  assert.deepEqual(repairItemImages([{ name: 'A', imgUrl: OLD }, { name: 'Rice', imgUrl: data }, { name: 'Nobody', imgUrl: broken }, { name: 'C', imgUrl: COOKTRACE }], null).map(i => i.imgUrl),
    [`/uploads/${NAMES[0]}`, saved, broken, COOKTRACE], "never another food's of the same name");
  assert.deepEqual(readFileSync(join(temp, saved)), bytes);
});

test('what was saved before is repaired at startup, once, with its edit times', () => {
  const times = JSON.stringify({ _base: '2000-01-01T00:00:00.000Z' });
  const ids = {};
  for (const t of ['foods', 'meals']) {
    ids[t] = db.prepare(`INSERT INTO ${t} (name, img_url, updated_at) VALUES ('Old', ?, '2000-01-01 00:00:00')`).run(OLD).lastInsertRowid;
    db.prepare(`INSERT INTO ${t} (name, img_url) VALUES ('CT', ?)`).run(COOKTRACE);
    db.prepare(`UPDATE ${t} SET field_times = ? WHERE id = ?`).run(times, ids[t]);
    db.prepare(`UPDATE ${t} SET changed_at = '2000-01-01 00:00:00' WHERE id = ?`).run(ids[t]);
  }
  const user = db.prepare("INSERT INTO users (username, password_hash, avatar_url) VALUES ('u', 'x', ?)").run(OLD).lastInsertRowid;
  const meal = db.prepare("INSERT INTO meals (name, items) VALUES ('Items', ?)").run(JSON.stringify([{ name: 'A', imgUrl: OLD }])).lastInsertRowid;
  assert.equal(repairStoredOwnUploads(), 3);
  assert.equal(repairStoredMealItems(), 1);
  for (const t of ['foods', 'meals']) {
    const row = db.prepare(`SELECT * FROM ${t} WHERE id = ?`).get(ids[t]);
    assert.equal(row.img_url, `/uploads/${NAMES[0]}`);
    assert.equal(row.updated_at, '2000-01-01 00:00:00');
    assert.equal(row.field_times, times, "a phone's offline edit still wins");
    assert.ok(row.changed_at > '2000-01-01 00:00:00', 'phones pull it');
    assert.equal(db.prepare(`SELECT img_url FROM ${t} WHERE name = 'CT'`).get().img_url, COOKTRACE);
  }
  assert.equal(db.prepare('SELECT avatar_url FROM users WHERE id = ?').get(user).avatar_url, `/uploads/${NAMES[0]}`);
  assert.equal(JSON.parse(db.prepare('SELECT items FROM meals WHERE id = ?').get(meal).items)[0].imgUrl, `/uploads/${NAMES[0]}`);
  assert.equal(repairStoredOwnUploads(), 0);
  assert.equal(repairStoredMealItems(), 0);
});
