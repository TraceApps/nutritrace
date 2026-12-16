/**
 * Guards on the local Open Food Facts mirror (OFF_LOCAL_DB), the same file in
 * NutriTrace and CookTrace:
 *
 *   - Air-gap (OFF_LOCAL_ONLY) holds while the mirror can't answer at all (a
 *     file that won't open, or one still downloading), and with no
 *     OFF_LOCAL_DB at all. It used to switch itself off then, so lookups
 *     quietly went to the public service.
 *   - A mirror that won't open mends: a new file copied over it is opened,
 *     and Refresh Now downloads one (it used to answer "OFF_LOCAL_DB is not
 *     set" and the mirror stayed off until a restart).
 *   - OFF_LOCAL_ONLY=0 / false is off, not on.
 *   - A search can't ask for millions of rows (the proxy passes page and
 *     page_size from the request, before sign-in in CookTrace), past page
 *     100 there is nothing more, and a query's words are capped.
 *   - Mirror hits carry their relevance (_score), so the app keeps a better
 *     name match above a better product.
 *   - Tag columns stored as text still come back as lists.
 *   - Settings' status shows where the file lives only to admins.
 *
 * DNS lookups are trapped, so a request that slipped past the air-gap is
 * recorded and fails here instead of reaching the internet.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import dns from 'node:dns/promises';

const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
let DuckDBInstance = null, express = null;
try {
  ({ DuckDBInstance } = await import('../server/node_modules/@duckdb/node-api/lib/index.js'));
  express = serverRequire('express');
} catch { /* skipped below */ }
const skip = !DuckDBInstance && 'server packages are not installed here';

const outbound = [];
dns.lookup = async (host) => { outbound.push(host); throw new Error('no network in tests'); };
const dir = mkdtempSync(join(tmpdir(), 'off-guards-'));
process.env.DB_PATH = join(dir, 'app.db');
let server = null;
after(() => server?.close());

test('OFF_LOCAL_ONLY: 0, false, no, off and empty are off; anything else is on', async () => {
  const { airGapEnv } = await import('../server/lib/off-local.js?env');
  const saved = process.env.OFF_LOCAL_ONLY;
  for (const [v, want] of [['1', true], ['true', true], ['YES', true], ['on', true], ['2', true],
                           ['0', false], ['false', false], ['No', false], ['off', false], ['', false], [' ', false]]) {
    process.env.OFF_LOCAL_ONLY = v;
    assert.equal(airGapEnv(), want, JSON.stringify(v));
  }
  delete process.env.OFF_LOCAL_ONLY;
  assert.equal(airGapEnv(), false, 'unset');
  if (saved !== undefined) process.env.OFF_LOCAL_ONLY = saved;
});

test("air-gapped, a mirror that won't open doesn't send lookups to the public service", { skip }, async () => {
  const bad = join(dir, 'broken.parquet');
  writeFileSync(bad, 'not a parquet file');
  process.env.OFF_LOCAL_DB = bad;
  process.env.OFF_LOCAL_ONLY = '1';
  const off = await import('../server/lib/off-local.js');
  assert.equal(await off.searchByName('milk'), null, 'the mirror fails to open');
  assert.equal(off.isLocalOffEnabled(), false);
  assert.equal(off.isLocalOffOnly(), true, 'still air-gapped');

  const { default: proxy } = await import('../server/routes/proxy.js');
  const app = express();
  app.use('/api/proxy', proxy);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/proxy?url=`;
  for (const target of [
    'https://search.openfoodfacts.org/search?q=milk&page_size=20',
    'https://world.openfoodfacts.org/api/v3/product/3017620422003?lc=en',
    'https://api.nal.usda.gov/fdc/v1/foods/search?query=milk',
  ]) {
    for (const live of ['', '&live=1']) {
      const r = await fetch(base + encodeURIComponent(target) + live);
      assert.equal(r.status, 503, target + live);
      assert.match((await r.json()).error, /OFF_LOCAL_ONLY/);
    }
  }
  assert.deepEqual(outbound, [], 'nothing was looked up, let alone fetched');
  const st = off.getStatus();
  assert.equal(st.disabled, true);
  assert.ok(st.open_error, 'Settings can say why');

  // A good file copied over the bad one is opened, no restart.
  const good = join(dir, 'good.parquet');
  await writeParquet(good, 3);
  copyFileSync(good, join(dir, 'next.parquet'));
  renameSync(join(dir, 'next.parquet'), bad);
  assert.equal(off.isLocalOffEnabled(), true, 'a new file is worth opening');
  assert.equal((await off.searchByName('milk')).count, 3);
  assert.equal(off.getStatus().open_error, '');

  // Broken again; Refresh Now downloads a good copy and the mirror is back.
  writeFileSync(join(dir, 'next.parquet'), 'still not a parquet file');
  renameSync(join(dir, 'next.parquet'), bad);
  await off.reopenConnection();
  assert.equal(off.getStatus().disabled, true);
  app.get('/food.parquet', (req, res) => res.sendFile(good));
  process.env.OFF_LOCAL_URL = `http://127.0.0.1:${server.address().port}/food.parquet?token=SECRETTOKEN`;
  const { default: routes } = await import('../server/routes/off-local.js');
  let as = null;
  app.use('/api/off-local', express.json(), (req, res, next) => { req.user = as; next(); }, routes);
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/off-local/refresh`, { method: 'POST' });
  assert.equal(r.status, 200, 'Refresh Now takes on a mirror that will not open');
  for (let i = 0; i < 100 && (off.getStatus().refresh.state !== 'idle' || off.getStatus().disabled); i++) {
    await new Promise(res => setTimeout(res, 100));
  }
  assert.equal(off.getStatus().disabled, false);
  assert.equal((await off.searchByName('milk')).count, 3, 'back');

  // Where the file lives and comes from: admins only, and the URL's secrets hidden.
  const { default: db } = await import('../server/db.js');
  db.prepare(`INSERT INTO users (username, password_hash, role) VALUES ('pat', 'x', 'user'), ('ann', 'x', 'admin')`).run();
  const status = async () => (await fetch(`http://127.0.0.1:${server.address().port}/api/off-local/status`)).json();
  as = { id: 1, role: 'user' };
  const mine = await status();
  assert.equal(mine.db_path, undefined);
  assert.equal(mine.download_url, undefined);
  assert.equal(mine.enabled, true);
  as = { id: 2, role: 'admin' };
  const admin = await status();
  assert.equal(admin.db_path, bad);
  assert.doesNotMatch(admin.download_url, /SECRETTOKEN/);

  // Not air-gapped: a scan reads the mirror; Refresh from OFF (live=1) asks
  // Open Food Facts itself (the trapped lookup shows it tried).
  delete process.env.OFF_LOCAL_ONLY;
  const scan = 'https://world.openfoodfacts.org/api/v3/product/0000000000002?lc=en';
  const hit = await fetch(base + encodeURIComponent(scan));
  assert.equal((await hit.json()).product?.code, '0000000000002');
  assert.deepEqual(outbound, []);
  await fetch(base + encodeURIComponent(scan) + '&live=1');
  assert.deepEqual(outbound, ['world.openfoodfacts.org']);
  outbound.length = 0;

  // OFF_LOCAL_ONLY without OFF_LOCAL_DB (lost on the way into the container)
  // is still air-gapped.
  delete process.env.OFF_LOCAL_DB;
  process.env.OFF_LOCAL_ONLY = 'true';
  assert.equal(off.isLocalOffOnly(), true);
  const usda = await fetch(base + encodeURIComponent('https://api.nal.usda.gov/fdc/v1/foods/search?query=milk'));
  assert.equal(usda.status, 503);
  assert.deepEqual(outbound, []);
});

