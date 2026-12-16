/**
 * #363 (@kurbans): with the local Open Food Facts mirror on, the Search
 * Country did nothing: the mirror dropped the country clause and searched
 * all ~4.8M products, so a US search for "greek yogurt" listed Pilos,
 * Milbona and Brooklea before the first Chobani. The mirror now keeps to
 * the country (countries_tags, which the stock snapshot has), puts the
 * country's own barcodes first among equal matches (gs1-country.js), and
 * says when it can't keep to a country. OFF_LOCAL_COUNTRIES keeps only some
 * countries' products when a refresh downloads the dump.
 *
 * Small parquet mirrors with the stock snapshot's columns are made here in
 * DuckDB; nothing reaches Open Food Facts or Hugging Face.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { barcodeOfCountry, gs1Prefix, sqlCountryBarcodeRank, GS1_COUNTRY_PREFIXES, ranksOwnBarcodes } from '../src/lib/gs1-country.js';
import { refreshDue, RETRY_AFTER_FAILURE_MS } from '../server/lib/off-local-scheduler.js';
import { rankOFFResults } from '../src/lib/off-rank.js';

let DuckDBInstance = null;
try { ({ DuckDBInstance } = await import('../server/node_modules/@duckdb/node-api/lib/index.js')); } catch { /* skipped below */ }
const dir = mkdtempSync(join(tmpdir(), 'off-363-'));

// Stock snapshot columns: code, product_name LIST<STRUCT(lang, text)>,
// brands, popularity_key, countries_tags VARCHAR[].
const ROWS = [
  // code, name, brand, popularity, countries
  ['818290011421',  'Greek Yogurt Plain', 'Chobani',  100, ['en:united-states']],
  ['4056489123456', 'Greek Yogurt Plain', 'Pilos',    900, ['en:germany', 'en:united-states']],
  ['4056489999999', 'Greek Yogurt Plain', 'Milbona',  800, ['en:germany']],
  ['5012345678900', 'Greek Yogurt Plain', 'Brooklea', 700, ['en:united-kingdom']],
  ['689544001454',  'Greek Yogurt Plain', 'Fage',     500, ['en:united-states', 'en:france']],
];
async function makeParquet(file, { countries = true } = {}) {
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  const val = ([code, name, brand, pop, cs]) => `('${code}', [{'lang': 'en', 'text': '${name}'}], '${brand}', ${pop}${countries ? `, [${cs.map(c => `'${c}'`).join(', ')}]` : ''})`;
  await conn.run(`COPY (SELECT * FROM (VALUES ${ROWS.map(val).join(', ')}) AS t(code, product_name, brands, popularity_key${countries ? ', countries_tags' : ''})) TO '${file}' (FORMAT PARQUET)`);
  conn.closeSync(); inst.closeSync();
}
const brandsOf = r => r.hits.map(h => h.brands);

test('barcodes are matched to countries by their GS1 prefix', () => {
  assert.equal(gs1Prefix('818290011421'), 81, 'a UPC-A gets its leading 0');
  assert.equal(gs1Prefix('4056489123456'), 405);
  assert.equal(gs1Prefix('12345678'), null, '8 digits: no country prefix');
  assert.equal(gs1Prefix('0000000123456'), null, 'a padded short code');
  assert.equal(gs1Prefix('0000040123455'), null, 'a padded 8-digit code (GS1 keeps 00000x apart)');
  assert.equal(gs1Prefix('00818290011421'), 81, 'a GTIN-14 starting 0 is its GTIN-13');
  assert.equal(gs1Prefix('10818290011421'), null, 'other GTIN-14s carry no country prefix');
  assert.equal(barcodeOfCountry('818290011421', 'en:united-states'), true);
  assert.equal(barcodeOfCountry('818290011421', 'en:canada'), true, 'UPC-A counts for Canada too');
  assert.equal(barcodeOfCountry('7540000000001', 'en:canada'), true);
  assert.equal(barcodeOfCountry('4056489123456', 'en:united-states'), false);
  assert.equal(barcodeOfCountry('4056489123456', 'en:germany'), true);
  assert.equal(barcodeOfCountry('3017620422003', 'en:france'), true);
  assert.equal(barcodeOfCountry('3017620422003', 'world'), false);
  // Every country the Search Country setting offers has a table.
  const offered = readFileSync(new URL('../src/routes/settings/ConnectedServices.svelte', import.meta.url), 'utf8')
    .match(/const OFF_COUNTRY_OPTS = \[([\s\S]*?)\];/)[1].match(/'([^']+)'/g).map(s => s.slice(1, -1)).filter(c => c !== 'World');
  for (const c of offered) assert.ok(GS1_COUNTRY_PREFIXES[`en:${c.toLowerCase().replace(/\s+/g, '-')}`], c);
});

