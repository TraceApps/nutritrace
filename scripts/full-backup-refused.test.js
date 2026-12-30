/**
 * A Full Backup restore that can't be done changes nothing.
 * - A zip that isn't NutriTrace's (another Trace app's backup has a
 *   database.json too) was "restored": every account, food and diary day was
 *   gone, with nothing in their place.
 * - A server with more than 10,000 pictures couldn't take its own backup
 *   back: the restore stopped at the pictures, with the data already replaced.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-backup-refused-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.UPLOADS_PATH = join(temp, 'uploads');
process.env.BACKUPS_PATH = join(temp, 'backups');
for (const d of ['uploads', 'backups']) mkdirSync(join(temp, d));
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'backup-refused-test-only-0123456789abcdef';

const AdmZip = createRequire(new URL('../server/package.json', import.meta.url))('adm-zip');
const { default: db } = await import('../server/db.js');
await import('../server/lib/link-grant.js');
const fb = await import('../server/routes/full-backup.js');
after(() => { db.close(); rmSync(temp, { recursive: true, force: true }); });

const handler = fb.default.stack.find(l => l.route?.path === '/:name/restore').route.stack.at(-1).handle;
const restore = name => new Promise(resolve => {
  const res = { status(c) { this.c = c; return this; }, json(b) { resolve({ code: this.c || 200, body: b }); } };
  handler({ params: { name }, user: { id: 1, role: 'admin' }, headers: {}, get: () => undefined }, res);
});
const zipOf = (name, fill) => { const z = new AdmZip(); fill(z); z.writeZip(join(temp, 'backups', name)); return name; };
const json = o => Buffer.from(JSON.stringify(o));
const state = () => JSON.stringify(['users', 'foods', 'diary'].map(t => db.prepare(`SELECT * FROM ${t}`).all()));

db.prepare(`INSERT INTO users (username, password_hash, role) VALUES ('sam', 'x', 'admin')`).run();
db.prepare(`INSERT INTO foods (user_id, name) VALUES (1, 'Oats')`).run();
db.prepare(`INSERT INTO diary (user_id, date, items) VALUES (1, '2026-10-01', '[{"uuid":"a","name":"Oats"}]')`).run();

test('a file that is not a NutriTrace backup is refused, and nothing changes', async () => {
  const had = state();
  const files = [
    zipOf('other-app.zip', z => z.addFile('database.json', json({ users: [], recipes: [], pantry_items: [] }))),
    zipOf('empty.zip', z => z.addFile('database.json', json({}))),
    zipOf('no-database.zip', z => z.addFile('notes.txt', Buffer.from('hello'))),
  ];
  for (const f of files) {
    const r = await restore(f);
    assert.equal(r.code, 400, f);
    assert.match(r.body.error, /not a NutriTrace backup/, f);
    assert.equal(state(), had, f);
  }
});

test('a picture that can not be put back stops the restore before the data changes', async () => {
  writeFileSync(join(temp, 'uploads', 'x.jpg'), 'x');
  const away = fb.createBackup().filename;
  rmSync(join(temp, 'uploads', 'x.jpg'));
  db.prepare(`INSERT INTO foods (user_id, name) VALUES (1, 'Since')`).run();
  const had = state();
  const z = new AdmZip(join(temp, 'backups', away));
  z.getEntries().find(e => e.entryName === 'images/x.jpg').entryName = 'images/../../x.jpg';
  z.writeZip(join(temp, 'backups', away));
  assert.equal((await restore(away)).code, 500);
  assert.equal(state(), had);
  assert.ok(!existsSync(join(temp, 'x.jpg')));
  db.prepare(`DELETE FROM foods WHERE name = 'Since'`).run();
});

test('a backup with more than 10,000 pictures restores', async () => {
  for (let i = 0; i < 10_050; i++) writeFileSync(join(temp, 'uploads', `p${i}..jpg`), 'x');
  const { filename } = fb.createBackup();
  rmSync(join(temp, 'uploads'), { recursive: true });
  db.prepare('DELETE FROM foods').run();
  const r = await restore(filename);
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(readdirSync(join(temp, 'uploads')).length, 10_050);
  assert.equal(db.prepare('SELECT name FROM foods WHERE deleted_at IS NULL').get().name, 'Oats');
});