async function writeParquet(file, n) {
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  await conn.run(`COPY (SELECT lpad(CAST(i AS VARCHAR), 13, '0') AS code, [{'lang': 'en', 'text': 'Milk ' || i}] AS product_name,
                  'Brand' AS brands, i AS popularity_key, ['en:france'] AS countries_tags
                  FROM range(1, ${n + 1}) t(i)) TO '${file}' (FORMAT PARQUET)`);
  conn.closeSync(); inst.closeSync();
}

test('a mirror search answers at most 100 rows, from page 100 at the deepest', { skip }, async () => {
  const file = join(dir, 'pages.parquet');
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  await conn.run(`COPY (SELECT lpad(CAST(i AS VARCHAR), 13, '0') AS code, [{'lang': 'en', 'text': 'Milk ' || i}] AS product_name,
                  'Brand' AS brands, i AS popularity_key, 'en:france,en:united-states' AS countries_tags
                  FROM range(1, 301) t(i)) TO '${file}' (FORMAT PARQUET)`);
  conn.closeSync(); inst.closeSync();
  process.env.OFF_LOCAL_DB = file;
  delete process.env.OFF_LOCAL_ONLY;
  const off = await import('../server/lib/off-local.js?pages');
  const big = await off.searchByName('milk', { pageSize: 5_000_000 });
  assert.equal(big.page_size, 100);
  assert.equal(big.hits.length, 100);
  assert.equal(big.count, 300);
  const last = await off.searchByName('milk', { page: 100, pageSize: 2 });
  assert.equal(last.hits.length, 2, 'page 100 is the deepest');
  const deep = await off.searchByName('milk', { page: 101, pageSize: 2 });
  assert.deepEqual(deep.hits, [], 'past it, nothing more (not page 100 again)');
  assert.equal((await off.searchByName('milk', { page: 1e9 })).hits.length, 0);
  const junk = await off.searchByName('milk', { page: 'x', pageSize: -4 });
  assert.equal(junk.page, 1);
  assert.equal(junk.page_size, 1);

  // Relevance: a name that starts with the query beats one that only has it.
  assert.ok(big.hits.every(h => h._score === 2), 'Milk 1.. start with "milk"');
  assert.ok((await off.searchByName('7')).hits.every(h => h._score === 1), '"Milk 7" only has "7"');
  // Words past the eighth are left out of the scan.
  assert.equal((await off.searchByName('milk milk milk milk milk milk milk milk zzz')).count, 300);

  // countries_tags as text: a list, and the Search Country still applies.
  const hit = await off.lookupByBarcode('0000000000007');
  assert.deepEqual(hit.product.countries_tags, ['en:france', 'en:united-states']);
  assert.equal((await off.searchByName('milk +countries:"en:germany"', { pageSize: 5 })).count, 0);
  assert.equal((await off.searchByName('milk +countries:"en:france"', { pageSize: 5 })).count, 300);
});
