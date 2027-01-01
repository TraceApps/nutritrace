/**
 * A nutrition import is refused before it can fill the server's memory: a
 * small ZIP that unpacks to far more than an export ever holds, a ZIP of
 * thousands of files, or a CSV of more rows or columns than a food log has.
 * The answer is a plain 413 (400 for a damaged archive), and a normal export
 * previews and imports as before.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test, { after } from 'node:test';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-import-limits-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'import-size-limits-test-only';

const AdmZip = createRequire(new URL('../server/package.json', import.meta.url))('adm-zip');
const { default: db } = await import('../server/db.js');
const { default: express } = await import('../server/node_modules/express/index.js');
const { default: nutritionImport } = await import('../server/routes/nutrition-import.js');
const common = await import('../server/lib/nutrition-import/common.js');
const { parseCsv } = common;

const app = express();
app.use('/api/nutrition-import', nutritionImport);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

const MB = 1024 * 1024;
const MFP_CSV = [
  'Date,Meal,Calories,Fat (g),Carbohydrates (g),Protein (g),Note',
  '2026-04-30,Breakfast,350,10,40,20,',
  '2026-04-30,Dinner,700,25,80,35,',
  '2026-05-01,Lunch,500,15,60,30,',
].join('\n') + '\n';
const MEAL_CSV = 'Nutrition-Summary-2026-04-30-to-2026-05-01.csv';

const zipOf = files => {
  const zip = new AdmZip();
  for (const [name, content] of files) zip.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content));
  return zip.toBuffer();
};
/** A food log followed by blank lines: it packs to almost nothing. */
const padded = bytes => Buffer.concat([Buffer.from(MFP_CSV), Buffer.alloc(bytes, '\n')]);

const send = async (path, source, bytes, name) => {
  const form = new FormData();
  form.append('source', source);
  form.append('file', new Blob([bytes]), name);
  const r = await fetch(`${base}/api/nutrition-import/${path}`, { method: 'POST', body: form });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* the assertions show the text */ }
  return { status: r.status, body, text };
};
const refused = (r, status, message) => {
  assert.equal(r.status, status, r.text.slice(0, 300));
  assert.match(r.body.error, message);
};
const diaryRows = () => db.prepare('SELECT COUNT(*) AS c FROM diary').get().c;

test('a normal MyFitnessPal ZIP previews and imports as before', async () => {
  const zip = zipOf([['Exercise-Summary.csv', 'Date,Exercise\n'], [MEAL_CSV, MFP_CSV], ['Measurement-Summary.csv', 'Date,Weight\n']]);
  const r = await send('preview', 'mfp', zip, 'export.zip');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, {
    source: 'mfp',
    items: 3,
    days: 2,
    dateRange: { from: '2026-04-30', to: '2026-05-01' },
    duplicateDates: [],
    unmappedMealLabels: [],
    sample: [
      { date: '2026-04-30', meal: 'Breakfast', name: 'Breakfast (MFP summary)', brand: 'MyFitnessPal', calories: 350 },
      { date: '2026-04-30', meal: 'Dinner', name: 'Dinner (MFP summary)', brand: 'MyFitnessPal', calories: 700 },
      { date: '2026-05-01', meal: 'Lunch', name: 'Lunch (MFP summary)', brand: 'MyFitnessPal', calories: 500 },
    ],
    mealNames: ['Breakfast', 'Lunch', 'Dinner', 'Snacks'],
  });

  const plain = await send('preview', 'mfp', Buffer.from(MFP_CSV), 'export.csv');
  assert.deepEqual(plain.body, r.body);

  const done = await send('commit', 'mfp', zip, 'export.zip');
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.body, { imported: 2, skipped: 0, replaced: 0, merged: 0, errors: [], totalItems: 3 });
  assert.equal(diaryRows(), 2);
});

test('a small ZIP whose CSV unpacks past the limit is refused, not unpacked', async () => {
  const zip = zipOf([[MEAL_CSV, padded(26 * MB)]]);
  assert.ok(zip.length < MB, `the test archive stays small (${zip.length} bytes)`);
  const before = diaryRows();
  refused(await send('preview', 'mfp', zip, 'export.zip'), 413, /CSV in this ZIP is too large.*25 MB/);
  refused(await send('commit', 'mfp', zip, 'export.zip'), 413, /CSV in this ZIP is too large.*25 MB/);
  assert.equal(diaryRows(), before);
});

test('a ZIP whose files add up past the total limit is refused', async () => {
  const filler = Buffer.alloc(40 * MB, '\n');
  const zip = zipOf([[MEAL_CSV, MFP_CSV], ['a.txt', filler], ['b.txt', filler], ['c.txt', filler]]);
  refused(await send('preview', 'mfp', zip, 'export.zip'), 413, /ZIP is too large.*100 MB/);
});

test('a ZIP of thousands of files is refused', async () => {
  const files = [[MEAL_CSV, MFP_CSV]];
  for (let i = 0; i < 1000; i++) files.push([`f${i}.txt`, '']);
  refused(await send('preview', 'mfp', zipOf(files), 'export.zip'), 413, /too many files/);
});