test('the SQL test agrees with the JavaScript one', async (t) => {
  if (!DuckDBInstance) return t.skip('@duckdb/node-api is not installed here');
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  const codes = ['818290011421', '4056489123456', '7540000000001', '12345678', '0000000123456', '0000040123455', '00818290011421', '10818290011421', 'abc', '3017620422003'];
  for (const country of ['en:united-states', 'en:canada', 'en:germany', 'en:france']) {
    const sql = `SELECT code, ${sqlCountryBarcodeRank(country)} AS r FROM (VALUES ${codes.map(c => `('${c}')`).join(', ')}) AS t(code)`;
    const rows = (await conn.runAndReadAll(sql)).getRowObjects();
    for (const { code, r } of rows) assert.equal(Number(r) === 0, barcodeOfCountry(code, country), `${country} ${code}`);
  }
  conn.closeSync(); inst.closeSync();
});

test("the mirror keeps to the Search Country, the country's own barcodes first", async (t) => {
  if (!DuckDBInstance) return t.skip('@duckdb/node-api is not installed here');
  const file = join(dir, 'with-countries.parquet');
  await makeParquet(file);
  process.env.OFF_LOCAL_DB = file;
  const off = await import('../server/lib/off-local.js?with');
  const us = await off.searchByName('greek yogurt +countries:"en:united-states"', { pageSize: 10 });
  assert.equal(us.count, 3, 'only products sold in the US');
  assert.deepEqual(brandsOf(us), ['Fage', 'Chobani', 'Pilos'],
    'US barcodes first (by popularity), then the German packaging tagged as sold in the US');
  assert.equal(us.country_ignored, undefined);
  // A scan padded to 13 digits finds an entry stored as a 12-digit UPC-A,
  // and the other way round.
  assert.equal((await off.lookupByBarcode('0818290011421')).product?.brands, 'Chobani');
  assert.equal((await off.lookupByBarcode('818290011421')).product?.brands, 'Chobani');
  assert.equal((await off.lookupByBarcode('0000000000000')).status, 0);
  // An older app sends the field's old name: the same.
  const old = await off.searchByName('greek yogurt +countries_tags:"en:united-states"', { pageSize: 10 });
  assert.deepEqual(brandsOf(old), brandsOf(us));
  const de = await off.searchByName('greek yogurt +countries:"en:germany"', { pageSize: 10 });
  assert.deepEqual(brandsOf(de), ['Pilos', 'Milbona']);
  // A country whose own barcodes don't rank (imports are the norm): only
  // the country filter applies.
  const fr = await off.searchByName('greek yogurt +countries:"en:france"', { pageSize: 10 });
  assert.deepEqual(brandsOf(fr), ['Fage']);
  // World: everything, by popularity, as before.
  const world = await off.searchByName('greek yogurt', { pageSize: 10 });
  assert.equal(world.count, 5);
  assert.deepEqual(brandsOf(world), ['Pilos', 'Milbona', 'Brooklea', 'Fage', 'Chobani']);
  // An accented spelling that only matches folded still keeps to the country.
  const folded = await off.searchByName('gréek yogurt +countries:"en:united-kingdom"', { pageSize: 10 });
  assert.deepEqual(brandsOf(folded), ['Brooklea']);
});

