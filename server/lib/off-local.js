/**
 * server/lib/off-local.js — local Open Food Facts DuckDB lookups.
 *
 * Opt-in via the OFF_LOCAL_DB env var (filesystem path to a DuckDB file or
 * parquet file). When set, the OFF proxy in server/routes/proxy.js tries the
 * local mirror first for barcode + name-search requests; on a miss (or any
 * error) it falls back to the remote api.openfoodfacts.org unless
 * OFF_LOCAL_ONLY=1 is set (air-gapped mode).
 *
 * Designed so a self-hoster on an air-gapped network or in a strict-egress
 * environment can run NutriTrace's food-lookup features without ever calling
 * the public OFF API.
 *
 * Mirror refresh (issue #22 follow-up):
 *   - Initial pull: on startup, if OFF_LOCAL_DB points to a missing file the
 *     module kicks a background download of OFF_LOCAL_URL (defaults to
 *     https://challenges.openfoodfacts.org/products.duckdb). Lookups during
 *     the download fall through to the public API (unless OFF_LOCAL_ONLY).
 *   - Scheduled refresh: server-side scheduler reads the
 *     `off_local_refresh_interval` app_config row (off|daily|weekly|monthly,
 *     default weekly) and calls refreshNow() when the file's mtime exceeds
 *     the interval.
 *   - Manual refresh: POST /api/off-local/refresh from the Settings UI.
 *   - Atomic swap: download to `<path>.new`, validate it opens, close the
 *     read-only connection, mv over the old file, reopen. A failed mid-flight
 *     download never corrupts the running mirror.
 *
 * Schema assumed: the official OFF DuckDB build exposes a `products` table
 * with columns code, product_name, brands, categories_tags, image_url,
 * image_small_url, serving_size, serving_quantity, quantity, plus a nested
 * `nutriments` STRUCT containing fields like `energy-kcal_100g`,
 * `proteins_100g`, etc. We read defensively — missing columns produce nulls
 * rather than errors so the feature degrades gracefully if OFF rotates the
 * schema.
 *
 * Output shape mirrors the public OFF API responses byte-for-byte where it
 * matters to the client (status/product for /api/v0/product/<code>.json,
 * hits/page/page_size for /search). The client code in src/lib/api.js doesn't
 * know whether the data came from local or remote.
 */
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { logger } from '../logger.js';
import { redactUrl } from './redact-url.js';
import { stripAccents } from './search-text.js';
import { sqlCountryBarcodeRank, ranksOwnBarcodes } from '../../src/lib/gs1-country.js';

// OFF removed their pre-built DuckDB snapshot from challenges.openfoodfacts.org
// some time before rc.38 shipped (the URL now 302s back to the main site,
// confirmed dead via curl + verified no replacement DuckDB endpoint exists at
// static.openfoodfacts.org or world.openfoodfacts.org). The maintained dump
// is now the Parquet file on Hugging Face; DuckDB can query it natively via
// read_parquet() so the lookup code below stays mostly the same — we just
// open an in-memory DB and create a view over the Parquet on first init
// when the local file ends in .parquet. Existing users with a real .duckdb
// file from before rc.39 continue to work unchanged (extension auto-detect).
const DEFAULT_DOWNLOAD_URL = 'https://huggingface.co/datasets/openfoodfacts/product-database/resolve/main/food.parquet?download=true';

let _conn = null;            // DuckDB connection — created lazily on first use
let _instance = null;        // DuckDB instance — kept so we can close + reopen on swap
let _initPromise = null;     // single-flight init guard
let _disabled = false;       // kill switch after init failure (cleared by a refresh or a new file)
let _openError = '';         // why the file failed to open, for Settings
let _failedMtime = null;     // the file's mtime when it failed: a new file is tried again
let _dbPath = null;          // resolved path for log messages

// A DuckDB connection runs one statement at a time. Two at once, a search and
// its count or two people searching together, fail now and then with "Failed
// to execute prepared statement", so every request-time query waits its turn.
let _queue = Promise.resolve();
function _query(conn, sql, params) {
  const run = _queue.then(() => conn.runAndReadAll(sql, params));
  _queue = run.catch(() => {});
  return run;
}
// Searches waiting their turn. Each one scans the whole file, so past this
// many a search is turned away (the app asks Open Food Facts, or, air-gapped,
// shows the search as failed) instead of every search waiting behind a flood.
export const MAX_WAITING_SEARCHES = 64;
let _searchesWaiting = 0;
let _isParquet = false;      // true when the mirror is the HF Parquet shape;
                             // controls which SQL + which JS adapter run
// #186 — set when the parquet mirror carries the OFF popularity_key
// column (present in the stock Hugging Face snapshot). Detected once
// at init so searchByName can add it as a within-rank tiebreak
// without binder-erroring on custom parquet files that lack it.
let _hasPopularityKey = false;
// #363: how the mirror holds the countries a product is sold in, so a name
// search can keep to the Search Country: 'list' (the stock snapshot's
// countries_tags VARCHAR[]), 'text' (a custom file with it as one string),
// or null (no such column: the search can't keep to a country, and says so).
let _countriesKind = null;
// When the last refresh failed (ms), so the scheduler can wait before the
// next try instead of downloading the whole dump again every hour.
let _refreshLastFailedAt = 0;
export function lastRefreshFailedAt() { return _refreshLastFailedAt; }

// Refresh state — mirrored back to the client via /api/off-local/status.
// Single in-flight refresh at a time (mutex via _refreshPromise).
let _refreshState = 'idle';  // 'idle' | 'downloading' | 'filtering' (regional, #363) | 'failed'
let _refreshProgress = 0;    // 0..1
let _refreshBytesDone = 0;
let _refreshBytesTotal = 0;
let _refreshStartedAt = 0;
let _refreshLastOkAt = 0;    // ms epoch of last successful refresh (in-process)
let _refreshLastError = '';
let _refreshPromise = null;

export function isLocalOffEnabled() {
  return !!process.env.OFF_LOCAL_DB && (!_disabled || _failedFileReplaced());
}

/** The file that failed to open has been replaced (by hand, or copied over),
 *  so it is worth opening again. */
function _failedFileReplaced() {
  let mtime = null;
  try { mtime = fs.statSync(process.env.OFF_LOCAL_DB || '').mtimeMs; } catch { /* gone */ }
  return mtime != null && mtime !== _failedMtime;
}

/** OFF_LOCAL_ONLY as set: `1`, `true`, `yes` or anything else but empty,
 *  `0`, `false`, `no` and `off` (any case) means air-gap. */
export function airGapEnv() {
  const v = String(process.env.OFF_LOCAL_ONLY ?? '').trim();
  return !/^(?:|0|false|no|off)$/i.test(v);
}

/** Air-gap: OFF_LOCAL_ONLY is on. Read from that setting alone, not from
 *  whether the mirror is set up or opened: a mirror that fails to open (a bad
 *  file, a missing DuckDB binding) or an OFF_LOCAL_DB lost on the way into
 *  the container must not quietly send lookups to the public service on an
 *  air-gapped server. */
export function isLocalOffOnly() {
  return airGapEnv();
}

export function getDbPath() {
  return process.env.OFF_LOCAL_DB || null;
}

/**
 * #363: the countries a regional mirror keeps (OFF_LOCAL_COUNTRIES), as Open
 * Food Facts country tags: `en:united-states`, `united-states` or
 * `United States`, comma-separated. Empty: the whole world, as before.
 */
export function getRegionalCountries() {
  const out = [];
  for (const raw of String(process.env.OFF_LOCAL_COUNTRIES || '').split(',')) {
    const name = raw.trim();
    if (!name) continue;
    // Open Food Facts' tag for a name: unaccented, lowercase, words joined
    // by hyphens ("Côte d'Ivoire" -> en:cote-d-ivoire).
    const slug = stripAccents(name.toLowerCase().replace(/^en:/, ''))
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (slug) out.push(`en:${slug}`);
    else if (!_warnedCountries.has(name)) {
      _warnedCountries.add(name);
      logger.warn(`[off-local] OFF_LOCAL_COUNTRIES: can't read "${name}" as a country; left out`);
    }
  }
  return [...new Set(out)];
}
const _warnedCountries = new Set();

export function getDownloadUrl() {
  return process.env.OFF_LOCAL_URL || DEFAULT_DOWNLOAD_URL;
}

/** Snapshot of mirror health for the Settings UI. Safe to expose to any
 *  authenticated user — values are not sensitive (file size + timestamps +
 *  refresh progress). */
