/**
 * The local Open Food Facts mirror answers with what the label says:
 * allergens, traces, ingredients, origin, NOVA, Nutri-Score, categories
 * and countries, as the live API does. CookTrace's pantry reads these
 * (allergen chips, NOVA and Nutri-Score badges, the origin flag), and a
 * mirror hit without them showed allergens as unknown.
 *
 * The parquet here has the stock Hugging Face snapshot's column types
 * (int32 nova_group, float32 completeness, VARCHAR[] tags, localized
 * ingredients_text); nothing reaches Open Food Facts or Hugging Face.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let DuckDBInstance = null;
try { ({ DuckDBInstance } = await import('../server/node_modules/@duckdb/node-api/lib/index.js')); } catch { /* skipped below */ }

test('a mirror hit carries the label fields the live API has', async (t) => {
  if (!DuckDBInstance) return t.skip('@duckdb/node-api is not installed here');
  const dir = mkdtempSync(join(tmpdir(), 'off-label-'));
  const file = join(dir, 'off.parquet');
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  await conn.run(`COPY (SELECT * FROM (VALUES
    ('3017620422003', [{'lang': 'main', 'text': 'Nutella'}], 'Ferrero',
     ['en:milk', 'en:nuts', 'en:soybeans'], ['en:gluten'],
     [{'lang': 'main', 'text': 'Zucker, Palmöl, Haselnüsse'}, {'lang': 'en', 'text': 'Sugar, palm oil, hazelnuts'}],
     ['en:sugar', 'en:palm-oil', 'en:hazelnut'], ['en:italy'], ['en:villers-ecalles-france'],
     CAST(4 AS INTEGER), 'e', CAST(0.875 AS FLOAT), ['en:spreads', 'en:cocoa-and-hazelnuts-spreads'], ['en:france', 'en:united-states'], 'fr'),
    ('0000000000017', [{'lang': 'en', 'text': 'Plain Water'}], 'Spring',
     CAST([] AS VARCHAR[]), CAST([] AS VARCHAR[]),
     CAST(NULL AS STRUCT(lang VARCHAR, text VARCHAR)[]),
     CAST([] AS VARCHAR[]), CAST([] AS VARCHAR[]), CAST([] AS VARCHAR[]),
     CAST(NULL AS INTEGER), NULL, CAST(0.2 AS FLOAT), CAST([] AS VARCHAR[]), ['en:united-states'], 'en')
  ) AS t(code, product_name, brands, allergens_tags, traces_tags, ingredients_text, ingredients_tags,
         origins_tags, manufacturing_places_tags, nova_group, nutriscore_grade, completeness,
         categories_tags, countries_tags, lang)) TO '${file}' (FORMAT PARQUET)`);
  conn.closeSync(); inst.closeSync();

  process.env.OFF_LOCAL_DB = file;
  const off = await import('../server/lib/off-local.js?labels');
  const hit = await off.lookupByBarcode('3017620422003');
  assert.equal(hit.status, 1);
  const p = hit.product;
  assert.equal(p.product_name, 'Nutella');
  assert.deepEqual(p.allergens_tags, ['en:milk', 'en:nuts', 'en:soybeans']);
  assert.deepEqual(p.traces_tags, ['en:gluten']);
  assert.equal(p.ingredients_text, 'Sugar, palm oil, hazelnuts', 'the English ingredients when there are some');
  assert.deepEqual(p.ingredients_tags, ['en:sugar', 'en:palm-oil', 'en:hazelnut']);
  assert.deepEqual(p.origins_tags, ['en:italy']);
  assert.deepEqual(p.manufacturing_places_tags, ['en:villers-ecalles-france']);
  assert.deepEqual(p.countries_tags, ['en:france', 'en:united-states']);
  assert.deepEqual(p.categories_tags, ['en:spreads', 'en:cocoa-and-hazelnuts-spreads']);
  assert.equal(p.nova_group, 4);
  assert.equal(p.nutriscore_grade, 'e');
  assert.ok(Math.abs(p.completeness - 0.875) < 1e-6);

  // Nothing read from the label: empty lists, no NOVA or grade, so an app
  // can tell "no allergens listed" from "not read yet".
  const water = (await off.lookupByBarcode('0000000000017')).product;
  assert.deepEqual(water.allergens_tags, []);
  assert.equal(water.ingredients_text, '');
  assert.equal(water.nova_group, undefined);
  assert.equal(water.nutriscore_grade, undefined);

  // Name search hits carry the same fields.
  const found = await off.searchByName('nutella', { pageSize: 5 });
  assert.deepEqual(found.hits[0].allergens_tags, ['en:milk', 'en:nuts', 'en:soybeans']);
  assert.equal(found.hits[0].nova_group, 4);
  delete process.env.OFF_LOCAL_DB;
});
