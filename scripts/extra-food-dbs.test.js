/**
 * Extra folder-based Parquet food databases (#193) and host-side ANSES CIQUAL
 * converter (scripts/ciqual-to-parquet.mjs).
 *
 * Covers:
 *   1. Unconfigured and missing directory handling
 *   2. Multi-file *.parquet discovery, naming, and ignoring dotfiles / non-parquet files
 *   3. Parameterized search, ranking, accent folding, pagination, and plain-string schema
 *   4. Barcode lookup across sources (exact, UPC-A -> EAN-13, EAN-13 -> UPC-A)
 *   5. Hot-replace and hot-delete without restarting
 *   6. Corrupt file isolation and automatic recovery
 *   7. Express HTTP routes (/sources, /search, /barcode/:code) + auth / path redaction
 *   8. End-to-end ANSES CIQUAL XML -> Parquet -> extra-food-dbs -> mapOffProduct round-trip
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  utimesSync,
  mkdirSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { mapOffProduct } from '../src/lib/off-map.js';
import {
  buildCiqualParquet,
  decodeXmlText,
  parseCiqualNumber,
  parseXmlBlocks,
} from './ciqual-to-parquet.mjs';

const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
let DuckDBInstance = null;
let express = null;
try {
  ({ DuckDBInstance } = await import('../server/node_modules/@duckdb/node-api/lib/index.js'));
  express = serverRequire('express');
} catch { /* skipped below */ }
const skip = !DuckDBInstance && 'server packages are not installed here';

const rootTmp = mkdtempSync(join(tmpdir(), 'extra-dbs-test-'));
process.env.DB_PATH = join(rootTmp, 'app.db');

let extraDbsMod = null;
let server = null;

after(async () => {
  delete process.env.EXTRA_FOOD_DBS_DIR;
  try { await extraDbsMod?.closeAllExtraDbs(); } catch {}
  try { server?.closeAllConnections?.(); server?.close(); } catch {}
  rmSync(rootTmp, { recursive: true, force: true });
});