export function getStatus() {
  const enabled = !!process.env.OFF_LOCAL_DB;
  const only    = isLocalOffOnly();
  const p       = getDbPath();
  let size_bytes = null;
  let mtime_ms   = null;
  let age_days   = null;
  if (p) {
    try {
      const st = fs.statSync(p);
      size_bytes = st.size;
      mtime_ms   = st.mtimeMs;
      age_days   = (Date.now() - st.mtimeMs) / (24 * 60 * 60 * 1000);
    } catch { /* file not yet downloaded — leave null */ }
  }
  return {
    enabled,
    only,
    disabled: _disabled,
    // Why the file failed to open; empty while it opens (or isn't there yet).
    open_error: _disabled ? _openError : '',
    db_path: p,
    download_url: redactUrl(getDownloadUrl()),
    // The countries the mirror file holds (null: every country), and the
    // ones OFF_LOCAL_COUNTRIES asks for, which a refresh brings it to.
    regional_countries: _heldCountries(p),
    regional_wanted: getRegionalCountries(),
    size_bytes,
    mtime_ms,
    age_days,
    refresh: {
      state: _refreshState,
      progress: _refreshProgress,
      bytes_done: _refreshBytesDone,
      bytes_total: _refreshBytesTotal,
      started_at: _refreshStartedAt || null,
      last_ok_at: _refreshLastOkAt || null,
      last_error: _refreshLastError || '',
    },
  };
}

async function _init() {
  if (_conn) return _conn;
  if (_disabled) {
    // A file swapped in by hand (or copied over a bad one) is tried again;
    // the same file that failed is not, until a refresh replaces it.
    if (!_failedFileReplaced()) return null;
    _disabled = false;
    _openError = '';
    _initPromise = null;
  }
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    _dbPath = process.env.OFF_LOCAL_DB;
    if (!_dbPath) { _disabled = true; return null; }
    // If the file is missing we cannot open it. Don't disable — the initial
    // download (kicked from primeFromStartup) may still complete and call
    // reopenConnection() to swap us in.
    if (!fs.existsSync(_dbPath)) {
      logger.info(`[off-local] db not yet present at ${_dbPath}; waiting for download/refresh.`);
      _initPromise = null;        // allow re-init after the file appears
      return null;
    }
    try {
      // Dynamic import so the dep isn't loaded when the feature is off.
      const { DuckDBInstance } = await import('@duckdb/node-api');
      // Two supported file formats:
      //   *.parquet — open an IN-MEMORY DuckDB, expose the parquet file as a
      //               view named `products`. Required since OFF retired their
      //               native .duckdb snapshot; the maintained dump is parquet
      //               on Hugging Face. DuckDB does row-group pruning so per-
      //               barcode lookups are still <1s on the 7-8 GB file.
      //   *.duckdb  — open the file directly read-only. Legacy path for users
      //               who pointed OFF_LOCAL_DB at a pre-rc.39 .duckdb file.
      // Detect format by file CONTENT (magic bytes), not filename. Lets
      // users keep their old OFF_LOCAL_DB=/data/off.duckdb path even when
      // the downloaded file is actually Parquet, and vice versa.
      // Parquet files start (and end) with "PAR1"; DuckDB native files do
      // not. Any other content fails open in the catch below.
      _isParquet = _sniffParquet(_dbPath);
      if (_isParquet) {
        _instance = await DuckDBInstance.create(':memory:');
        _conn = await _instance.connect();
        const safePath = _dbPath.replace(/'/g, "''");
        await _conn.run(`CREATE OR REPLACE VIEW products AS SELECT * FROM read_parquet('${safePath}');`);
      } else {
        _instance = await DuckDBInstance.create(_dbPath, { access_mode: 'READ_ONLY' });
        _conn = await _instance.connect();
      }
      // #186 — probe once for popularity_key so searchByName knows
      // whether the within-rank popularity tiebreak is safe to emit.
      // Stock HF snapshot has it; a custom parquet may not, and an
      // unconditional reference would binder-error the query.
      try {
        const probe = await _conn.runAndReadAll(
          `SELECT 1 FROM information_schema.columns WHERE table_name = 'products' AND column_name = 'popularity_key' LIMIT 1`
        );
        _hasPopularityKey = probe.getRowObjects().length > 0;
      } catch { _hasPopularityKey = false; }
      try {
        const probe = await _conn.runAndReadAll(
          `SELECT data_type FROM information_schema.columns WHERE table_name = 'products' AND column_name = 'countries_tags' LIMIT 1`
        );
        const type = String(probe.getRowObjects()[0]?.data_type || '');
        _countriesKind = !type ? null : /\[\]$|^LIST/i.test(type) ? 'list' : /CHAR|TEXT|STRING/i.test(type) ? 'text' : null;
      } catch { _countriesKind = null; }
      logger.info(`[off-local] ready: mirror at ${_dbPath} (${_isParquet ? 'parquet via in-memory view' : 'native duckdb'})${_hasPopularityKey ? ', popularity_key present' : ''}${_countriesKind ? ', countries_tags present' : ', no countries_tags (Search Country not applied)'}${isLocalOffOnly() ? ' (air-gap mode, remote disabled)' : ''}`);
      return _conn;
    } catch (e) {
      _disabled = true;
      _openError = String(e.message || e).slice(0, 300);
      try { _failedMtime = fs.statSync(_dbPath).mtimeMs; } catch { _failedMtime = null; }
      try { _conn?.closeSync?.(); } catch {}
      try { _instance?.closeSync?.(); } catch {}
      _conn = null;
      _instance = null;
      _initPromise = null;
      logger.warn(`[off-local] can't open the mirror at ${_dbPath} (${_openError}); ${isLocalOffOnly() ? 'air-gapped, so food lookups fail' : 'using the public Open Food Facts'} until a refresh or a new file replaces it.`);
      return null;
    }
  })();
  return _initPromise;
}

/** Close the current DuckDB connection (if any) so a freshly-swapped file
 *  can be reopened with new data. Safe to call repeatedly. */
async function _closeConnection() {
  try {
    if (_conn) {
      try { _conn.closeSync?.(); } catch { /* older versions don't expose closeSync */ }
      try { _conn.disconnectSync?.(); } catch {}
    }
  } catch { /* swallow */ }
  try {
    if (_instance) {
      try { _instance.closeSync?.(); } catch {}
    }
  } catch {}
  _conn = null;
  _instance = null;
  _initPromise = null;
  _disabled = false;             // clear the kill switch — fresh file may work
  _openError = '';
  _failedMtime = null;
}

/** Force the next lookup to re-open the DuckDB file. Called after an atomic
 *  swap so subsequent queries see the new data. */
export async function reopenConnection() {
  await _closeConnection();
  await _init();
}

/** Try to look up a single product by barcode. Returns the OFF API v0/v2
 *  response shape ({status, code, product}) or null if not found / error. */
export async function lookupByBarcode(code) {
  const conn = await _init();
  if (!conn) return null;
  const safeCode = String(code || '').trim();
  if (!safeCode) return null;
  try {
    let rows = (await _query(conn,
      `SELECT * FROM products WHERE code = $1 LIMIT 1`,
      [safeCode]
    )).getRowObjects();

    // UPC-A → EAN-13 retry. OFF stores 12-digit UPC-A codes with a
    // leading zero (canonical EAN-13 form), so a caller passing the raw
    // 12-digit scan misses unless we retry padded. The PWA scanner path
    // already normalizes via Foods.svelte#handleScan; this is the
    // defensive layer covering any other caller — AI tools that look up
    // a product by user-typed code, manual barcode entry in the food
    // editor, sync-time validation, or third-party callers of the proxy.
    // Single retry, only when the original code is exactly 12 digits, so
    // we don't accidentally widen the search for other formats.
    if (!rows.length && /^\d{12}$/.test(safeCode)) {
      rows = (await _query(conn,
        `SELECT * FROM products WHERE code = $1 LIMIT 1`,
        ['0' + safeCode]
      )).getRowObjects();
    }
    // And the other way: an app that pads every UPC-A to 13 digits (as
    // CookTrace's scanner does) still finds an older entry stored with 12.
    if (!rows.length && /^0\d{12}$/.test(safeCode)) {
      rows = (await _query(conn,
        `SELECT * FROM products WHERE code = $1 LIMIT 1`,
        [safeCode.slice(1)]
      )).getRowObjects();
    }

    if (!rows.length) {
      return { status: 0, status_verbose: 'product not found', code: safeCode };
    }
    return {
      status: 1,
      status_verbose: 'product found',
      code: safeCode,
      product: _toOffProduct(rows[0]),
    };
  } catch (e) {
    logger.warn(`[off-local] barcode lookup failed for ${safeCode}: ${e.message}`);
    return null;
  }
}

