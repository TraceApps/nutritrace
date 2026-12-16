/**
 * gs1-country.js: whether a barcode was issued under a country's GS1
 * prefixes, for ranking Open Food Facts results by the Search Country
 * (#363). Shared by the app (off-rank.js) and the server's local mirror
 * (server/lib/off-local.js), so both rank alike.
 *
 * A product sold in several countries often has one Open Food Facts entry
 * per packaging, all tagged with every country it's sold in: a search for
 * the United States found the French and Moroccan packaging of a drink
 * before the US one. The prefix of the barcode names the GS1 organization
 * that issued it, so it says which packaging is the country's own. GS1
 * notes that a prefix does not prove where a product was made, so it only
 * breaks ties between results that match equally well; it never filters.
 *
 * Prefixes are the first three digits of the 13-digit form of the barcode
 * (a 12-digit UPC-A gets a leading 0, a 14-digit GTIN-14 starting with 0
 * drops it), from GS1's published Company Prefix table
 * (gs1.org/standards/id-keys/company-prefix; the per-country list at
 * en.wikipedia.org/wiki/List_of_GS1_country_codes). UPC-A codes (000-139)
 * count for both the United States and Canada: GS1 Canada issues them as
 * well as its own 754-755. 8-digit codes, and 13-digit ones starting 00000
 * (a padded 8-digit code, which GS1 keeps apart), carry no country prefix.
 * Keys are the Open Food Facts country tags the Search Country setting
 * sends (offCountryTag in off-map.js).
 *
 * Only where a country's own packaging is clearly marked does the prefix
 * rank results (RANKED_COUNTRIES): UPC-A in the United States and Canada.
 * Elsewhere shelves are full of imports under their maker's country prefix
 * (French and Dutch codes in Belgium, German in Austria, British in
 * Ireland), and ranking a country's own codes first would bury the
 * everyday products. The table covers every Search Country so the rule can
 * widen if that proves wrong.
 */

const UPC = [[0, 139]];

/** The countries whose own barcodes rank first (see above). */
export const RANKED_COUNTRIES = new Set(['en:united-states', 'en:canada']);

export const GS1_COUNTRY_PREFIXES = {
  'en:argentina': [[778, 779]],
  'en:australia': [[930, 939]],
  'en:austria': [[900, 919]],
  'en:belgium': [[540, 549]],
  'en:brazil': [[789, 790]],
  'en:canada': [...UPC, [754, 755]],
  'en:chile': [[780, 780]],
  'en:china': [[680, 681], [690, 699]],
  'en:denmark': [[570, 579]],
  'en:finland': [[640, 649]],
  'en:france': [[300, 379]],
  'en:germany': [[400, 440]],
  'en:india': [[890, 890]],
  'en:ireland': [[539, 539]],
  'en:italy': [[800, 839]],
  'en:japan': [[450, 459], [490, 499]],
  'en:mexico': [[750, 750]],
  'en:netherlands': [[870, 879]],
  'en:new-zealand': [[940, 949]],
  'en:norway': [[700, 709]],
  'en:poland': [[590, 590]],
  'en:portugal': [[560, 560]],
  'en:singapore': [[888, 888]],
  'en:south-africa': [[600, 601]],
  'en:south-korea': [[880, 881]],
  'en:spain': [[840, 849]],
  'en:sweden': [[730, 739]],
  'en:switzerland': [[760, 769]],
  'en:ukraine': [[482, 482]],
  'en:united-kingdom': [[500, 509]],
  'en:united-states': UPC,
};

/** The 13-digit form of a barcode, or null: a 12-digit UPC-A with a
 *  leading 0, a 13-digit EAN as is, a 14-digit GTIN-14 starting 0 without
 *  it. */
function _ean13(code) {
  const digits = String(code ?? '').trim();
  if (!/^\d+$/.test(digits)) return null;
  if (digits.length === 12) return `0${digits}`;
  if (digits.length === 13) return digits;
  if (digits.length === 14 && digits.startsWith('0')) return digits.slice(1);
  return null;
}

/** The GS1 prefix of a barcode (0-999), or null when it has none: a code
 *  starting 00000 is a padded 8-digit code (GS1 keeps 0000001-0000099
 *  apart for them), not a prefix. */
export function gs1Prefix(code) {
  const ean = _ean13(code);
  if (!ean || ean.startsWith('00000')) return null;
  return Number(ean.slice(0, 3));
}

/** True when the barcode was issued under the country's GS1 prefixes.
 *  False for a country without a table (World included) or a code without
 *  a prefix. */
export function barcodeOfCountry(code, countryTag) {
  const ranges = GS1_COUNTRY_PREFIXES[countryTag];
  if (!ranges) return false;
  const p = gs1Prefix(code);
  return p != null && ranges.some(([lo, hi]) => p >= lo && p <= hi);
}

/** Whether results for this Search Country rank its own barcodes first:
 *  only RANKED_COUNTRIES (see above). */
export function ranksOwnBarcodes(countryTag) {
  return RANKED_COUNTRIES.has(countryTag);
}

/** The same test as SQL for DuckDB, over a column of barcode text: 0 when
 *  the barcode is the country's own, else 1, for an ORDER BY. Null when the
 *  country has no table. Built only from the numbers above, so it is safe
 *  to put in a query as is. */
export function sqlCountryBarcodeRank(countryTag, column = 'code') {
  const ranges = GS1_COUNTRY_PREFIXES[countryTag];
  if (!ranges) return null;
  const c = `CAST(${column} AS VARCHAR)`;
  const ean = `(CASE WHEN regexp_full_match(${c}, '\\d{12}') THEN '0' || ${c}
                    WHEN regexp_full_match(${c}, '\\d{13}') THEN ${c}
                    WHEN regexp_full_match(${c}, '0\\d{13}') THEN substr(${c}, 2) END)`;
  const prefix = `TRY_CAST(substr(${ean}, 1, 3) AS INTEGER)`;
  const within = ranges.map(([lo, hi]) => `${prefix} BETWEEN ${Number(lo)} AND ${Number(hi)}`).join(' OR ');
  return `(CASE WHEN ${ean} IS NOT NULL AND NOT starts_with(${ean}, '00000') AND (${within}) THEN 0 ELSE 1 END)`;
}
