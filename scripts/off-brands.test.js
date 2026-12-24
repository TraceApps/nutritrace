/**
 * Searches that name a brand and a product (src/lib/off-brands.js, the same
 * file in NutriTrace and CookTrace). Open Food Facts matches words within one
 * field, so "silk unsweetened almond milk" found nothing while six products
 * named "Unsweetened Almond Milk" have Silk as their brand. No network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brandSearchUrl, askWithBrands, offBrandName, namesBrand } from '../src/lib/off-brands.js';

const search = (q, extra = '&page_size=50&page=2&langs=en') =>
  `https://search.openfoodfacts.org/search?q=${encodeURIComponent(q)}${extra}`;
const q = (url) => new URL(url).searchParams.get('q');

test('a search also asks for its first or last words as the brand', () => {
  const wide = brandSearchUrl(search('Great Value milk +countries:"en:united-states"'));
  assert.equal(q(wide),
    '((Great Value milk)'
    + ' OR ((brands:"xx:great" OR brands:"xx:Great") Value milk)'
    + ' OR ((brands:"xx:great-value" OR brands:"xx:great value" OR brands:"xx:Great Value") milk)'
    + ' OR ((brands:"xx:milk" OR brands:"xx:Milk") Great Value)'
    + ' OR ((brands:"xx:value-milk" OR brands:"xx:value milk" OR brands:"xx:Value Milk" OR brands:"xx:Value milk") Great))'
    + ' +countries:"en:united-states"');
  const p = new URL(wide).searchParams;
  assert.deepEqual([p.get('page_size'), p.get('page'), p.get('langs')], ['50', '2', 'en']);
});

test('what was escaped stays escaped in the name and is plain in the brand', () => {
  const s = q(brandSearchUrl(search("ben & jerry's 12\\\" cone")));
  assert.match(s, /^\(\(ben & jerry's 12\\" cone\) OR /);
  assert.match(s, /brands:"xx:ben-jerry-s"/);
  assert.equal((s.match(/(?<!\\)"/g) || []).length % 2, 0, 'quotes stay paired');
});

test('an accented brand is also asked for as the index writes it', () => {
  assert.match(q(brandSearchUrl(search('nestlé cereal'))), /brands:"xx:nestle" OR brands:"xx:nestlé"/);
});

test('everything else is asked as it is', () => {
  for (const u of [
    search('silk'), search('a b c d e f g h i j k l m n o p q'), search('mac AND cheese'), search(''),
    'https://world.openfoodfacts.org/api/v3/product/0036632076984?lc=en',
    'https://api.nal.usda.gov/fdc/v1/foods/search?query=silk%20milk', 'not a url',
  ]) assert.equal(brandSearchUrl(u), u);
});

const reply = (count, status = 200) => new Response(JSON.stringify({ count, hits: [] }), { status });
const run = async (...answers) => {
  const asked = [];
  const res = await askWithBrands(search('silk almond milk'), async (u) => {
    asked.push(q(u) === 'silk almond milk' ? 'plain' : 'brands');
    const a = answers[asked.length - 1];
    if (a instanceof Error) throw a;
    return a;
  });
  return { asked, status: res.status, count: res.data ? res.data.count : (await res.json()).count };
};

test('few products: asked again with the brand', async () => {
  assert.deepEqual(await run(reply(0), reply(6)), { asked: ['plain', 'brands'], status: 200, count: 6 });
  // Android's own requests answer with `data`.
  assert.deepEqual(await run({ status: 200, data: { count: 9 } }, { status: 200, data: { count: 40 } }),
    { asked: ['plain', 'brands'], status: 200, count: 40 });
});

test('plenty of products: left as it is', async () => {
  assert.deepEqual(await run(reply(10000)), { asked: ['plain'], status: 200, count: 10000 });
});

test('when the brand search fails, the first answer stands', async () => {
  for (const bad of [reply(null, 400), reply(null, 429), reply(null, 503), new Error('network'), reply(0)]) {
    assert.deepEqual(await run(reply(3), bad), { asked: ['plain', 'brands'], status: 200, count: 3 });
  }
});

test('a search that fails is passed on, not asked again', async () => {
  for (const s of [400, 429, 503]) assert.deepEqual((await run(reply(null, s))).asked, ['plain']);
});

test('brands read as people write them', () => {
  for (const [brands, want] of [
    [['xx:silk', 'xx:Wwf Operating Company'], 'Silk'], [['xx:great-value'], 'Great Value'],
    [['xx:Coca-Cola'], 'Coca-Cola'], [['xx:lay-s'], "Lay's"], [['xx:h-e-b'], 'H-E-B'],
    [['xx:coca cola'], 'Coca Cola'], ['Silk, Danone', 'Silk'], ['hy-vee', 'hy-vee'],
    [[], ''], [undefined, ''], [null, ''],
  ]) assert.equal(offBrandName(brands), want);
});

test('a search names a brand however it is spaced or punctuated', () => {
  assert.ok(namesBrand('silk unsweetened almond milk', 'SILK'));
  assert.ok(namesBrand('lays classic', "LAY'S"));
  assert.ok(namesBrand('popcorn lesser evil', 'LESSEREVIL'));
  assert.ok(!namesBrand('silky tofu', 'Silk'));
  assert.ok(!namesBrand('milk', 'Milk Bar'));
  assert.ok(!namesBrand('milk', ''));
  assert.ok(!namesBrand('', 'Silk'));
});

test('every request to the public search goes through it', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(read('../server/routes/proxy.js'), /askWithBrands\(url, u => fetchChecked\(u,/);
  assert.match(read('../server/lib/external-api.js'), /askWithBrands\(url, u => _fetch\(u,/);
  assert.match(read('../src/lib/api.js'), /askWithBrands\(url, u => NativeHttp\.get\(\{ url: u,/);
});