/** Search by free-text against product_name + brands. */
// The most a search answers at once, and the deepest page. The proxy passes
// page and page_size from the request (anyone who can reach it, in
// CookTrace before sign-in), so an unbounded size could load the whole file.
export const MAX_PAGE_SIZE = 100;
export const MAX_PAGE = 100;
export const MAX_QUERY_WORDS = 8;

export async function searchByName(query, { page = 1, pageSize = 20 } = {}) {
  const conn = await _init();
  if (!conn) return null;
  pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(pageSize)) || 20));
  page = Math.max(1, Math.floor(Number(page)) || 1);
  // Past the last page there is nothing more, rather than the last page
  // again, so a list that keeps loading stops.
  if (page > MAX_PAGE) return { hits: [], count: 0, page, page_size: pageSize };
  // The frontend now builds Lucene-syntax queries for search-a-licious
  // ('foo bar +countries:"en:norway"' + backslash-escapes on reserved
  // chars like `+ - ! ( ) { } [ ] ^ " ~ * ? : \ / && ||`). The local mirror
  // does SQL LIKE matching, so Lucene syntax would never match. Strip:
  //   1. Trailing filter clauses of the form `+field:"value"` or `-field:value`
  //   2. Backslash-escapes on reserved chars so 'Ben \\& Jerry\\'s' becomes
  //      'Ben & Jerry\\'s' for the LIKE match.
  //   3. Leftover Lucene operators (`&&`, `||`, standalone `+`/`-` prefixes
  //      on unrelated tokens) that would still be baked into the pattern.
  // #363: the Search Country clause is read out first and applied as a
  // filter on countries_tags (the stock snapshot has it), with the country's
  // own barcodes first among equal matches (lib gs1-country.js). Both field
  // names are read: `countries` (the app since #355) and `countries_tags`
  // (an older app). A mirror without the column searches every country and
  // says so (country_ignored), and the app shows that.
  const raw = String(query || '').trim();
  const countryMatch = /\+countries(?:_tags)?:"(en:[a-z0-9-]+)"/i.exec(raw);
  const country = countryMatch ? countryMatch[1].toLowerCase() : null;
  const q = raw
    .replace(/[+\-]\w+:"[^"]*"/g, '')   // +field:"value" and -field:"value"
    .replace(/[+\-]\w+:\S+/g, '')       // +field:value / -field:value (unquoted)
    .replace(/\\(.)/g, '$1')            // unescape \x → x
    .replace(/\s+&&\s+|\s+\|\|\s+/g, ' ') // strip boolean operators
    .replace(/\s+/g, ' ')
    .trim();
  if (!q) return { hits: [], count: 0, page, page_size: pageSize };
  // #190 (@systems-monitor): tokenize on whitespace and AND per-token
  // matches so "dunkin croissant" and "croissant dunkin" both find a
  // "Bacon Egg and Cheese Croissant (Dunkin')" hit. Previously the
  // whole query was one `%q%` pattern, so multi-word searches were
  // exact-phrase-and-adjacent, which silently missed most legitimate
  // matches. The prefix-rank CASE keeps using the full phrase so
  // exact-phrase starts still sort first.
  const _escLike = t => t.toLowerCase().replace(/[%_]/g, c => '\\' + c);
  // A query typed without accents cannot match a catalog that spells the
  // product with them ("creme" vs "crème fraîche"), and Spanish, Portuguese
  // and French products in OFF are full of them. DuckDB can strip accents in
  // SQL, but doing it per row costs roughly 7x the scan on a stock snapshot,
  // so the folded comparison is a fallback rather than the default: the fast
  // pass runs first and the folded one only when it found nothing at all.
  // strip_accents() drops combining marks only, so the needle is folded the
  // same way (stripAccents, not foldText).
  const _escLikeFolded = t => stripAccents(t).replace(/[%_]/g, c => '\\' + c);
  // A name is a few words; a query of hundreds only makes the scan slower.
  const words = q.split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_WORDS).map(w => w.slice(0, 64));
  const toks = words.map(t => `%${_escLike(t)}%`);
  const toksFolded = words.map(t => `%${_escLikeFolded(t)}%`);
  const phrase = words.join(' ');
  const startPattern = `${_escLike(phrase)}%`;
  const startPatternFolded = `${_escLikeFolded(phrase)}%`;
  const offset = Math.max(0, (page - 1) * pageSize);
  try {
    // Two SQL shapes — Parquet's product_name is LIST<{lang,text}> so we
    // need list_filter to LIKE-match any localized entry; legacy DuckDB's
    // product_name is a single string so the simple LIKE works directly.
    // #186 (@systems-monitor): within-rank tiebreak. Prefix-match rank
    // alone leaves table-scan order to fill the page, which on the
    // stock HF snapshot buries the mainline product ("Nutella") under
    // near-zero-popularity regional clones, and a parallel scan is not
    // guaranteed stable so the order can even shift run-to-run. Sort
    // by popularity_key when the column exists (stock snapshot does);
    // fall back to code ASC for determinism on custom parquet files
    // that lack it. Legacy .duckdb branch already had a length-based
    // tiebreak so it stays untouched.
    const parquetTiebreak = _hasPopularityKey
      ? 'popularity_key DESC NULLS LAST'
      : 'code ASC';
    // #188 (@systems-monitor): match the code column too so typed or
    // pasted barcodes resolve via the text-search endpoint. The
    // scanner path uses a separate exact-code lookup, so without
    // this a plain-HTTP install (no camera scanner) and any desktop
    // user has no barcode path at all. LIKE preserves substring
    // semantics so partial barcodes still match.
    // #189 (@systems-monitor): append `code ASC` so both ORDER BY
    // clauses are a total order. popularity_key isn't unique (many
    // products share a score), and LENGTH(product_name) isn't
    // either — without a unique final key, LIMIT/OFFSET across
    // independent page queries can duplicate some rows across
    // adjacent pages and silently drop others. `code` is unique
    // per row so it makes the sort deterministic and pages
    // partition cleanly.
    // #190: parameters are [...toks, startPattern, pageSize, offset].
    // $1..$N are the token patterns (each AND-joined against name /
    // brands / code), $(N+1) is the full-phrase start-pattern used
    // by the rank CASE, and $(N+2), $(N+3) are page + offset.
    // `folded` swaps LOWER(x) for strip_accents(LOWER(x)) on the text
    // columns. `code` is digits, so it never needs folding.
    const _txt = (expr, folded) => folded ? `strip_accents(LOWER(${expr}))` : `LOWER(${expr})`;
    const tokWhereParquetFor = (folded) => toks.map((_, i) =>
      `(LEN(list_filter(product_name, x -> ${_txt('x.text', folded)} LIKE $${i+1} ESCAPE '\\')) > 0
             OR ${_txt('brands', folded)} LIKE $${i+1} ESCAPE '\\'
             OR code LIKE $${i+1} ESCAPE '\\')`
    ).join('\n         AND ');
    const tokWhereLegacyFor = (folded) => toks.map((_, i) =>
      `(${_txt('product_name', folded)} LIKE $${i+1} ESCAPE '\\'
             OR ${_txt('brands', folded)} LIKE $${i+1} ESCAPE '\\'
             OR code LIKE $${i+1} ESCAPE '\\')`
    ).join('\n         AND ');
    // The country, inlined: it matched en:[a-z0-9-]+ above, so it can't
    // carry anything but a tag.
    const countryWhere = !country || !_countriesKind ? ''
      : _countriesKind === 'list'
        ? `\n         AND list_contains(countries_tags, '${country}')`
        : `\n         AND regexp_matches(LOWER(COALESCE(countries_tags, '')), '(^|[^a-z0-9:-])${country}([^a-z0-9-]|$)')`;
    const countryRank = country && ranksOwnBarcodes(country) ? sqlCountryBarcodeRank(country) : null;
    const countryOrder = countryRank ? `${countryRank} ASC, ` : '';
    const startIdx = toks.length + 1;
    const pageIdx  = toks.length + 2;
    const offIdx   = toks.length + 3;
    const sqlFor = (folded) => _isParquet
      ? `SELECT *,
              CASE WHEN LEN(list_filter(product_name, x -> ${_txt('x.text', folded)} LIKE $${startIdx} ESCAPE '\\')) > 0 THEN 0 ELSE 1 END AS _rank
           FROM products
          WHERE ${tokWhereParquetFor(folded)}${countryWhere}
          ORDER BY _rank ASC, ${countryOrder}${parquetTiebreak}, code ASC
          LIMIT $${pageIdx} OFFSET $${offIdx}`
      : `SELECT *, CASE WHEN ${_txt('product_name', folded)} LIKE $${startIdx} ESCAPE '\\' THEN 0 ELSE 1 END AS _rank
           FROM products
          WHERE ${tokWhereLegacyFor(folded)}${countryWhere}
          ORDER BY _rank ASC, ${countryOrder}LENGTH(COALESCE(product_name, '')) ASC, code ASC
          LIMIT $${pageIdx} OFFSET $${offIdx}`;
    // #189 (@systems-monitor): return the real match total. The
    // envelope previously returned rows.length (page size), so the
    // client's `hasMore = page * pageSize < totalHits` was always
    // false and everything past the first page was unreachable
    // even though the server supports OFFSET. Same predicates as
    // the search itself, $1 only (the CASE parameter $2 is only
    // for prefix-ranking within the matched set, not filtering).
    // Cost: one extra full-scan predicate per search. Fine for
    // stock-snapshot scale; if latency shows up on very large
    // custom catalogs a per-query-string cache would amortize it.
    // #191 (@systems-monitor): plain COUNT(*) so the total stays
    // internally consistent with the rendered row count. The rare
    // duplicate-code row from the stock OFF snapshot (60 dupes in
    // 4.7M rows) is intentionally left visible instead of hidden
    // via server-side dedup — sometimes two products genuinely
    // share a barcode (data errors in OFF), and letting the user
    // pick between them beats silently dropping one. The client's
    // defensive each-key handles the renderer crash separately.
    const countSqlFor = (folded) => _isParquet
      ? `SELECT COUNT(*) AS n FROM products WHERE ${tokWhereParquetFor(folded)}${countryWhere}`
      : `SELECT COUNT(*) AS n FROM products WHERE ${tokWhereLegacyFor(folded)}${countryWhere}`;
    const _read = async (folded) => {
      const pats = folded ? toksFolded : toks;
      const start = folded ? startPatternFolded : startPattern;
      if (_searchesWaiting >= MAX_WAITING_SEARCHES) throw new Error(`${_searchesWaiting} searches already waiting; turned away`);
      _searchesWaiting++;
      try {
        return await Promise.all([
          _query(conn, sqlFor(folded),      [...pats, start, pageSize, offset]),
          _query(conn, countSqlFor(folded), [...pats]),
        ]);
      } finally {
        _searchesWaiting--;
      }
    };
    let [reader, countReader] = await _read(false);
    let rows = reader.getRowObjects();
    // Number() unwraps the BigInt the @duckdb/node-api bindings return
    // for COUNT — otherwise the response JSON would include a raw
    // BigInt which JSON.stringify refuses and the whole response 500s.
    let total = Number(countReader.getRowObjects()[0]?.n ?? rows.length);
    // Nothing matched at all, which is what an unaccented query looks like
    // against an accented catalog, so pay for the folded scan and retry.
    if (total === 0) {
      [reader, countReader] = await _read(true);
      rows = reader.getRowObjects();
      total = Number(countReader.getRowObjects()[0]?.n ?? rows.length);
    }
    return {
      // The search's own relevance, as the public search sends it (_score):
      // a name that starts with the query beats one that only contains it,
      // and the app's quality and own-barcode order applies within each.
      hits: rows.map(r => ({ ..._toOffProduct(r), _score: Number(r._rank) === 0 ? 2 : 1 })),
      count: total,
      page,
      page_size: pageSize,
      // Asked for a country the mirror can't keep to (no countries_tags).
      ...(country && !_countriesKind ? { country_ignored: true } : {}),
    };
  } catch (e) {
    logger.warn(`[off-local] search failed for "${q}": ${e.message}`);
    return null;
  }
}