test("a mirror without countries_tags searches every country and says so", async (t) => {
  if (!DuckDBInstance) return t.skip('@duckdb/node-api is not installed here');
  const file = join(dir, 'no-countries.parquet');
  await makeParquet(file, { countries: false });
  process.env.OFF_LOCAL_DB = file;
  const off = await import('../server/lib/off-local.js?without');
  const r = await off.searchByName('greek yogurt +countries:"en:united-states"', { pageSize: 10 });
  assert.equal(r.count, 5);
  assert.equal(r.country_ignored, true);
  assert.deepEqual(brandsOf(r).slice(0, 2), ['Fage', 'Chobani'], "the country's own barcodes still first");
});

test('own barcodes rank only for the United States and Canada', () => {
  assert.equal(ranksOwnBarcodes('en:united-states'), true);
  assert.equal(ranksOwnBarcodes('en:canada'), true);
  for (const c of ['en:belgium', 'en:austria', 'en:ireland', 'en:france', 'en:germany', null]) assert.equal(ranksOwnBarcodes(c), false, String(c));
  // Belgium: the better French product stays ahead of a thin Belgian one.
  const fr = { brand: 'Lu', barcode: '3017760000017', completeness: 0.9, imgUrl: 'x' };
  const be = { brand: 'Local', barcode: '5400000000016', completeness: 0.3, imgUrl: 'x' };
  assert.deepEqual(rankOFFResults([{ food: be, score: 5 }, { food: fr, score: 5 }], { country: 'en:belgium' }).map(f => f.brand), ['Lu', 'Local']);
});

test("the app ranks the country's own packaging first among equal matches", () => {
  const food = (brand, barcode, completeness) => ({ brand, barcode, completeness, imgUrl: 'x' });
  const pilos = food('Pilos', '4056489123456', 0.9);
  const chobani = food('Chobani', '818290011421', 0.4);
  // Live results: the same relevance score.
  const live = [{ food: pilos, score: 10 }, { food: chobani, score: 10 }];
  assert.deepEqual(rankOFFResults(live, { country: 'en:united-states' }).map(f => f.brand), ['Chobani', 'Pilos']);
  assert.deepEqual(rankOFFResults(live).map(f => f.brand), ['Pilos', 'Chobani'], 'no country: quality as before');
  // A clearly better match still wins whatever its barcode.
  const better = [{ food: pilos, score: 20 }, { food: chobani, score: 10 }];
  assert.deepEqual(rankOFFResults(better, { country: 'en:united-states' }).map(f => f.brand), ['Pilos', 'Chobani']);
  // Mirror results (no scores).
  const mirror = [{ food: pilos }, { food: chobani }];
  assert.deepEqual(rankOFFResults(mirror, { fromMirror: true, country: 'en:united-states' }).map(f => f.brand), ['Chobani', 'Pilos']);
});

test('the app and MCP pass the country to the ranking, and treat a mirror that ignored it as no country filter', () => {
  const api = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8');
  assert.match(api, /if \(country && data\?\.country_ignored\) countryDropped = true;/);
  assert.equal((api.match(/rankOffSearch\(data, p => this\._mapOFFProduct\(p\), \{ country \}\)/g) || []).length, 2);
  const ext = readFileSync(new URL('../server/lib/external-foods.js', import.meta.url), 'utf8');
  assert.match(ext, /if \(settings\.country && r\.body\?\.country_ignored\) countryDropped = true;/);
  assert.match(ext, /rankOffSearch\(r\.body, p => _mapOff\(p, settings\), \{ country: settings\.country \}\)/);
});