test('a ZIP that declares less than it holds is a plain 400', async () => {
  const zip = zipOf([[MEAL_CSV, padded(2 * MB)]]);
  // Unpacked size: 4 bytes at offset 24 of the directory record, 22 of the local one.
  zip.writeUInt32LE(100, zip.indexOf(Buffer.from([0x50, 0x4B, 0x01, 0x02])) + 24);
  zip.writeUInt32LE(100, zip.indexOf(Buffer.from([0x50, 0x4B, 0x03, 0x04])) + 22);
  refused(await send('preview', 'mfp', zip, 'export.zip'), 400, /Could not read ZIP/);
});

test('a CSV of more rows than a food log holds is refused, from every source', async () => {
  const rows = common.IMPORT_LIMITS.rows + 1;
  const sheet = Buffer.from('Date,Meal,Name,Quantity,Unit,Calories\n' + '2026-04-30,Breakfast,Oats,1,cup,150\n'.repeat(rows));
  const before = diaryRows();
  refused(await send('preview', 'spreadsheet', sheet, 'log.csv'), 413, /too many rows.*250,000/);
  refused(await send('commit', 'spreadsheet', sheet, 'log.csv'), 413, /too many rows/);
  assert.equal(diaryRows(), before);

  const lines = Buffer.from('a\n'.repeat(rows + 1));
  for (const source of ['mfp', 'cronometer', 'loseit']) {
    refused(await send('preview', source, lines, 'log.csv'), 413, /too many rows/);
  }
  refused(await send('preview', 'mfp', zipOf([[MEAL_CSV, lines]]), 'export.zip'), 413, /too many rows/);
});

test('an upload over 25 MB is a plain 413', async () => {
  refused(await send('preview', 'spreadsheet', Buffer.alloc(26 * MB, 'a'), 'log.csv'), 413, /too large.*25 MB/);
});

test('the row, column and cell limits sit exactly where they say', () => {
  const limits = { ...common.IMPORT_LIMITS, rows: 3, columns: 4, cells: 9 };
  const tooLarge = { name: 'ImportTooLargeError', status: 413 };
  assert.equal(parseCsv('a,b\n1,2\n\n3,4\r\n5,6\n', limits).rows.length, 3);
  assert.equal(parseCsv('a,b\n1,2\n3,4\n5,6', limits).rows.length, 3);
  assert.throws(() => parseCsv('a,b\n1,2\n3,4\n5,6\n7,8\n', limits), tooLarge);
  assert.throws(() => parseCsv('a,b\n1,2\n3,4\n5,6\n7,8', limits), tooLarge);
  assert.equal(parseCsv('a,b,c,d\n1,2,3,4\n', limits).header.length, 4);
  assert.throws(() => parseCsv('a,b,c,d,e\n1\n', limits), tooLarge);
  assert.equal(parseCsv('a,b,c\n1\n2\n3\n', limits).rows.length, 3);
  assert.throws(() => parseCsv('a,b,c,d\n1\n2\n3\n', limits), tooLarge);
  // Unchanged for a file within the limits.
  assert.deepEqual(parseCsv('\uFEFFDate;Name\r\n2026-04-30;Oats\r\n'), {
    header: ['date', 'name'], headerRaw: ['Date', 'Name'], delim: ';',
    rows: [{ _rowNum: 2, date: '2026-04-30', name: 'Oats' }],
  });
});

test('the ZIP limits sit exactly where they say', async () => {
  const { readZipText } = await import('../server/lib/nutrition-import/zip.js');
  const pick = names => names.find(n => n.endsWith('.csv')) || null;
  const zip = zipOf([['log.csv', 'x'.repeat(1000)], ['other.txt', 'y'.repeat(500)]]);
  const limits = { ...common.IMPORT_LIMITS, zipEntries: 2, zipEntryBytes: 1000, zipTotalBytes: 1500 };
  const tooLarge = { name: 'ImportTooLargeError', status: 413 };
  assert.equal(readZipText(zip, pick, limits), 'x'.repeat(1000));
  assert.throws(() => readZipText(zip, pick, { ...limits, zipEntryBytes: 999 }), tooLarge);
  assert.throws(() => readZipText(zip, pick, { ...limits, zipTotalBytes: 1499 }), tooLarge);
  assert.throws(() => readZipText(zip, pick, { ...limits, zipEntries: 1 }), tooLarge);
  // A stored file counts by the bytes it holds, whatever size it declares.
  const stored = new AdmZip();
  stored.addFile('log.csv', Buffer.from('x'.repeat(1000)));
  stored.getEntry('log.csv').header.method = 0;
  const bytes = stored.toBuffer();
  bytes.writeUInt32LE(10, bytes.indexOf(Buffer.from([0x50, 0x4B, 0x01, 0x02])) + 24);
  assert.throws(() => readZipText(bytes, pick, { ...limits, zipEntryBytes: 999 }), tooLarge);
  assert.throws(() => readZipText(Buffer.from('PK\x03\x04 not an archive'), pick, limits), /Could not read ZIP/);
  assert.throws(() => readZipText(zipOf([['notes.txt', 'x']]), pick, limits), /No meal-nutrition CSV found/);
});