// ── Download / refresh ─────────────────────────────────────────────────────

/** Kick a refresh in the background. Returns the in-flight promise so callers
 *  can await it if they want; the route handler doesn't (returns immediately
 *  so the Settings UI can poll /status for progress). */
export function refreshNow({ source = 'manual' } = {}) {
  if (!process.env.OFF_LOCAL_DB) {
    return Promise.reject(new Error('OFF_LOCAL_DB is not set; nothing to refresh.'));
  }
  if (_refreshPromise) {
    logger.info(`[off-local] refresh requested (${source}) but one is already in progress; joining.`);
    return _refreshPromise;
  }
  _refreshPromise = _runRefresh(source).finally(() => { _refreshPromise = null; });
  return _refreshPromise;
}

async function _runRefresh(source) {
  const dbPath = process.env.OFF_LOCAL_DB;
  const url    = getDownloadUrl();
  const newPath = `${dbPath}.new`;

  _refreshState = 'downloading';
  _refreshProgress = 0;
  _refreshBytesDone = 0;
  _refreshBytesTotal = 0;
  _refreshStartedAt = Date.now();
  _refreshLastError = '';
  logger.info(`[off-local] refresh started (${source}) — downloading ${redactUrl(url)} → ${newPath}`);

  try {
    // Ensure the parent directory exists so a first-time pull on a fresh
    // volume mount works without manual mkdir.
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    // Clean up any stale .new (and a regional copy) from a run that died.
    try { fs.unlinkSync(newPath); } catch {}
    try { fs.unlinkSync(`${newPath}.regional`); } catch {}

    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const lenHeader = res.headers.get('content-length');
    _refreshBytesTotal = lenHeader ? parseInt(lenHeader, 10) : 0;

    // Stream to disk with progress accounting. We tap the body stream so we
    // never have to buffer the full ~4GB in memory.
    const writeStream = fs.createWriteStream(newPath);
    const progressTap = new (await import('stream')).Transform({
      transform(chunk, _enc, cb) {
        _refreshBytesDone += chunk.length;
        if (_refreshBytesTotal > 0) {
          _refreshProgress = Math.min(1, _refreshBytesDone / _refreshBytesTotal);
        }
        cb(null, chunk);
      },
    });
    // Node 18+ fetch returns a web ReadableStream; Readable.fromWeb adapts it
    // for stream/promises.pipeline.
    const { Readable } = await import('stream');
    const nodeReadable = Readable.fromWeb(res.body);
    await pipeline(nodeReadable, progressTap, writeStream);

    // Validate the new file opens before swapping. If OFF / Hugging Face
    // served a partial or corrupt response, abort the swap so we keep
    // serving the old mirror. Same magic-byte detection as _init() — we
    // don't trust the path's extension so a user who keeps the old
    // /data/off.duckdb path but downloads Parquet content still gets
    // validated correctly.
    const { DuckDBInstance } = await import('@duckdb/node-api');
    const isParquet = _sniffParquet(newPath);
    let testInstance = null;
    let testConn = null;
    try {
      if (isParquet) {
        testInstance = await DuckDBInstance.create(':memory:');
        testConn = await testInstance.connect();
        const safePath = newPath.replace(/'/g, "''");
        await testConn.run(`CREATE VIEW products AS SELECT * FROM read_parquet('${safePath}');`);
      } else {
        testInstance = await DuckDBInstance.create(newPath, { access_mode: 'READ_ONLY' });
        testConn = await testInstance.connect();
      }
      const probe = await testConn.runAndReadAll('SELECT COUNT(*) AS n FROM products LIMIT 1');
      const rows = probe.getRowObjects();
      if (!rows.length) throw new Error('products table empty');
    } finally {
      try { testConn?.closeSync?.(); } catch {}
      try { testConn?.disconnectSync?.(); } catch {}
      try { testInstance?.closeSync?.(); } catch {}
    }

    // #363: a regional mirror keeps only the products sold in the countries
    // OFF_LOCAL_COUNTRIES names: for one country, about a tenth of the file,
    // and searches and scans about ten times faster. The whole download is
    // filtered into a second file next to it, then takes its place.
    const regional = getRegionalCountries();
    let kept = null;
    if (regional.length) {
      if (!isParquet) {
        logger.warn('[off-local] OFF_LOCAL_COUNTRIES is set but the download is not a parquet file; keeping every country');
      } else {
        _refreshState = 'filtering';
        await _keepCountries(newPath, regional);
        kept = regional;
      }
    }

    // Close the running connection so we can move the file in place on
    // platforms (looking at you, Windows) that refuse renames over an
    // open file. On Linux a rename over an open file is fine, but reopening
    // is the cheaper way to pick up the new schema either way.
    await _closeConnection();

    // Atomic swap. rename() is atomic on the same filesystem on both Linux
    // and Windows (per POSIX + Win32 MoveFileEx with REPLACE_EXISTING).
    fs.renameSync(newPath, dbPath);
    // What the file now holds, for the Settings banner (not the setting,
    // which only takes effect at a refresh).
    try {
      if (kept) fs.writeFileSync(`${dbPath}.countries.json`, JSON.stringify({ countries: kept }));
      else fs.unlinkSync(`${dbPath}.countries.json`);
    } catch { /* none to remove */ }

    // Reopen so subsequent lookups hit the fresh data.
    await _init();

    _refreshLastOkAt = Date.now();
    _refreshState = 'idle';
    _refreshProgress = 1;
    logger.info(`[off-local] refresh complete (${source}) — ${(fs.statSync(dbPath).size / 1e9).toFixed(2)} GB, took ${((Date.now() - _refreshStartedAt) / 1000).toFixed(0)}s`);
    return { ok: true, bytes: _refreshBytesDone };
  } catch (e) {
    _refreshState = 'failed';
    _refreshLastFailedAt = Date.now();
    let msg = e.message || String(e);
    // Translate the most common self-host gotcha — a read-only bind mount —
    // into a clear pointer at the docker-compose fix. Otherwise users see a
    // bare EACCES/EROFS in the Settings banner and have to guess.
    if (/EACCES|EROFS|read-?only/i.test(msg)) {
      msg = `${msg} (the OFF mirror bind mount appears to be read-only; change ':ro' to writable in docker-compose.yml so refresh can write the new file)`;
    }
    _refreshLastError = msg;
    logger.warn(`[off-local] refresh failed (${source}): ${msg}`);
    // Clean up partial download so we don't leave junk on disk.
    try { fs.unlinkSync(newPath); } catch {}
    throw e;
  }
}

/** The countries the mirror at `dbPath` was cut down to (its sidecar,
 *  written with it), or null for a whole-world mirror. */
function _heldCountries(dbPath) {
  if (!dbPath) return null;
  try {
    const held = JSON.parse(fs.readFileSync(`${dbPath}.countries.json`, 'utf8'));
    return Array.isArray(held?.countries) && held.countries.length ? held.countries : null;
  } catch { return null; }
}

/** Rewrites the parquet at `filePath` to hold only the products tagged as
 *  sold in one of `countries` (countries_tags). Refuses, leaving the file
 *  as it was, when the file has no countries_tags list or nothing matches:
 *  a mirror emptied by a misspelled country would answer every search with
 *  nothing. */
async function _keepCountries(filePath, countries) {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const outPath = `${filePath}.regional`;
  try { fs.unlinkSync(outPath); } catch {}
  const instance = await DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  const q = v => `'${String(v).replace(/'/g, "''")}'`;
  const list = `[${countries.map(q).join(', ')}]`;
  const named = countries.join(', ');
  const spill = path.join(path.dirname(filePath), '.off-filter-tmp');
  try {
    // Order doesn't matter here, and not keeping it lets DuckDB stream the
    // file with much less memory. Capped so it can't crowd out the running
    // mirror (or a small host): a few threads, a memory ceiling, and spill
    // files next to the mirror rather than in the app's folder.
    await conn.run('SET preserve_insertion_order = false');
    await conn.run('SET threads = 2');
    await conn.run(`SET memory_limit = ${q(process.env.OFF_LOCAL_FILTER_MEMORY || '2GB')}`);
    await conn.run(`SET temp_directory = ${q(spill)}`);
    const src = `read_parquet(${q(filePath)})`;
    const col = (await conn.runAndReadAll(
      `SELECT column_type FROM (DESCRIBE SELECT * FROM ${src}) WHERE column_name = 'countries_tags'`
    )).getRowObjects()[0]?.column_type;
    if (!col || !/\[\]$|^LIST/i.test(String(col))) {
      throw new Error('OFF_LOCAL_COUNTRIES is set, but the downloaded file has no countries_tags list to filter by');
    }
    await conn.run(`COPY (SELECT * FROM ${src} WHERE list_has_any(countries_tags, ${list})) TO ${q(outPath)} (FORMAT PARQUET, COMPRESSION ZSTD)`);
    const kept = Number((await conn.runAndReadAll(`SELECT COUNT(*) AS n FROM read_parquet(${q(outPath)})`)).getRowObjects()[0]?.n ?? 0);
    if (!kept) {
      throw new Error(`OFF_LOCAL_COUNTRIES kept no products: check the country names (${named})`);
    }
    logger.info(`[off-local] regional mirror: kept ${kept} products sold in ${named}`);
  } catch (e) {
    try { fs.unlinkSync(outPath); } catch {}
    throw e;
  } finally {
    try { conn.closeSync?.(); } catch {}
    try { conn.disconnectSync?.(); } catch {}
    try { instance.closeSync?.(); } catch {}
    try { fs.rmSync(spill, { recursive: true, force: true }); } catch {}
  }
  fs.renameSync(outPath, filePath);
}

/** Called once at server startup. Kicks an initial download in the background
 *  if the feature is enabled and the file is missing. Never blocks startup. */
export function primeFromStartup() {
  if (!process.env.OFF_LOCAL_DB) {
    if (airGapEnv()) logger.warn('[off-local] OFF_LOCAL_ONLY is on without OFF_LOCAL_DB: nothing is asked of Open Food Facts or USDA, so food lookups fail until a mirror is set up');
    return;
  }
  const p = process.env.OFF_LOCAL_DB;
  if (!fs.existsSync(p)) {
    logger.info(`[off-local] initial download — ${p} not present, fetching ${redactUrl(getDownloadUrl())}`);
    refreshNow({ source: 'initial' }).catch(e => {
      logger.warn(`[off-local] initial download failed: ${e.message}`);
    });
  }
}

/** Read the first 4 bytes of a file and check the Parquet magic header
 *  ("PAR1"). Returns true for Parquet, false for anything else
 *  (including unreadable files — caller handles open errors separately).
 *  Used to dispatch to read_parquet() view vs native DuckDB open, so
 *  filename / extension doesn't have to match content. */
function _sniffParquet(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(4);
      const n = fs.readSync(fd, buf, 0, 4, 0);
      if (n < 4) return false;
      return buf.toString('ascii') === 'PAR1';
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  } catch {
    return false;
  }
}

