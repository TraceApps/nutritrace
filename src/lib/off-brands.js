/**
 * off-brands.js: brands in food searches. The same file in NutriTrace and
 * CookTrace, used by the apps and their servers.
 *
 * Open Food Facts' search index keeps brands in their own field and matches
 * the words of a search within one field at a time. "silk unsweetened almond
 * milk" therefore found nothing, though six products named "Unsweetened
 * Almond Milk" have Silk as their brand: only products that repeat the brand
 * in their name were ever found. The brand field matches whole values only,
 * each written "xx:" plus the brand as somebody typed it or as a slug
 * ("xx:silk", "xx:Great Value", "xx:great-value").
 *
 * So a search that finds few products is asked again, also taking its first
 * (or last) words as a brand and the others as the name. One that finds plenty
 * stays as it is: in "chocolate milk" or "organic milk" those brand matches
 * (there is a brand "Chocolate") would come out on top, and the index has no
 * way to weigh them down.
 *
 * This happens as the request leaves for the public service (the server's
 * proxy, or the Android app asking directly), never in the search itself: a
 * local mirror (OFF_LOCAL_DB) already looks in names and brands together and
 * reads the plain words.
 */

const SEARCH_HOST = 'search.openfoodfacts.org';
const ENOUGH = 200;    // products a search finds before brands are left out
const BRAND_WAIT_MS = 6000;
const MAX_WORDS = 16;
const FIRST_WORDS = 4; // the longest brand tried at the start ...
const LAST_WORDS = 2;  // ... and at the end of a search

const _cap = (w) => w.charAt(0).toUpperCase() + w.slice(1);
const _unescape = (w) => w.replace(/\\(.)/g, '$1');

/** The ways the index may write a brand made of these (unescaped) words. */
function _brandValues(words) {
  const typed = words.join(' ').replace(/["\\]/g, '').trim();
  const lower = typed.toLowerCase();
  const slug = lower.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  if (!slug) return [];
  // The index's slugs drop accents ("xx:nestle").
  const bare = slug.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
  return [...new Set([bare, slug, lower, lower.split(' ').map(_cap).join(' '), typed])];
}

/** An Open Food Facts search address that also looks for the brand, or the
 *  same address when there is nothing to add. */
export function brandSearchUrl(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  if (u.hostname !== SEARCH_HOST || u.pathname !== '/search') return url;
  // The words, then the Search Country's clause (offSearchUrl).
  const m = /^(.*?)((?:\s\+\w+:"[^"]*")*)$/s.exec((u.searchParams.get('q') || '').trim());
  const text = m[1].trim();
  const words = text.split(/\s+/);
  if (words.length < 2 || words.length > MAX_WORDS) return url;
  // Words the index reads as operators: leave that search as typed.
  if (words.some((w) => /^(AND|OR|NOT|TO)$/.test(w))) return url;
  const either = [`(${text})`];
  const add = (brand, rest) => {
    const values = _brandValues(brand.map(_unescape));
    if (!values.length) return;
    either.push(`((${values.map((v) => `brands:"xx:${v}"`).join(' OR ')}) ${rest.join(' ')})`);
  };
  for (let n = 1; n <= Math.min(FIRST_WORDS, words.length - 1); n++) add(words.slice(0, n), words.slice(n));
  for (let n = 1; n <= Math.min(LAST_WORDS, words.length - 1); n++) add(words.slice(-n), words.slice(0, -n));
  if (either.length === 1) return url;
  u.searchParams.set('q', `(${either.join(' OR ')})${m[2]}`);
  return u.toString();
}

/** A reply read into memory with how many products it found (null when it
 *  doesn't say). Android's replies carry `data`; the others are Responses. */
async function _counted(res) {
  if (!(res.status >= 200 && res.status < 300)) return { res, count: null };
  let body = res.data;
  if (body === undefined) {
    body = await res.text();
    res = new Response(body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
  }
  try {
    const count = (typeof body === 'string' ? JSON.parse(body) : body)?.count;
    return { res, count: typeof count === 'number' ? count : null };
  } catch { return { res, count: null }; }
}

/**
 * Ask for `url` with `ask(url)`, a request. An Open Food Facts search that
 * finds few products is asked again looking for the brand too; if that fails,
 * is refused (a search field was renamed before, nutritrace#355) or takes too
 * long, the first answer stands.
 */
export async function askWithBrands(url, ask) {
  const wide = brandSearchUrl(url);
  if (wide === url) return ask(url);
  const plain = await _counted(await ask(url));
  if (plain.count === null || plain.count >= ENOUGH) return plain.res;
  let timer;
  try {
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), BRAND_WAIT_MS); });
    const more = await Promise.race([ask(wide).then(_counted), late]);
    return more.count !== null && more.count > plain.count ? more.res : plain.res;
  } catch {
    return plain.res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A product's first brand, readable. Search results write it as the index
 * does ("xx:great-value"); product pages write it as people do and are left
 * alone.
 */
export function offBrandName(brands) {
  const first = String((Array.isArray(brands) ? brands[0] : String(brands || '').split(',')[0]) || '').trim();
  const m = /^[a-z]{2}:(.+)$/.exec(first);
  if (!m) return first;
  const value = m[1].trim();
  // Written by a person: "Great Value", "Coca-Cola".
  if (value !== value.toLowerCase()) return value;
  const words = value.split(/[-\s]+/).filter(Boolean);
  // "h-e-b" is initials; "lay-s" was "Lay's".
  if (words.length > 1 && words.every((w) => w.length === 1)) return words.join('-').toUpperCase();
  return words.map(_cap).join(' ').replace(/(\p{L}{2,}) S(?= |$)/gu, "$1's");
}

/** Whether a search names this brand: "lays classic" names "LAY'S". */
export function namesBrand(query, brand) {
  const squash = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const wanted = squash(brand);
  if (!wanted) return false;
  const words = String(query || '').split(/\s+/).map(squash).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    for (let j = i, joined = ''; j < words.length && joined.length < wanted.length; j++) {
      joined += words[j];
      if (joined === wanted) return true;
    }
  }
  return false;
}