// ── OFF_LOCAL_COUNTRIES: a regional mirror ──────────────────────────────────
async function serve(file) {
  const srv = createServer((req, res) => {
    const body = readFileSync(file);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
    res.end(body);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { url: `http://127.0.0.1:${srv.address().port}/food.parquet`, close: () => new Promise(r => srv.close(r)) };
}

test('a refresh with OFF_LOCAL_COUNTRIES keeps only those countries, and refuses to empty the mirror', async (t) => {
  if (!DuckDBInstance) return t.skip('@duckdb/node-api is not installed here');
  const dump = join(dir, 'dump.parquet');
  await makeParquet(dump);
  const http = await serve(dump);
  t.after(() => http.close());
  const mirror = join(dir, 'regional', 'off.parquet');
  process.env.OFF_LOCAL_DB = mirror;
  process.env.OFF_LOCAL_URL = http.url;
  process.env.OFF_LOCAL_COUNTRIES = 'United States, en:united-kingdom';
  const off = await import('../server/lib/off-local.js?regional');
  assert.deepEqual(off.getRegionalCountries(), ['en:united-states', 'en:united-kingdom']);
  // The setting alone doesn't make the file regional: only a refresh does.
  assert.equal(off.getStatus().regional_countries, null);
  assert.deepEqual(off.getStatus().regional_wanted, ['en:united-states', 'en:united-kingdom']);
  await off.refreshNow({ source: 'test' });
  assert.ok(existsSync(mirror));
  assert.ok(!existsSync(`${mirror}.new`) && !existsSync(`${mirror}.new.regional`) && !existsSync(join(dir, 'regional', '.off-filter-tmp')), 'no leftovers');
  const all = await off.searchByName('greek yogurt', { pageSize: 10 });
  assert.deepEqual(brandsOf(all).sort(), ['Brooklea', 'Chobani', 'Fage', 'Pilos'], 'Milbona (Germany only) left out');
  assert.deepEqual(off.getStatus().regional_countries, ['en:united-states', 'en:united-kingdom'], 'what the file holds now');

  // A misspelled country would empty it: the refresh fails, the mirror stays.
  process.env.OFF_LOCAL_COUNTRIES = 'Untied States';
  await assert.rejects(off.refreshNow({ source: 'test' }), /kept no products/);
  assert.equal(off.getStatus().refresh.state, 'failed');
  const still = await off.searchByName('greek yogurt', { pageSize: 10 });
  assert.equal(still.count, 4, 'the mirror from before keeps answering');
  assert.deepEqual(off.getStatus().regional_countries, ['en:united-states', 'en:united-kingdom'], 'and still says what it holds');
  assert.ok(!existsSync(`${mirror}.new`) && !existsSync(`${mirror}.new.regional`), 'no leftovers after a failure');
  assert.ok(off.lastRefreshFailedAt() > 0);

  // A file without countries_tags can't be filtered: refused, said why.
  const bare = join(dir, 'bare.parquet');
  await makeParquet(bare, { countries: false });
  const http2 = await serve(bare);
  t.after(() => http2.close());
  process.env.OFF_LOCAL_URL = http2.url;
  process.env.OFF_LOCAL_COUNTRIES = 'United States';
  await assert.rejects(off.refreshNow({ source: 'test' }), /no countries_tags list/);
  // Back to the whole world: the next refresh keeps every country.
  process.env.OFF_LOCAL_URL = http.url;
  delete process.env.OFF_LOCAL_COUNTRIES;
  await off.refreshNow({ source: 'test' });
  assert.equal(off.getStatus().regional_countries, null);
  assert.equal((await off.searchByName('greek yogurt', { pageSize: 10 })).count, 5);
  delete process.env.OFF_LOCAL_URL;
});

test('names with accents and apostrophes become Open Food Facts tags', async () => {
  process.env.OFF_LOCAL_COUNTRIES = "Côte d'Ivoire, en:Canada,  ,United States";
  const off = await import('../server/lib/off-local.js?names');
  assert.deepEqual(off.getRegionalCountries(), ['en:cote-d-ivoire', 'en:canada', 'en:united-states']);
  delete process.env.OFF_LOCAL_COUNTRIES;
});

test('after a failed scheduled refresh, the next waits a day instead of re-downloading every hour', () => {
  const day = 24 * 60 * 60 * 1000, now = Date.parse('2026-12-15T12:00:00Z');
  const stale = { now, mtimeMs: now - 8 * day, window: 7 * day };
  assert.equal(refreshDue(stale), true);
  assert.equal(refreshDue({ ...stale, failedAt: now - 60 * 60 * 1000 }), false, 'failed an hour ago');
  assert.equal(refreshDue({ ...stale, failedAt: now - RETRY_AFTER_FAILURE_MS - 1 }), true, 'a day later it tries again');
  assert.equal(refreshDue({ ...stale, mtimeMs: now - day }), false, 'not stale');
  assert.equal(refreshDue({ ...stale, window: null }), false, 'auto-refresh off');
});