// ── Row → API shape ────────────────────────────────────────────────────────
// Two schemas supported, dispatched on row.product_name's runtime shape:
//
//   HF Parquet (rc.39+ default):
//     product_name:  LIST<{lang: string, text: string}>     (localized)
//     generic_name:  LIST<{lang, text}>                     (fallback)
//     brands:        string
//     brands_tags:   LIST<string>
//     categories:    string
//     categories_tags: LIST<string>
//     serving_size, serving_quantity, quantity: string
//     nutriments:    LIST<{name, value, 100g, serving, unit, prepared_*}>
//     images:        LIST<{key, imgid, rev, sizes:{100,200,400,full},...}>
//     lang:          string  (product's primary language)
//
//   Legacy native DuckDB (pre-rc.39 .duckdb files OFF used to publish):
//     product_name:  string
//     brands:        string
//     image_url, image_small_url, image_front_url: string
//     nutriments:    STRUCT keyed by `${nutrient}_100g` etc., OR fields
//                    flattened as top-level columns
//
// The branching is on Array.isArray(row.product_name) — Parquet returns an
// array, legacy returns a string. Both paths produce the same OFF-API
// response shape so callers (proxy.js, the client) don't need to know
// which file format was used.

function _toOffProduct(row) {
  // Normalize LIST<STRUCT> columns up front: DuckDB Node API can return
  // LIST values as either a real Array (typical) or a list-like object
  // (iterable but not Array.isArray) depending on version. The previous
  // Array.isArray check missed the latter case and dropped through to the
  // legacy branch, which then leaked the raw list object out as
  // product_name and broke the client's .trim() call (issue #22 followup
  // from @duplaja). Coerce to a real Array here so both branches see the
  // shape they expect.
  //
  // #185 (@systems-monitor): under @duckdb/node-api ^1.4 the LIST value
  // is a DuckDBListValue wrapper whose real array is under `.items`, and
  // struct elements wrap their fields under `.entries`. Neither is
  // iterable per Symbol.iterator, so the pre-fix _asArray returned null
  // and _toOffProduct fell through to _maybeParseListString. That
  // stringifies the wrapper into DuckDB's SQL-repr, which doubles single
  // quotes (Dunkin'' inside the payload). Neither JSON.parse nor
  // _pythonReprToJson accept that escape, both fail, product_name comes
  // back "" and the client silently drops the row. Recursively unwrap
  // .items and .entries so the modern parquet branch works with the 1.4
  // bindings the same way it works with older ones. Downstream
  // _readField already handles both `.get()` and plain `[key]` access,
  // so returning plain objects here is safe.
  const _unwrapDuck = e => {
    if (e == null || typeof e !== 'object') return e;
    if (Array.isArray(e)) return e.map(_unwrapDuck);
    if (Array.isArray(e.items)) return e.items.map(_unwrapDuck);
    if (e.entries != null && typeof e.entries === 'object' && !Array.isArray(e.entries)) {
      const o = {};
      for (const k of Object.keys(e.entries)) o[k] = _unwrapDuck(e.entries[k]);
      return o;
    }
    return e;
  };
  const _asArray = v => {
    const u = _unwrapDuck(v);
    return Array.isArray(u)
      ? u
      : (u != null && typeof u !== 'string' && typeof u[Symbol.iterator] === 'function')
        ? Array.from(u)
        : null;
  };
  // Every string column gets routed through _coerceString — see issue #53
  // for why a raw VARCHAR value reaching the client unconverted can crash
  // the whole search (.split / .trim on a Uint8Array throws and the
  // client's .map(_mapOFFProduct) wraps the lot in [].
  const coerceList = v => Array.isArray(v) ? v.map(_coerceString).filter(Boolean) : [];
  // Tag lists: under @duckdb/node-api ^1.4 a LIST arrives wrapped (#185),
  // so unwrap before reading. Undefined when the file has no such column.
  const tagsOf = k => {
    const v = row[k];
    if (v === undefined) return undefined;
    const list = _asArray(v) || _maybeParseListString(v);
    if (list) return coerceList(list);
    // A text column ("en:france,en:united-states"), as older exports have.
    const str = _coerceString(v);
    return str ? str.split(',').map(t => t.trim()).filter(Boolean) : [];
  };
  // What the label says, for CookTrace's pantry (allergens, traces,
  // NOVA, Nutri-Score, origin flag) and anyone else reading the full
  // product: the same fields the live API returns.
  const labelFields = () => {
    const ing = row.ingredients_text;
    const ingList = ing === undefined ? null : (_asArray(ing) || _maybeParseListString(ing));
    const nova = row.nova_group == null ? NaN : Number(row.nova_group);
    const grade = row.nutriscore_grade == null ? '' : _coerceString(row.nutriscore_grade);
    return {
      allergens_tags: tagsOf('allergens_tags'),
      traces_tags: tagsOf('traces_tags'),
      ingredients_tags: tagsOf('ingredients_tags'),
      // Only entries with text: an all-empty list would otherwise spend the
      // one-time warning _extractLocalized keeps for product names.
      ingredients_text: ing === undefined ? undefined
        : ingList ? _extractLocalized(ingList.filter(x => _coerceString(_readField(x, 'text')))) : _coerceString(ing),
      origins_tags: tagsOf('origins_tags'),
      manufacturing_places_tags: tagsOf('manufacturing_places_tags'),
      countries_tags: tagsOf('countries_tags'),
      nova_group: Number.isFinite(nova) ? nova : undefined,
      nutriscore_grade: grade || undefined,
    };
  };
  // pnList resolves the LIST<STRUCT> from any of three shapes:
  //   1. Real Array — native parquet LIST → DuckDB Array
  //   2. Iterable list-like — older DuckDB Node API versions
  //   3. String containing a Python-repr serialized list — some parquet
  //      exports persist the list as a string instead of native LIST
  //      (issue #53 round 2: product_name came through as
  //      "[{'lang': 'main', 'text': 'Soymilk'}, ...]" verbatim because
  //      shape 3 wasn't being parsed). Same fallback applied to
  //      nutriments + images so 0-kcal rows + missing photos disappear.
  const pnList = _asArray(row.product_name) || _maybeParseListString(row.product_name);
  const nutrList = _asArray(row.nutriments)  || _maybeParseListString(row.nutriments);
  const imgList  = _asArray(row.images)      || _maybeParseListString(row.images);
  const _collectLocalizedFields = (list, prefix) => {
    const out = {};
    if (!Array.isArray(list)) return out;
    for (const x of list) {
      const lc = _coerceString(_readField(x, 'lang')
        ?? _readField(x, 'language')
        ?? _readField(x, 'language_code')).toLowerCase();
      if (!/^[a-z]{2}$/.test(lc)) continue;
      const text = _coerceString(_readField(x, 'text')
        ?? _readField(x, 'value')
        ?? _readField(x, 'name')).trim();
      const key = `${prefix}_${lc}`;
      if (text && out[key] === undefined) out[key] = text;
    }
    return out;
  };
  const langCode = _coerceString(row.lang) || undefined;
  const nutritionDataPer = _coerceString(row.nutrition_data_per) || undefined;
  if (pnList || nutrList || imgList) {
    // Parquet shape: product_name is LIST<{lang, text}>, possibly via
    // string-parse fallback. At least one of the three columns resolved
    // to a list — treat this as the modern parquet branch even if some
    // came through as null (the helpers below tolerate empty input).
    const pn       = pnList || [];
    const generic  = _asArray(row.generic_name) || _maybeParseListString(row.generic_name) || [];
    const name     = _extractLocalized(pn) || _extractLocalized(generic);
    return {
      code: _coerceString(row.code),
      product_name: _coerceString(name),
      ..._collectLocalizedFields(pn, 'product_name'),
      ..._collectLocalizedFields(generic, 'generic_name'),
      ...(langCode ? { lang: langCode } : {}),
      ...(nutritionDataPer ? { nutrition_data_per: nutritionDataPer } : {}),
      brands: _coerceString(row.brands),
      brands_tags: tagsOf('brands_tags') || [],
      categories: _coerceString(row.categories),
      categories_tags: tagsOf('categories_tags') || [],
      ..._buildImageUrls(imgList || [], row.code, _coerceString(row.lang) || 'en'),
      serving_size: _coerceString(row.serving_size),
      serving_quantity: row.serving_quantity != null ? _coerceString(row.serving_quantity) : '',
      quantity: _coerceString(row.quantity),
      nutriments: _unfoldNutrimentsList(nutrList || []),
      // #187 — pass OFF's completeness score through so the client's
      // quality-tier filter and result ranking can use it. Without
      // this, every mirror row was bucketed as "Unknown" and any
      // tier selection other than all-boxes-or-Unknown-only hid all
      // results. Client (_bucketOff / _mapOFFProduct) tolerates
      // presence and absence; undefined here matches "column not in
      // this parquet".
      completeness: typeof row.completeness === 'number' ? row.completeness : undefined,
      ...labelFields(),
    };
  }
  // Legacy native DuckDB shape (product_name is a plain string column)
  const nutriments = _flattenNutrimentsStruct(row.nutriments) || _pickNutrimentColumns(row);
  return {
    code: _coerceString(row.code),
    product_name: _coerceString(row.product_name),
    ...(langCode ? { lang: langCode } : {}),
    ...(nutritionDataPer ? { nutrition_data_per: nutritionDataPer } : {}),
    brands: _coerceString(row.brands),
    brands_tags: tagsOf('brands_tags') || [],
    categories: _coerceString(row.categories),
    categories_tags: tagsOf('categories_tags') || [],
    image_url: _coerceString(row.image_url),
    image_small_url: _coerceString(row.image_small_url) || _coerceString(row.image_url),
    image_front_url: _coerceString(row.image_front_url) || _coerceString(row.image_url),
    serving_size: _coerceString(row.serving_size),
    serving_quantity: row.serving_quantity != null ? _coerceString(row.serving_quantity) : '',
    quantity: _coerceString(row.quantity),
    nutriments,
    // Same #187 passthrough on the legacy .duckdb shape too — undefined
    // when the pre-rc.39 snapshot didn't carry the column.
    completeness: typeof row.completeness === 'number' ? row.completeness : undefined,
    ...labelFields(),
  };
}