async function writeModernParquet(filePath, rows) {
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  const safeOut = filePath.replace(/'/g, "''");
  const jsonPath = filePath + '.seed.ndjson';
  writeFileSync(jsonPath, rows.map(r => JSON.stringify(r)).join('\n'));
  const safeJson = jsonPath.replace(/'/g, "''");
  try {
    await conn.run(`COPY (
      SELECT * FROM read_json(
        '${safeJson}',
        format = 'newline_delimited',
        columns = {
          code: 'VARCHAR',
          product_name: 'STRUCT(lang VARCHAR, text VARCHAR)[]',
          brands: 'VARCHAR',
          lang: 'VARCHAR',
          completeness: 'DOUBLE',
          popularity_key: 'BIGINT',
          nutriments: 'STRUCT(name VARCHAR, "100g" DOUBLE, serving DOUBLE, value DOUBLE, unit VARCHAR, modifier VARCHAR)[]'
        }
      )
    ) TO '${safeOut}' (FORMAT PARQUET)`);
  } finally {
    conn.closeSync();
    inst.closeSync();
    rmSync(jsonPath, { force: true });
  }
}

async function writeLegacyTextParquet(filePath, rows) {
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  const safeOut = filePath.replace(/'/g, "''");
  const jsonPath = filePath + '.legacy.ndjson';
  writeFileSync(jsonPath, rows.map(r => JSON.stringify(r)).join('\n'));
  const safeJson = jsonPath.replace(/'/g, "''");
  try {
    await conn.run(`COPY (
      SELECT * FROM read_json(
        '${safeJson}',
        format = 'newline_delimited',
        columns = {
          code: 'VARCHAR',
          product_name: 'VARCHAR',
          'energy-kcal_100g': 'DOUBLE',
          proteins_100g: 'DOUBLE'
        }
      )
    ) TO '${safeOut}' (FORMAT PARQUET)`);
  } finally {
    conn.closeSync();
    inst.closeSync();
    rmSync(jsonPath, { force: true });
  }
}

test('offline-api marks extra-food-dbs as a slow read so scans never trip offline deadlines', async () => {
  globalThis.BroadcastChannel = undefined;
  const { offlineDeadlineMs } = await import('../src/lib/offline-api.js');
  assert.equal(offlineDeadlineMs('GET', '/api/extra-food-dbs/sources'), null);
  assert.equal(offlineDeadlineMs('GET', '/api/extra-food-dbs/search?source=ciqual&q=oats'), null);
  assert.equal(offlineDeadlineMs('GET', '/api/extra-food-dbs/barcode/12345678'), null);
});

test('unconfigured and missing directory handling', { skip }, async () => {
  delete process.env.EXTRA_FOOD_DBS_DIR;
  extraDbsMod = await import('../server/lib/extra-food-dbs.js');
  assert.equal(extraDbsMod.isExtraDbsConfigured(), false);
  assert.deepEqual(extraDbsMod.getActiveSources(), []);
  assert.deepEqual(await extraDbsMod.listSources({ includePath: true }), {
    enabled: false,
    dir_missing: false,
    sources: [],
  });

  process.env.EXTRA_FOOD_DBS_DIR = join(rootTmp, 'does-not-exist');
  assert.equal(extraDbsMod.isExtraDbsConfigured(), true);
  const st = await extraDbsMod.listSources({ includePath: true });
  assert.equal(st.enabled, true);
  assert.equal(st.dir_missing, true);
  assert.equal(st.dir, process.env.EXTRA_FOOD_DBS_DIR);
  assert.deepEqual(st.sources, []);
});

test('multi-file discovery, search ranking, accent folding, pagination, and plain-string schema', { skip }, async () => {
  const dir = join(rootTmp, 'dbs-multi');
  mkdirSync(dir, { recursive: true });
  process.env.EXTRA_FOOD_DBS_DIR = dir;
  extraDbsMod = await import('../server/lib/extra-food-dbs.js');

  await writeModernParquet(join(dir, 'CIQUAL.parquet'), [
    {
      code: 'ciqual-1',
      product_name: [{ lang: 'main', text: 'Crème fraîche épaisse' }, { lang: 'en', text: 'Thick heavy cream' }],
      brands: '',
      lang: 'fr',
      completeness: 0.9,
      popularity_key: 100,
      nutriments: [{ name: 'energy-kcal', '100g': 292, serving: null, value: 292, unit: 'kcal', modifier: '' }],
    },
    {
      code: 'ciqual-2',
      product_name: [{ lang: 'main', text: 'Soupe à la crème' }, { lang: 'en', text: 'Cream soup' }],
      brands: '',
      lang: 'fr',
      completeness: 0.7,
      popularity_key: 90,
      nutriments: [{ name: 'energy-kcal', '100g': 65, serving: null, value: 65, unit: 'kcal', modifier: '' }],
    },
    {
      code: 'ciqual-3',
      product_name: [{ lang: 'main', text: 'Crème anglaise' }],
      brands: '',
      lang: 'fr',
      completeness: 0.8,
      popularity_key: 200,
      nutriments: [{ name: 'energy-kcal', '100g': 120, serving: null, value: 120, unit: 'kcal', modifier: '' }],
    },
  ]);

  await writeModernParquet(join(dir, 'Local_Bakery.parquet'), [
    {
      code: '0123456789012',
      product_name: [{ lang: 'main', text: 'Sourdough Boule' }],
      brands: 'Corner Loaf',
      lang: 'en',
      completeness: 0.8,
      popularity_key: 50,
      nutriments: [{ name: 'energy-kcal', '100g': 250, serving: null, value: 250, unit: 'kcal', modifier: '' }],
    },
  ]);

  // Legacy plain-string Parquet without popularity_key or brands column.
  await writeLegacyTextParquet(join(dir, 'Simple_CSV.parquet'), [
    { code: '999000111222', product_name: 'Oat Porridge', 'energy-kcal_100g': 68, proteins_100g: 2.4 },
  ]);

  // Dotfiles and non-parquet files must be ignored.
  writeFileSync(join(dir, '.hidden.parquet'), 'not parquet');
  writeFileSync(join(dir, 'notes.txt'), 'ignore me');
  writeFileSync(join(dir, 'partial.parquet.tmp'), 'ignore me');

  const listing = await extraDbsMod.listSources();
  assert.deepEqual(listing.sources.map(s => ({ id: s.id, name: s.name, status: s.status })), [
    { id: 'ciqual', name: 'CIQUAL', status: 'ready' },
    { id: 'local-bakery', name: 'Local Bakery', status: 'ready' },
    { id: 'simple-csv', name: 'Simple CSV', status: 'ready' },
  ]);

  // Accent folding + prefix ranking + popularity tiebreak:
  // "creme" matches all 3; "Crème ..." starts with prefix (_score=2, ciqual-3 higher popularity than ciqual-1)
  // before substring "Soupe à la crème" (_score=1).
  const page1 = await extraDbsMod.searchSource('ciqual', 'creme', { page: 1, pageSize: 2 });
  assert.equal(page1.count, 3);
  assert.equal(page1.hits.length, 2);
  assert.equal(page1.hits[0].code, 'ciqual-3');
  assert.equal(page1.hits[0]._score, 2);
  assert.equal(page1.hits[1].code, 'ciqual-1');
  assert.equal(page1.hits[1]._score, 2);

  const page2 = await extraDbsMod.searchSource('ciqual', 'creme', { page: 2, pageSize: 2 });
  assert.equal(page2.count, 3);
  assert.equal(page2.hits.length, 1);
  assert.equal(page2.hits[0].code, 'ciqual-2');
  assert.equal(page2.hits[0]._score, 1);

  // Brand search on Local Bakery
  const byBrand = await extraDbsMod.searchSource('local-bakery', 'corner');
  assert.equal(byBrand.count, 1);
  assert.equal(byBrand.hits[0].product_name, 'Sourdough Boule');

  // Legacy plain-string column without brands/popularity_key
  const legacy = await extraDbsMod.searchSource('simple-csv', 'oat');
  assert.equal(legacy.count, 1);
  assert.equal(legacy.hits[0].product_name, 'Oat Porridge');
  assert.equal(legacy.hits[0].nutriments['energy-kcal_100g'], 68);
});

test('barcode lookup supports exact, 12-to-13 and 13-to-12 matching across sources', { skip }, async () => {
  const dir = join(rootTmp, 'dbs-barcode');
  mkdirSync(dir, { recursive: true });
  process.env.EXTRA_FOOD_DBS_DIR = dir;
  extraDbsMod = await import('../server/lib/extra-food-dbs.js');

  await writeModernParquet(join(dir, 'Store_Items.parquet'), [
    {
      code: '0036000291452', // 13-digit padded UPC-A
      product_name: [{ lang: 'main', text: 'Sparkling Water' }],
      brands: 'Spring',
      lang: 'en',
      completeness: 0.5,
      popularity_key: 10,
      nutriments: [{ name: 'energy-kcal', '100g': 0, serving: null, value: 0, unit: 'kcal', modifier: '' }],
    },
    {
      code: '360002914599', // 12-digit unpadded UPC-A
      product_name: [{ lang: 'main', text: 'Sparkling Lemon' }],
      brands: 'Spring',
      lang: 'en',
      completeness: 0.5,
      popularity_key: 10,
      nutriments: [{ name: 'energy-kcal', '100g': 5, serving: null, value: 5, unit: 'kcal', modifier: '' }],
    },
  ]);

  const hit12to13 = await extraDbsMod.lookupBarcodeInExtras('036000291452');
  assert.equal(hit12to13.status, 1);
  assert.equal(hit12to13.product.product_name, 'Sparkling Water');
  assert.deepEqual(hit12to13.source, { id: 'store-items', name: 'Store Items' });

  const hit13to12 = await extraDbsMod.lookupBarcodeInExtras('0360002914599');
  assert.equal(hit13to12.status, 1);
  assert.equal(hit13to12.product.product_name, 'Sparkling Lemon');

  const miss = await extraDbsMod.lookupBarcodeInExtras('9999999999999');
  assert.equal(miss.status, 0);
});

test('hot-replace, hot-delete, corrupt file isolation and recovery', { skip }, async () => {
  const dir = join(rootTmp, 'dbs-hot');
  mkdirSync(dir, { recursive: true });
  process.env.EXTRA_FOOD_DBS_DIR = dir;
  extraDbsMod = await import('../server/lib/extra-food-dbs.js');

  const pBakery = join(dir, 'Bakery.parquet');
  const pBroken = join(dir, 'Broken.parquet');

  await writeModernParquet(pBakery, [
    {
      code: 'b-1',
      product_name: [{ lang: 'main', text: 'Croissant v1' }],
      brands: '',
      lang: 'en',
      completeness: 0.5,
      popularity_key: 1,
      nutriments: [],
    },
  ]);
  writeFileSync(pBroken, 'not a parquet header');

  let st = await extraDbsMod.listSources();
  assert.equal(st.sources.length, 2);
  assert.equal(st.sources.find(s => s.id === 'bakery')?.status, 'ready');
  const brokenStatus = st.sources.find(s => s.id === 'broken');
  assert.equal(brokenStatus?.status, 'error');
  assert.ok(brokenStatus?.error);

  // Healthy file still searches cleanly; broken file returns null.
  assert.equal((await extraDbsMod.searchSource('bakery', 'croissant')).hits[0].product_name, 'Croissant v1');
  assert.equal(await extraDbsMod.searchSource('broken', 'anything'), null);

  // Hot-replace Bakery.parquet -> updated data visible immediately.
  const nextTmp = join(dir, '.next-bakery.parquet');
  await writeModernParquet(nextTmp, [
    {
      code: 'b-2',
      product_name: [{ lang: 'main', text: 'Pain au chocolat v2' }],
      brands: '',
      lang: 'en',
      completeness: 0.5,
      popularity_key: 1,
      nutriments: [],
    },
  ]);
  renameSync(nextTmp, pBakery);
  const bump = new Date(Date.now() + 5000);
  utimesSync(pBakery, bump, bump);

  assert.equal((await extraDbsMod.searchSource('bakery', 'croissant')).count, 0);
  assert.equal((await extraDbsMod.searchSource('bakery', 'chocolat')).hits[0].product_name, 'Pain au chocolat v2');

  // Corrupt file overwritten with a valid file -> recovers automatically.
  await writeModernParquet(nextTmp, [
    {
      code: 'ok-1',
      product_name: [{ lang: 'main', text: 'Recovered Almonds' }],
      brands: '',
      lang: 'en',
      completeness: 0.6,
      popularity_key: 1,
      nutriments: [],
    },
  ]);
  renameSync(nextTmp, pBroken);
  utimesSync(pBroken, bump, bump);

  st = await extraDbsMod.listSources();
  assert.equal(st.sources.find(s => s.id === 'broken')?.status, 'ready');
  assert.equal((await extraDbsMod.searchSource('broken', 'almonds')).hits[0].product_name, 'Recovered Almonds');

  // Delete Bakery.parquet -> disappears cleanly.
  rmSync(pBakery);
  st = await extraDbsMod.listSources();
  assert.deepEqual(st.sources.map(s => s.id), ['broken']);
  assert.equal(await extraDbsMod.searchSource('bakery', 'chocolat'), undefined);
});

test('HTTP routes enforce auth and redact folder path for non-admins', { skip }, async () => {
  const dir = join(rootTmp, 'dbs-routes');
  mkdirSync(dir, { recursive: true });
  process.env.EXTRA_FOOD_DBS_DIR = dir;
  extraDbsMod = await import('../server/lib/extra-food-dbs.js');

  await writeModernParquet(join(dir, 'FRIDA.parquet'), [
    {
      code: '5700000000010',
      product_name: [{ lang: 'main', text: 'Rugbrød' }, { lang: 'en', text: 'Rye bread' }],
      brands: '',
      lang: 'da',
      completeness: 0.85,
      popularity_key: 100,
      nutriments: [{ name: 'energy-kcal', '100g': 210, serving: null, value: 210, unit: 'kcal', modifier: '' }],
    },
  ]);

  const { default: db } = await import('../server/db.js');
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'hash', 'admin')`).run();
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (2, 'member', 'hash', 'user')`).run();

  const { default: routes } = await import('../server/routes/extra-food-dbs.js');
  let activeUser = null;
  const app = express();
  app.use('/api/extra-food-dbs', (req, res, next) => { req.user = activeUser; next(); }, routes);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/extra-food-dbs`;

  // Unauthenticated caller must get 401 when user management is active.
  assert.equal((await fetch(`${base}/sources`)).status, 401);

  // Regular user gets ready sources WITHOUT filesystem directory path.
  activeUser = { id: 2, role: 'user' };
  const memberRes = await fetch(`${base}/sources`);
  assert.equal(memberRes.status, 200);
  const memberBody = await memberRes.json();
  assert.equal(memberBody.dir, undefined);
  assert.equal(memberBody.sources[0].id, 'frida');

  // Admin gets directory path.
  activeUser = { id: 1, role: 'admin' };
  const adminBody = await (await fetch(`${base}/sources`)).json();
  assert.equal(adminBody.dir, dir);

  // Search, validation, 404 unknown source, and barcode endpoint.
  assert.equal((await fetch(`${base}/search?q=bread`)).status, 400);
  assert.equal((await fetch(`${base}/search?source=missing&q=bread`)).status, 404);
  const searchBody = await (await fetch(`${base}/search?source=frida&q=rye`)).json();
  assert.equal(searchBody.count, 1);
  assert.equal(searchBody.hits[0].product_name_en, 'Rye bread');

  const bcBody = await (await fetch(`${base}/barcode/5700000000010`)).json();
  assert.equal(bcBody.status, 1);
  assert.equal(bcBody.source.id, 'frida');
  assert.equal(bcBody.product.nutriments['energy-kcal_100g'], 210);
});

test('CIQUAL converter helpers and end-to-end XML -> Parquet -> extra-food-dbs -> mapOffProduct round-trip', { skip }, async () => {
  assert.equal(parseCiqualNumber('12,5'), 12.5);
  assert.equal(parseCiqualNumber('traces'), 0);
  assert.equal(parseCiqualNumber('< 0,5'), null);
  assert.equal(parseCiqualNumber('-'), null);
  assert.equal(parseXmlBlocks('<T><R><a>1 &amp; 2</a><b missing=" "/></R></T>', 'R')[0].a, '1 & 2');
  assert.equal(decodeXmlText('Caf&#233; &amp; th&#xE9; #123;'), 'Café & thé #123;');

  const xmlDir = join(rootTmp, 'ciqual-xml');
  const outDir = join(rootTmp, 'ciqual-out');
  mkdirSync(xmlDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  writeFileSync(join(xmlDir, 'alim_grp_2025_11_03.xml'), `<?xml version="1.0" encoding="utf-8"?>
<TABLE>
  <ALIM_GRP>
    <alim_grp_code>04</alim_grp_code>
    <alim_grp_nom_fr>Viandes, oeufs, poissons</alim_grp_nom_fr>
    <alim_grp_nom_eng>Meat, egg and fish</alim_grp_nom_eng>
    <alim_ssgrp_code>0401</alim_ssgrp_code>
    <alim_ssgrp_nom_fr>Volailles</alim_ssgrp_nom_fr>
    <alim_ssgrp_nom_eng>Poultry</alim_ssgrp_nom_eng>
    <alim_ssssgrp_code>000000</alim_ssssgrp_code>
  </ALIM_GRP>
</TABLE>`);

  writeFileSync(join(xmlDir, 'alim_2025_11_03.xml'), `<?xml version="1.0" encoding="utf-8"?>
<TABLE>
  <ALIM>
    <alim_code>36001</alim_code>
    <alim_nom_fr>Poulet rôti, chair</alim_nom_fr>
    <alim_nom_eng>Roast chicken, meat</alim_nom_eng>
    <alim_grp_code>04</alim_grp_code>
    <alim_ssgrp_code>0401</alim_ssgrp_code>
    <alim_ssssgrp_code>000000</alim_ssssgrp_code>
  </ALIM>
  <ALIM>
    <alim_code>99999</alim_code>
    <alim_nom_fr>Carotte crue</alim_nom_fr>
    <alim_nom_eng>Raw carrot</alim_nom_eng>
    <alim_grp_code>04</alim_grp_code>
    <alim_ssgrp_code>0401</alim_ssgrp_code>
    <alim_ssssgrp_code>000000</alim_ssssgrp_code>
  </ALIM>
</TABLE>`);

  writeFileSync(join(xmlDir, 'compo_2025_11_03.xml'), `<?xml version="1.0" encoding="utf-8"?>
<TABLE>
  <COMPO><alim_code>36001</alim_code><const_code>328</const_code><teneur>165</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>327</const_code><teneur>690</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>25000</const_code><teneur>26,5</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>31000</const_code><teneur>traces</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>32000</const_code><teneur>&lt; 0,5</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>40000</const_code><teneur>6,2</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>40302</const_code><teneur>1,8</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>10004</const_code><teneur>0,25</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>10110</const_code><teneur>100</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>10200</const_code><teneur>12</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>10260</const_code><teneur>1,1</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>51104</const_code><teneur>45</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>52100</const_code><teneur>0,4</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>54101</const_code><teneur>2,5</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>54104</const_code><teneur>1,5</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>56600</const_code><teneur>0,3</teneur></COMPO>
  <COMPO><alim_code>36001</alim_code><const_code>10340</const_code><teneur>22</teneur></COMPO>

  <!-- Legacy CIQUAL 2020 style: no 51104, Retinol 51200 + Beta-Carotene 51330 -->
  <COMPO><alim_code>99999</alim_code><const_code>328</const_code><teneur>36</teneur></COMPO>
  <COMPO><alim_code>99999</alim_code><const_code>51200</const_code><teneur>10</teneur></COMPO>
  <COMPO><alim_code>99999</alim_code><const_code>51330</const_code><teneur>7200</teneur></COMPO>
</TABLE>`);

  const ciqualParquet = join(outDir, 'CIQUAL.parquet');
  const buildRes = await buildCiqualParquet({ inputDir: xmlDir, outputPath: ciqualParquet });
  assert.equal(buildRes.foods, 2);

  process.env.EXTRA_FOOD_DBS_DIR = outDir;
  extraDbsMod = await import('../server/lib/extra-food-dbs.js');

  const frHits = await extraDbsMod.searchSource('ciqual', 'poulet');
  assert.equal(frHits.count, 1);
  const enHits = await extraDbsMod.searchSource('ciqual', 'chicken');
  assert.equal(enHits.count, 1);

  const mappedFr = mapOffProduct(frHits.hits[0], { lang: 'fr' });
  const mappedEn = mapOffProduct(enHits.hits[0], { lang: 'en' });
  assert.equal(mappedFr.name, 'Poulet rôti, chair');
  assert.equal(mappedEn.name, 'Roast chicken, meat');
  assert.equal(mappedFr.nutrition_basis, 'g');
  const approx = (got, want) => assert.ok(Math.abs(got - want) < 1e-6, `expected ${got} ≈ ${want}`);
  approx(mappedFr.nutrition.calories, 165);
  approx(mappedFr.nutrition.kilojoules, 690);
  approx(mappedFr.nutrition.proteins, 26.5);
  approx(mappedFr.nutrition.carbohydrates, 0); // traces -> 0
  assert.equal(mappedFr._offPresent.includes('sugars'), false, 'censored "< 0,5" must be omitted');
  approx(mappedFr.nutrition.fat, 6.2);
  approx(mappedFr.nutrition['saturated-fat'], 1.8);
  approx(mappedFr.nutrition.salt, 0.25);
  approx(mappedFr.nutrition.sodium, 100);
  approx(mappedFr.nutrition.calcium, 12);
  approx(mappedFr.nutrition.iron, 1.1);
  approx(mappedFr.nutrition['vitamin-a'], 45);
  approx(mappedFr.nutrition['vitamin-d'], 0.4);
  approx(mappedFr.nutrition['vitamin-k'], 4); // 2.5 + 1.5
  approx(mappedFr.nutrition.b12, 0.3);
  approx(mappedFr.nutrition.selenium, 22);

  // Verify CIQUAL 2020 Retinol + Beta-carotene -> RAE fallback: 10 + 7200/12 = 610 mcg
  const carrotHits = await extraDbsMod.searchSource('ciqual', 'carotte');
  assert.equal(carrotHits.count, 1);
  const mappedCarrot = mapOffProduct(carrotHits.hits[0], { lang: 'fr' });
  approx(mappedCarrot.nutrition['vitamin-a'], 610);
});
