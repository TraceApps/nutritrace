/**
 * #355: with a Search Country set, every Open Food Facts name search came
 * back empty. search-a-licious no longer has a `countries_tags` field (it is
 * `countries`, filled from countries_tags) and refused the whole query with
 * a 400; the app showed that as no results. The query now names
 * `countries`; if Open Food Facts refuses the country filter again, the same
 * search runs without it and says so; and a search that gets no answer is
 * said on screen instead of looking like no results. Runs the app's own
 * search code against replies recorded from search.openfoodfacts.org
 * (scripts/fixtures/off-355-search.mjs), never the live service.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { offSearchUrl, offRetryWithoutCountry, OFF_COUNTRY_FIELD } from '../src/lib/off-map.js';

const run = (opts) => JSON.parse(execFileSync(process.execPath,
  [new URL('./fixtures/off-355-search.mjs', import.meta.url).pathname, JSON.stringify(opts)], { encoding: 'utf8' }));
const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const fx = JSON.parse(read('./fixtures/off-355-country.json'));

test('the recorded index refuses countries_tags and filters by countries', () => {
  assert.equal(fx.old_field.status, 400);
  assert.match(fx.old_field.body.errors[0].description, /Search field 'countries_tags' not found in index config/);
  assert.equal(fx.new_field.status, 200);
  assert.ok(fx.new_field.body.count > 0);
  assert.equal(fx.other_country.body.count, 0, 'another country really filters');
});

test('the country goes in as the field the index has', () => {
  assert.equal(OFF_COUNTRY_FIELD, 'countries');
  const q = new URL(offSearchUrl('leite ninho', { country: 'en:brazil', lang: 'pt' })).searchParams.get('q');
  assert.equal(q, 'leite ninho +countries:"en:brazil"');
  assert.equal(new URL(offSearchUrl('leite ninho', { lang: 'pt' })).searchParams.get('q'), 'leite ninho');
});

test('only Open Food Facts refusing the query is worth asking again without the country', () => {
  for (const s of [400, 404, 422]) assert.equal(offRetryWithoutCountry(s), true, String(s));
  for (const s of [429, 500, 502, 503]) assert.equal(offRetryWithoutCountry(s), false, String(s));
});

test("with Brazil set, the search finds Brazil's products in one request", () => {
  const r = run({ country: 'Brazil' });
  assert.deepEqual(r.asked, ['leite ninho +countries:"en:brazil"', 'leite ninho +countries:"en:brazil"']);
  assert.ok(r.meta.names.length > 0, 'found');
  assert.equal(r.meta.totalHits, fx.new_field.body.count);
  assert.equal(r.meta.failed, false);
  assert.equal(r.meta.countryDropped, false);
  assert.ok(r.plain.length > 0, "quick log, Trace and the meal editor's search find them too");
});

test('a country refused again: the same search without it, said so, never empty', () => {
  const r = run({ country: 'Brazil', mode: 'refuse' });
  assert.deepEqual(r.asked.slice(0, 2), ['leite ninho +countries:"en:brazil"', 'leite ninho']);
  assert.ok(r.meta.names.length > 0);
  assert.equal(r.meta.countryDropped, true);
  assert.equal(r.meta.failed, false);
  assert.ok(r.plain.length > 0);
});

test('World sends no country and asks once', () => {
  const r = run({ country: 'World' });
  assert.deepEqual(r.asked, ['leite ninho', 'leite ninho']);
  assert.ok(r.meta.names.length > 0);
  assert.equal(r.meta.countryDropped, false);
});

test("no answer is a failed search, not no results, and isn't asked again", () => {
  for (const mode of ['down', 'limited']) {
    const r = run({ country: 'Brazil', mode });
    assert.equal(r.meta.failed, true, mode);
    assert.deepEqual(r.meta.names, []);
    assert.equal(r.asked.length, 2, `${mode}: one request each, no retry without the country`);
  }
});

// The server's MCP search does the same: proven against its own mock in
// mcp-external-foods.test.js (a refused country, the retry, and the note).

// ── The Foods page says which search failed ────────────────────────────────
const foods = read('../src/routes/Foods.svelte');
const en = JSON.parse(read('../src/i18n/en.json'));

test('every source reports a search that got no answer', () => {
  const api = read('../src/lib/api.js');
  assert.match(api, /return \{ items: \[\], totalHits: 0, page, hasMore: false, failed: true \};\n    \}\n  \},\n\n  async contributeToOFF/, 'Open Food Facts');
  assert.equal((api.match(/hasMore: false, failed: true \}/g) || []).length, 3, 'OFF, USDA, and ExtraFoodDbs thrown');
  assert.match(api, /failed: res\.status === 401 \|\| res\.status === 403 \? 'key' : true \}/, 'USDA refusing the key says which');
  const mealie = read('../src/lib/mealieApi.js');
  assert.match(mealie, /if \(data == null\) return \{ items: \[\], totalHits: 0, page, hasMore: false, failed: this\.isConfigured\(\) \};/);
  const ct = read('../src/lib/cooktraceApi.js');
  assert.equal((ct.match(/if \(raw && !raw\.ok\) return \{ items: \[\], totalHits: 0, page, hasMore: false, failed: true \};/g) || []).length, 2,
    'recipes and pantry; not set up (raw null) is not a failure');
});

test('a failed single-source search says so; the All tab names what it couldn’t search', () => {
  assert.match(foods, /\{#if _failedSources\[searchSource\]\}[\s\S]{0,240}cloud_off[\s\S]{0,120}_failedSources\[searchSource\] === 'key' \? \$_\('foods\.usda_key_refused'\) : \$_\('foods\.search_failed'/);
  assert.match(foods, /foods\.all_mode\.not_searched', \{ values: \{ sources: _failedNames\.join\(', '\) \} \}/);
  for (const k of ['mealie', 'cooktrace', 'ctpantry', 'off', 'usda']) {
    assert.match(foods, new RegExp(`\\{:else if _failedSources\\.${k}\\}\\{\\$_\\('foods\\.source_failed'\\)\\}`), k);
  }
  // Each search sets its own outcome; a new search starts clean.
  assert.match(foods, /async function onSearch\(\) \{\s+clearTimeout\(searchTimeout\);\s+const seq = \+\+_searchSeq;\s+_failedSources = \{\};\s+_offCountryDropped = false;/);
  assert.match(foods, /const r = await Mealie\.searchWithMeta\(search, 1, 10\);/);
  assert.match(foods, /const r = await CookTrace\.searchWithMeta\(search, 1, 25\);/);
  // Found without the country: a note above the results, in both views.
  assert.equal((foods.match(/\{#if _offCountryNote\}/g) || []).length, 2);
});

test('with sources pinned, only the ones picked are named', () => {
  assert.match(foods, /\.filter\(k => _failedSources\[k\] && \(searchSource !== 'all' \|\| \(pinnedSources, _isSourceActive\(k\)\)\)\)/);
  assert.match(foods, /\$: _offCountryNote = _offCountryDropped && \(searchSource !== 'all' \|\| \(pinnedSources, _isSourceActive\('off'\)\)\);/);
});

test('a search that answers late leaves the newer one alone', () => {
  const fn = foods.match(/async function onSearch\(\) \{[\s\S]*?\n  async function pickMealieRecipe/)[0];
  assert.match(fn, /const seq = \+\+_searchSeq;/);
  // Every write after a request waits for its answer is behind the check.
  const awaits = (fn.match(/const r = await (API|USDA|ExtraFoodDbs|Mealie|CookTrace)\./g) || []).length;
  const guarded = (fn.match(/const r = await (API|USDA|ExtraFoodDbs|Mealie|CookTrace)\.[^;]*;\n\s+if \(seq !== _searchSeq\) return;/g) || []).length;
  assert.equal(guarded, awaits);
  assert.equal((fn.match(/\.then\(r => \{\n\s+if \(seq !== _searchSeq\) return;/g) || []).length, 6, 'every source in All');
  assert.equal((fn.match(/\.catch\(\(\) => \{ if \(seq !== _searchSeq\) return;/g) || []).length, 6);
  assert.doesNotMatch(fn, /finally \{ loading = false; \}/, 'a stale search never clears the newer one\'s spinner');
  for (const name of ['loadMoreExternal', 'loadMoreAll']) {
    const more = foods.match(new RegExp(`async function ${name}\\(\\) \\{[\\s\\S]*?\\n  \\}`))[0];
    assert.match(more, /const seq = _searchSeq;/, name);
    assert.match(more, /if \(r\.countryDropped\) _offCountryDropped = true;/, `${name}: a later page found without the country says so`);
  }
  assert.match(foods, /!_allCooktraceHasMore && !_allCtPantryHasMore\) return;/, 'only pantry pages left still loads them');
});

test('the words exist in English', () => {
  assert.match(en.foods.search_failed, /\{source\}/);
  assert.equal(typeof en.foods.source_failed, 'string');
  assert.match(en.foods.off_country_dropped, /Search Country/);
  assert.match(en.foods.usda_key_refused, /API key/);
  assert.match(en.foods.all_mode.not_searched, /\{sources\}/);
});