/** Convert a Python-repr string into valid JSON. Walks character by
 *  character so apostrophes inside string values ("Reese's") are
 *  handled correctly instead of being treated as delimiters. None /
 *  True / False replacements apply only OUTSIDE string literals so a
 *  product description containing "True Story" doesn't get mangled.
 *
 *  Handles the full Python-repr surface that's plausibly emittable by
 *  any parquet exporter — triple-quoted strings, raw / byte / unicode
 *  string prefixes (r'', b'', u'', rb''), Python-only escape sequences
 *  (\a \v \0 \xHH \NNN octal), control characters, trailing commas in
 *  lists / dicts, and embedded quotes of the opposite kind. Designed
 *  to be defensive — if a shape appears that we don't recognize, the
 *  outer caller logs the failure once via the diagnostic in
 *  _extractLocalized so we can extend rather than guess.
 */
function _pythonReprToJson(s) {
  let out = '';
  let outsideStart = 0;       // chars [outsideStart..i) are outside any string
  let i = 0;
  const n = s.length;

  const flushOutside = (end) => {
    let chunk = s.slice(outsideStart, end);
    // Python literals → JSON. \b word boundaries keep us from mangling
    // identifiers containing these substrings (e.g. "Noneuk_disease").
    // Python literals (Title-case) AND SQL-export literals (UPPER-case)
    // both map to JSON's lowercase null/true/false. Some parquet
    // exporters (issue #53 round 4 from @duplaja: nutriments column
    // had NULL not None) write SQL-style literals when the source data
    // had SQL nulls. We accept either spelling. Already-lowercase
    // null/true/false pass through unchanged because they're already
    // valid JSON. Replacement runs only on OUTSIDE-string chunks so a
    // literal product description containing "NULL" inside quotes is
    // preserved as-is.
    chunk = chunk
      .replace(/\bNone\b/g,  'null')
      .replace(/\bNULL\b/g,  'null')
      .replace(/\bTrue\b/g,  'true')
      .replace(/\bTRUE\b/g,  'true')
      .replace(/\bFalse\b/g, 'false')
      .replace(/\bFALSE\b/g, 'false');
    // Python allows trailing commas in lists / dicts; JSON doesn't.
    // Match comma + optional whitespace + closing bracket.
    chunk = chunk.replace(/,(\s*[\]}])/g, '$1');
    out += chunk;
  };

  while (i < n) {
    const c = s[i];

    // String literal prefix detection: r' b' u' rb' br' (case-insensitive)
    // followed by the actual quote char. Track whether 'r' was part of
    // the prefix — raw strings disable escape processing inside the
    // body so r'no\nescapes' must keep the backslash + n literally.
    let prefLen = 0;
    let isRaw = false;
    if (/[rRbBuU]/.test(c) && i + 1 < n) {
      const c1 = s[i + 1];
      if (c1 === "'" || c1 === '"') {
        prefLen = 1;
        isRaw = (c === 'r' || c === 'R');
      } else if (i + 2 < n && /[rRbBuU]/.test(c1)
                 && (s[i + 2] === "'" || s[i + 2] === '"')) {
        prefLen = 2;
        isRaw = (c === 'r' || c === 'R' || c1 === 'r' || c1 === 'R');
      }
    }
    const stringChar = prefLen > 0 ? s[i + prefLen] : c;
    const isStringStart = stringChar === "'" || stringChar === '"';

    if (isStringStart) {
      // Entering a string literal (with or without prefix). Emit
      // accumulated outside chunk with Python-literal replacements,
      // then skip the prefix bytes (they're not part of the value).
      flushOutside(i);
      if (prefLen > 0) {
        outsideStart = i + prefLen;
        i += prefLen;
      }
      const quote = stringChar;
      // Triple-quoted? Three consecutive same-quote chars.
      const isTriple = (i + 2 < n && s[i + 1] === quote && s[i + 2] === quote);
      const delimLen = isTriple ? 3 : 1;
      out += '"';
      i += delimLen;
      while (i < n) {
        const ch = s[i];

        // Closing delimiter detection (checked first so raw + non-raw
        // both terminate correctly).
        if (isTriple && ch === quote
            && i + 2 < n && s[i + 1] === quote && s[i + 2] === quote) {
          out += '"';
          i += 3; break;
        }
        if (!isTriple && ch === quote) {
          out += '"';
          i++; break;
        }

        if (isRaw) {
          // Raw string: backslashes are literal characters, no escape
          // processing. Still need to JSON-escape special chars so the
          // produced output is valid JSON.
          if (ch === '\\') { out += '\\\\'; i++; continue; }
          if (ch === '"' && quote === "'") { out += '\\"'; i++; continue; }
          if (ch === '\n') { out += '\\n'; i++; continue; }
          if (ch === '\r') { out += '\\r'; i++; continue; }
          if (ch === '\t') { out += '\\t'; i++; continue; }
          const code = ch.charCodeAt(0);
          if (code < 0x20) { out += '\\u' + code.toString(16).padStart(4, '0'); i++; continue; }
          out += ch;
          i++;
          continue;
        }

        // Non-raw string: process escape sequences.
        if (ch === '\\' && i + 1 < n) {
          const nxt = s[i + 1];
          if (nxt === quote) {
            // Escaped delimiter. In JSON closing delimiter is always ",
            // so if quote is ' we emit a literal apostrophe; if quote
            // is " we keep the escape.
            out += quote === '"' ? '\\"' : "'";
            i += 2; continue;
          }
          // Python-only escapes → JSON equivalents.
          if (nxt === 'a') { out += '\\u0007'; i += 2; continue; }  // bell
          if (nxt === 'v') { out += '\\u000b'; i += 2; continue; }  // vtab
          if (nxt === '0') { out += '\\u0000'; i += 2; continue; }  // null
          if (nxt === 'x' && i + 3 < n) {
            // \xHH (hex) → \u00HH (JSON). Two hex digits.
            out += '\\u00' + s.slice(i + 2, i + 4);
            i += 4; continue;
          }
          if (/[0-7]/.test(nxt)) {
            // \NNN octal escape, up to 3 digits. Convert to \u00XX.
            let octDigits = nxt;
            let j = i + 2;
            while (j < i + 4 && j < n && /[0-7]/.test(s[j])) {
              octDigits += s[j]; j++;
            }
            const code = parseInt(octDigits, 8);
            if (code <= 0xff) {
              out += '\\u00' + code.toString(16).padStart(2, '0');
              i = j; continue;
            }
          }
          // Standard JSON escapes (\\ \/ \b \f \n \r \t \uXXXX) pass
          // through unchanged. Anything else (unknown \X) also passes
          // through — JSON.parse rejects it and the outer fallback
          // diagnostic catches the case.
          out += ch + nxt;
          i += 2; continue;
        }
        if (ch === '"' && quote === "'") {
          // Unescaped " inside single-quoted string — escape for JSON.
          out += '\\"'; i++; continue;
        }
        // Newlines / control chars need JSON escaping.
        if (ch === '\n') { out += '\\n'; i++; continue; }
        if (ch === '\r') { out += '\\r'; i++; continue; }
        if (ch === '\t') { out += '\\t'; i++; continue; }
        const code = ch.charCodeAt(0);
        if (code < 0x20) {
          out += '\\u' + code.toString(16).padStart(4, '0');
          i++; continue;
        }
        out += ch;
        i++;
      }
      outsideStart = i;
    } else {
      i++;
    }
  }
  flushOutside(n);
  return out;
}

