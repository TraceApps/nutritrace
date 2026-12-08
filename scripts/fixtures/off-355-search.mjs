/**
 * Runs the app's own Open Food Facts name search (src/lib/api.js, as the web
 * app runs it, through /api/proxy) against replies recorded from
 * search.openfoodfacts.org in 2026-12 (off-355-country.json), and prints what
 * it found and asked as JSON. Used by off-country-355.test.js.
 *
 *   node off-355-search.mjs '<{ country, mode }>'
 *
 * mode 'index' answers as the index does now: `countries_tags` is refused
 * (400), `countries` filters. 'refuse' refuses any country field (a rename
 * the app doesn't know yet), 'down' answers 503 to everything, 'limited' 429.
 * Same loading as client-food-search.mjs: api.js is written for Vite.
 */
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (url.includes('/src/') && url.endsWith('.js')) {
      return { ...r, source: String(r.source).replaceAll('import.meta.env', "({ DEV: false, PROD: true, BASE_URL: '/', MODE: 'test' })") };
    }
    return r;
  },
});

const fx = JSON.parse(readFileSync(new URL('./off-355-country.json', import.meta.url), 'utf8'));
const { country = null, mode = 'index' } = JSON.parse(process.argv[2] || '{}');

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
store.set('wl:userId', '1');
if (country) store.set('wl_u1_offSearchCountry', JSON.stringify(country));
store.set('wl_u1_offSearchLanguage', JSON.stringify('pt'));
globalThis.window = globalThis;
globalThis.location = new URL('http://localhost/');
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };

const asked = [];
globalThis.fetch = async (input) => {
  const u = new URL(String(input), 'http://localhost');
  if (u.pathname !== '/api/proxy') throw new Error(`unexpected request ${u}`);
  const target = new URL(u.searchParams.get('url'));
  const q = target.searchParams.get('q') || '';
  asked.push(q);
  let rec;
  if (mode === 'down') rec = { status: 503, body: { error: 'Upstream 503' } };
  else if (mode === 'limited') rec = { status: 429, body: { error: 'Upstream 429' } };
  else if (/\+\w+:"en:/.test(q) && (mode === 'refuse' || q.includes('countries_tags:'))) rec = fx.old_field;
  else if (q.includes('countries:"en:brazil"')) rec = fx.new_field;
  else if (q.includes('countries:')) rec = fx.other_country;
  else rec = fx.world;
  // The server's /api/proxy passes the upstream status through.
  return { ok: rec.status >= 200 && rec.status < 300, status: rec.status, json: async () => rec.body };
};

const { API } = await import('../../src/lib/api.js');
const meta = await API.searchByNameWithMeta('leite ninho', 1);
const plain = await API.searchByName('leite ninho', 1);
console.log(JSON.stringify({
  asked,
  meta: { names: meta.items.map(f => f.name), totalHits: meta.totalHits, failed: !!meta.failed, countryDropped: !!meta.countryDropped },
  plain: plain.map(f => f.name),
}));
process.exit(0);