/** When a column that SHOULD be LIST<STRUCT> arrives as a plain string
 *  (some parquet exports + some DuckDB versions emit the list as a
 *  Python-repr string instead of the native list shape — issue #53
 *  followup from @duplaja: rc.42 fixed the Uint8Array case but the
 *  parquet itself was storing the list as a string with single-quoted
 *  Python syntax, so product_name + nutriments + images all came
 *  through as the WHOLE serialized list), try to parse it back into a
 *  real array so the existing list-aware extractors can consume it.
 *  Returns null if the input can't be coerced to a list literal.
 *
 *  IMPORTANT: coerces via _coerceString FIRST so Uint8Array + Buffer
 *  inputs (DuckDB Node API hands VARCHAR cells back as raw UTF-8 bytes
 *  in some versions — rc.43 round 1 missed this and went to the legacy
 *  branch, which passed the raw serialized list through as the product
 *  name — the actual reason "rc.43 didn't fix anything" for duplaja).
 *  Also strips a UTF-8 BOM if present (some exporters prepend one). */
function _maybeParseListString(s) {
  if (s == null) return null;
  // Decode whatever DuckDB gave us into a real JS string before we
  // make any decisions. Uint8Array, Buffer, BigInt, plain string all
  // collapse to the same shape here.
  const decoded = _coerceString(s);
  if (!decoded) return null;
  // Strip UTF-8 BOM + whitespace.
  const t = decoded.replace(/^﻿/, '').trim();
  if (!t.startsWith('[')) return null;
  // Strict JSON first — covers canonical JSON sources cheaply.
  try { return JSON.parse(t); } catch {}
  // Python repr fallback — convert via the apostrophe-aware tokenizer
  // above so values like "Reese's" don't break the parse.
  try { return JSON.parse(_pythonReprToJson(t)); } catch {}
  // Both parse attempts failed on a non-empty list-like string. Log
  // ONCE per process so a future schema we haven't seen surfaces in
  // the docker logs instead of silently dropping back to the legacy
  // branch (which would once again pass the raw blob through as the
  // product name and make this look unfixed).
  if (!_loggedListParseFallthrough) {
    _loggedListParseFallthrough = true;
    logger.warn(`[off-local] _maybeParseListString fell through; sample (first 240 chars): ${t.slice(0, 240)}`);
  }
  return null;
}
let _loggedListParseFallthrough = false;

/** Coerce a DuckDB value (string | bigint | Uint8Array | Buffer | wrapper)
 *  to a plain JS string. Returns '' for null / undefined / unrecognized.
 *  @duckdb/node-api v1.x has been observed to return VARCHAR fields as raw
 *  UTF-8 Uint8Arrays in some contexts (issue #53 from @duplaja: local OFF
 *  mirror returned 20 hits but every product_name came out as Uint8Array,
 *  which `typeof name === 'string'` collapsed to '' upstream, dropping
 *  every result client-side via `.filter(Boolean)`). */
function _coerceString(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'bigint') return String(v);
  if (v instanceof Uint8Array) {
    try { return new TextDecoder('utf-8').decode(v); } catch { return ''; }
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer && Buffer.isBuffer(v)) {
    return v.toString('utf-8');
  }
  // Last-ditch: object/wrapper with a meaningful toString.
  const s = String(v);
  return s === '[object Object]' ? '' : s;
}

/** Property access that tolerates both plain-object STRUCTs and Map-like
 *  STRUCTs (duckdb-node returns one or the other depending on version). */
function _readField(x, key) {
  if (x == null) return undefined;
  if (typeof x.get === 'function') {
    const v = x.get(key);
    if (v !== undefined) return v;
  }
  return x[key];
}

// One-shot diagnostic flag — log the first puzzling row only, then stop
// spamming logs. Reset on process restart.
let _loggedExtractFallthrough = false;

/** Pull the best-fit text from an OFF localized field
 *  (`product_name`, `generic_name`, `ingredients_text`, etc.).
 *  Preference order: requested lang → 'main' (OFF's canonical entry) →
 *  first entry with non-empty text. Returns '' if nothing usable.
 *  preferLang defaults to 'en'; could later read from the user's offSearchLanguage setting. */
function _extractLocalized(list, preferLang = 'en') {
  if (!Array.isArray(list) || list.length === 0) return '';
  const wantLang = String(preferLang || '').toLowerCase();
  const getLang = x => _coerceString(_readField(x, 'lang')
                      ?? _readField(x, 'language')
                      ?? _readField(x, 'language_code')).toLowerCase();
  const getText = x => _coerceString(_readField(x, 'text')
                      ?? _readField(x, 'value')
                      ?? _readField(x, 'name'));
  // Pass 1: requested lang. Pass 2: 'main'. Pass 3: any non-empty text.
  for (const x of list) { if (getLang(x) === wantLang) { const t = getText(x); if (t) return t; } }
  for (const x of list) { if (getLang(x) === 'main')   { const t = getText(x); if (t) return t; } }
  for (const x of list) { const t = getText(x);          if (t) return t; }

  // Fell through despite a non-empty list — surface the actual element
  // shape ONCE so we can see what's happening if a future schema/runtime
  // change breaks the extractor again.
  if (!_loggedExtractFallthrough) {
    _loggedExtractFallthrough = true;
    const sample = list[0];
    let keys = '?', preview = '?';
    try {
      if (sample && typeof sample === 'object') {
        keys = (typeof sample.keys === 'function' ? [...sample.keys()] : Object.keys(sample)).join(',');
      }
      preview = JSON.stringify(sample, (_, v) =>
        typeof v === 'bigint' ? String(v) : (v instanceof Uint8Array ? '<Uint8Array>' : v))?.slice(0, 200);
    } catch {}
    logger.warn(`[off-local] _extractLocalized fell through on non-empty list; sample type=${typeof sample}, keys=[${keys}], preview=${preview}`);
  }
  return '';
}

/** Unfold the HF Parquet nutriments list-of-objects into the flat
 *  `{name_100g, name_serving, name_value, name_unit}` shape the rest of
 *  NutriTrace expects (matches OFF's public API response shape).
 *  Skips elements with no name or no numeric value.
 *
 *  Uses _readField + _coerceString so the same DuckDB-Node STRUCT-shape
 *  quirks that broke product_name (issue #53) don't silently zero out
 *  every kcal value here too. */
function _unfoldNutrimentsList(list) {
  if (!Array.isArray(list)) return {};
  const out = {};
  const num = v => {
    if (v == null) return null;
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'number') return v;
    const n = parseFloat(_coerceString(v));
    return Number.isFinite(n) ? n : null;
  };
  for (const n of list) {
    const name = _coerceString(_readField(n, 'name'));
    if (!name) continue;
    const v100  = num(_readField(n, '100g'));
    const vSrv  = num(_readField(n, 'serving'));
    const vVal  = num(_readField(n, 'value'));
    const vUnit = _coerceString(_readField(n, 'unit'));
    const vMod  = _coerceString(_readField(n, 'modifier'));
    if (v100  != null) out[`${name}_100g`]    = v100;
    if (vSrv  != null) out[`${name}_serving`] = vSrv;
    if (vVal  != null) out[`${name}_value`]   = vVal;
    if (vUnit)         out[`${name}_unit`]    = vUnit;
    // Propagate OFF's per-nutrient modifier (`~`, `<`, `>`, etc.) so the
    // client-side parser can filter out estimated values (`~`) the same
    // way it does for live OFF API responses. Without this, local-mirror
    // imports would surface "~" estimates as confirmed values even though
    // OFF's web display hides them.
    if (vMod)          out[`${name}_modifier`] = vMod;
  }
  return out;
}

/** Legacy DuckDB nested-struct nutriments → flat object. */
function _flattenNutrimentsStruct(n) {
  if (!n || typeof n !== 'object' || Array.isArray(n)) return null;
  const out = {};
  for (const [k, v] of Object.entries(n)) {
    if (v != null) out[k] = typeof v === 'bigint' ? Number(v) : v;
  }
  return Object.keys(out).length ? out : null;
}

/** OFF stores images at a path derived from the barcode:
 *    barcodes >= 13 chars → split 3/3/3/rest (e.g. 5449000131805 → 544/900/013/1805)
 *    shorter barcodes     → used as-is
 *  Combined with the image element's {key, rev} this yields:
 *    https://images.openfoodfacts.org/images/products/<path>/<key>.<rev>.<size>.jpg
 *  where size is one of 100, 200, 400, full. */
function _offImagePath(code) {
  if (code == null) return '';
  const s = String(code);
  if (s.length < 13) return s;
  return `${s.slice(0,3)}/${s.slice(3,6)}/${s.slice(6,9)}/${s.slice(9)}`;
}

/** Pick the best front image from the HF Parquet `images` list and build
 *  the three URL variants the client expects (image_url, image_small_url,
 *  image_front_url). Preference: front_<lang> → front_main → front_<any
 *  lang> → bare 'front' → first numeric raw upload. */
function _buildImageUrls(images, code, lang = 'en') {
  const empty = { image_url: '', image_small_url: '', image_front_url: '' };
  if (!Array.isArray(images) || code == null) return empty;
  const path = _offImagePath(code);
  if (!path) return empty;
  // Read .key + .rev via _readField/_coerceString so the same STRUCT-shape
  // quirks that broke product_name (issue #53) don't quietly blank out
  // every image URL too.
  const keyOf = x => _coerceString(_readField(x, 'key'));
  const revOf = x => {
    const r = _readField(x, 'rev');
    if (r == null) return null;
    if (typeof r === 'bigint') return Number(r);
    if (typeof r === 'number') return r;
    const n = parseInt(_coerceString(r), 10);
    return Number.isFinite(n) ? n : null;
  };
  const front = images.find(x => keyOf(x) === `front_${lang}`)
             || images.find(x => keyOf(x) === 'front_main')
             || images.find(x => { const k = keyOf(x); return k && k.startsWith('front_'); })
             || images.find(x => keyOf(x) === 'front')
             || images.find(x => { const k = keyOf(x); return k && /^\d+$/.test(k); });
  if (!front) return empty;
  const key = keyOf(front);
  const rev = revOf(front);
  if (!key || rev == null) return empty;
  const base = `https://images.openfoodfacts.org/images/products/${path}/${key}.${rev}`;
  return {
    image_url:       `${base}.400.jpg`,    // medium — used in lists, food picker
    image_small_url: `${base}.100.jpg`,    // thumb
    image_front_url: `${base}.full.jpg`,   // hi-res
  };
}

function _pickNutrimentColumns(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v == null) continue;
    if (/_(100g|serving|value|unit)$/.test(k)) {
      out[k] = typeof v === 'bigint' ? Number(v) : v;
    }
  }
  return out;
}

export { _toOffProduct as toOffProduct, _sniffParquet as sniffParquet };

