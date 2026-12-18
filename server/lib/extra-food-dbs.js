/**
 * server/lib/extra-food-dbs.js — drop-in folder of extra OFF-schema Parquet
 * food databases (#193).
 *
 * Opt-in via the EXTRA_FOOD_DBS_DIR env var (path to a directory containing
 * one or more *.parquet files in the Open Food Facts Parquet format). Each
 * file becomes its own searchable food source named after its filename,
 * searched and barcode-matched alongside Open Food Facts.
 *
 * Lifecycle is driven directly by the folder on disk:
 *   - Drop a *.parquet file in -> it becomes a source on next scan/query.
 *   - Replace a file (new mtime/size) -> old DuckDB view closes, new one opens.
 *   - Delete a file -> connection closes, source disappears immediately.
 *   - Corrupt / invalid file -> isolated with its own error message without
 *     blocking other sources in the folder.
 */
import fs from 'fs';
import path from 'path';
import { logger } from '../logger.js';
import { stripAccents } from './search-text.js';
import { toOffProduct, sniffParquet } from './off-local.js';

export const MAX_PAGE_SIZE = 100;
export const MAX_PAGE = 100;
export const MAX_QUERY_WORDS = 8;
export const MAX_WAITING_SEARCHES = 64;

const _entries = new Map(); // id -> entry state
let _lastDir = null;

export function getExtraDbsDir() {
  const dir = String(process.env.EXTRA_FOOD_DBS_DIR || '').trim();
  return dir || null;
}

export function isExtraDbsConfigured() {
  return !!getExtraDbsDir();
}

function _closeEntry(entry) {
  try { entry.conn?.closeSync?.(); } catch {}
  try { entry.conn?.disconnectSync?.(); } catch {}
  try { entry.instance?.closeSync?.(); } catch {}
  entry.conn = null;
  entry.instance = null;
  entry.initPromise = null;
  entry.disabled = false;
  entry.openError = '';
  entry.failedMtimeMs = null;
  entry.productNameKind = null;
  entry.hasBrands = false;
  entry.hasCode = false;
  entry.hasPopularityKey = false;
}

export async function closeAllExtraDbs() {
  for (const entry of _entries.values()) _closeEntry(entry);
  _entries.clear();
  _lastDir = null;
}

function _displayName(stem) {
  return stem.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim() || stem;
}

function _slugId(stem) {
  return stem.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'db';
}

function _scanDir(dir) {
  const names = fs.readdirSync(dir);
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const files = [];
  for (const filename of names) {
    if (filename.startsWith('.')) continue;
    if (!/\.parquet$/i.test(filename)) continue;
    const filePath = path.join(dir, filename);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const stem = filename.replace(/\.parquet$/i, '');
    files.push({ filename, stem, filePath, mtimeMs: stat.mtimeMs, sizeBytes: stat.size });
  }

  const usedIds = new Set();
  const discovered = [];
  for (const item of files) {
    const base = _slugId(item.stem);
    let id = base;
    let n = 2;
    while (usedIds.has(id)) {
      id = `${base}-${n++}`;
    }
    usedIds.add(id);
    discovered.push({
      id,
      name: _displayName(item.stem),
      filePath: item.filePath,
      mtimeMs: item.mtimeMs,
      sizeBytes: item.sizeBytes,
    });
  }
  discovered.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return discovered;
}

/** Synchronize in-memory source map with EXTRA_FOOD_DBS_DIR on disk.
 *  Returns `{ configured, dir, dirMissing }`. */
export function syncSources() {
  const dir = getExtraDbsDir();
  if (_lastDir !== dir) {
    for (const entry of _entries.values()) _closeEntry(entry);
    _entries.clear();
    _lastDir = dir;
  }
  if (!dir) {
    return { configured: false, dir: null, dirMissing: false };
  }
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    for (const entry of _entries.values()) _closeEntry(entry);
    _entries.clear();
    return { configured: true, dir, dirMissing: true };
  }
  if (!stat.isDirectory()) {
    for (const entry of _entries.values()) _closeEntry(entry);
    _entries.clear();
    return { configured: true, dir, dirMissing: true };
  }

  const discovered = _scanDir(dir);
  const nextById = new Map(discovered.map(d => [d.id, d]));

  // Remove entries that vanished or switched paths cleanly before updating.
  for (const [id, entry] of _entries.entries()) {
    const next = nextById.get(id);
    if (!next || next.filePath !== entry.filePath) {
      _closeEntry(entry);
      _entries.delete(id);
    }
  }

  // Re-order _entries deterministically by discovered order while reusing
  // unchanged open connections.
  const ordered = new Map();
  for (const d of discovered) {
    const existing = _entries.get(d.id);
    if (existing) {
      const changed = existing.mtimeMs !== d.mtimeMs || existing.sizeBytes !== d.sizeBytes;
      if (changed) {
        _closeEntry(existing);
        existing.mtimeMs = d.mtimeMs;
        existing.sizeBytes = d.sizeBytes;
        existing.name = d.name;
        if (!sniffParquet(d.filePath)) {
          existing.disabled = true;
          existing.openError = 'Not a valid Parquet file';
          existing.failedMtimeMs = d.mtimeMs;
        }
      } else if (existing.disabled && existing.failedMtimeMs !== d.mtimeMs) {
        existing.disabled = false;
        existing.openError = '';
        existing.failedMtimeMs = null;
      }
      ordered.set(d.id, existing);
    } else {
      const entry = {
        id: d.id,
        name: d.name,
        filePath: d.filePath,
        mtimeMs: d.mtimeMs,
        sizeBytes: d.sizeBytes,
        conn: null,
        instance: null,
        initPromise: null,
        queue: Promise.resolve(),
        searchesWaiting: 0,
        disabled: false,
        openError: '',
        failedMtimeMs: null,
        productNameKind: null,
        hasBrands: false,
        hasCode: false,
        hasPopularityKey: false,
      };
      if (!sniffParquet(d.filePath)) {
        entry.disabled = true;
        entry.openError = 'Not a valid Parquet file';
        entry.failedMtimeMs = d.mtimeMs;
      }
      ordered.set(d.id, entry);
    }
  }
  _entries.clear();
  for (const [id, entry] of ordered.entries()) _entries.set(id, entry);

  return { configured: true, dir, dirMissing: false };
}

async function _ensureOpen(entry) {
  if (entry.conn) return entry.conn;
  if (entry.disabled) return null;
  if (entry.initPromise) return entry.initPromise;

  entry.initPromise = (async () => {
    let instance = null;
    let conn = null;
    try {
      if (!sniffParquet(entry.filePath)) {
        throw new Error('Not a valid Parquet file');
      }
      const { DuckDBInstance } = await import('@duckdb/node-api');
      instance = await DuckDBInstance.create(':memory:');
      conn = await instance.connect();
      const safePath = entry.filePath.replace(/'/g, "''");
      await conn.run(`CREATE OR REPLACE VIEW products AS SELECT * FROM read_parquet('${safePath}');`);

      const colReader = await conn.runAndReadAll(
        `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'products'`
      );
      const colMap = new Map();
      for (const r of colReader.getRowObjects()) {
        colMap.set(String(r.column_name || '').toLowerCase(), String(r.data_type || ''));
      }
      const pnType = colMap.get('product_name');
      if (!pnType) {
        throw new Error('Parquet file has no product_name column');
      }
      entry.productNameKind = /\[\]$|^LIST/i.test(pnType) ? 'list' : 'text';
      entry.hasBrands = colMap.has('brands');
      entry.hasCode = colMap.has('code');
      entry.hasPopularityKey = colMap.has('popularity_key');
      entry.instance = instance;
      entry.conn = conn;
      entry.openError = '';
      logger.info(`[extra-food-dbs] ready: "${entry.name}" (${entry.id}) at ${entry.filePath}`);
      return conn;
    } catch (e) {
      entry.disabled = true;
      entry.openError = String(e?.message || e).slice(0, 300);
      entry.failedMtimeMs = entry.mtimeMs;
      try { conn?.closeSync?.(); } catch {}
      try { conn?.disconnectSync?.(); } catch {}
      try { instance?.closeSync?.(); } catch {}
      entry.conn = null;
      entry.instance = null;
      entry.initPromise = null;
      logger.warn(`[extra-food-dbs] can't open "${entry.name}" (${entry.filePath}): ${entry.openError}`);
      return null;
    }
  })();

  return entry.initPromise;
}

function _query(entry, conn, sql, params) {
  const run = entry.queue.then(() => conn.runAndReadAll(sql, params));
  entry.queue = run.catch(() => {});
  return run;
}

export function getActiveSources() {
  const { configured, dirMissing } = syncSources();
  if (!configured || dirMissing) return [];
  const out = [];
  for (const entry of _entries.values()) {
    if (!entry.disabled) out.push({ id: entry.id, name: entry.name });
  }
  return out;
}

export async function listSources({ includePath = false } = {}) {
  const { configured, dir, dirMissing } = syncSources();
  if (!configured) {
    return { enabled: false, dir_missing: false, sources: [] };
  }
  if (dirMissing) {
    return {
      enabled: true,
      dir_missing: true,
      ...(includePath && dir ? { dir } : {}),
      sources: [],
    };
  }
  const sources = [];
  for (const entry of _entries.values()) {
    if (!entry.conn && !entry.disabled) {
      await _ensureOpen(entry);
    }
    sources.push({
      id: entry.id,
      name: entry.name,
      size_bytes: entry.sizeBytes,
      mtime_ms: entry.mtimeMs,
      status: entry.disabled ? 'error' : 'ready',
      ...(entry.disabled && entry.openError ? { error: entry.openError } : {}),
    });
  }
  return {
    enabled: true,
    dir_missing: false,
    ...(includePath && dir ? { dir } : {}),
    sources,
  };
}

function _cleanQuery(query) {
  return String(query || '')
    .trim()
    .replace(/[+\-]\w+:"[^"]*"/g, '')
    .replace(/[+\-]\w+:\S+/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/\s+&&\s+|\s+\|\|\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function searchSource(sourceId, query, { page = 1, pageSize = 20 } = {}) {
  syncSources();
  const entry = _entries.get(String(sourceId || '').trim());
  if (!entry) return undefined;

  const conn = await _ensureOpen(entry);
  if (!conn) return null;

  pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(pageSize)) || 20));
  page = Math.max(1, Math.floor(Number(page)) || 1);
  if (page > MAX_PAGE) {
    return {
      source: { id: entry.id, name: entry.name },
      hits: [],
      count: 0,
      page,
      page_size: pageSize,
    };
  }

  const q = _cleanQuery(query);
  if (!q) {
    return {
      source: { id: entry.id, name: entry.name },
      hits: [],
      count: 0,
      page,
      page_size: pageSize,
    };
  }

  const escLike = t => t.toLowerCase().replace(/[\\%_]/g, c => '\\' + c);
  const escLikeFolded = t => stripAccents(t).replace(/[\\%_]/g, c => '\\' + c);
  const words = q.split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_WORDS).map(w => w.slice(0, 64));
  const toks = words.map(t => `%${escLike(t)}%`);
  const toksFolded = words.map(t => `%${escLikeFolded(t)}%`);
  const phrase = words.join(' ');
  const startPattern = `${escLike(phrase)}%`;
  const startPatternFolded = `${escLikeFolded(phrase)}%`;
  const offset = Math.max(0, (page - 1) * pageSize);

  const txt = (expr, folded) => (folded ? `strip_accents(LOWER(${expr}))` : `LOWER(${expr})`);
  const isList = entry.productNameKind === 'list';

  const tokWhereFor = (folded) => toks.map((_, i) => {
    const pIdx = i + 1;
    const parts = [
      isList
        ? `LEN(list_filter(product_name, x -> ${txt('x.text', folded)} LIKE $${pIdx} ESCAPE '\\')) > 0`
        : `${txt('product_name', folded)} LIKE $${pIdx} ESCAPE '\\'`,
    ];
    if (entry.hasBrands) parts.push(`${txt('brands', folded)} LIKE $${pIdx} ESCAPE '\\'`);
    if (entry.hasCode) parts.push(`LOWER(CAST(code AS VARCHAR)) LIKE $${pIdx} ESCAPE '\\'`);
    return `(${parts.join(' OR ')})`;
  }).join('\n         AND ');

  const startIdx = toks.length + 1;
  const pageIdx = toks.length + 2;
  const offIdx = toks.length + 3;
  const rankExprFor = (folded) => isList
    ? `CASE WHEN LEN(list_filter(product_name, x -> ${txt('x.text', folded)} LIKE $${startIdx} ESCAPE '\\')) > 0 THEN 0 ELSE 1 END AS _rank`
    : `CASE WHEN ${txt('product_name', folded)} LIKE $${startIdx} ESCAPE '\\' THEN 0 ELSE 1 END AS _rank`;

  const tiebreaks = [];
  if (entry.hasPopularityKey) tiebreaks.push('popularity_key DESC NULLS LAST');
  if (entry.hasCode) tiebreaks.push('code ASC');
  else if (!isList) tiebreaks.push(`LENGTH(COALESCE(product_name, '')) ASC`);
  else tiebreaks.push('1');

  const sqlFor = (folded) => `SELECT *,
              ${rankExprFor(folded)}
         FROM products
        WHERE ${tokWhereFor(folded)}
        ORDER BY _rank ASC, ${tiebreaks.join(', ')}
        LIMIT $${pageIdx} OFFSET $${offIdx}`;

  const countSqlFor = (folded) => `SELECT COUNT(*) AS n FROM products WHERE ${tokWhereFor(folded)}`;

  const runRead = async (folded) => {
    const pats = folded ? toksFolded : toks;
    const start = folded ? startPatternFolded : startPattern;
    if (entry.searchesWaiting >= MAX_WAITING_SEARCHES) {
      throw new Error(`${entry.searchesWaiting} searches already waiting; turned away`);
    }
    entry.searchesWaiting++;
    try {
      return await Promise.all([
        _query(entry, conn, sqlFor(folded), [...pats, start, pageSize, offset]),
        _query(entry, conn, countSqlFor(folded), [...pats]),
      ]);
    } finally {
      entry.searchesWaiting--;
    }
  };

  try {
    let [reader, countReader] = await runRead(false);
    let rows = reader.getRowObjects();
    let total = Number(countReader.getRowObjects()[0]?.n ?? rows.length);
    if (total === 0) {
      [reader, countReader] = await runRead(true);
      rows = reader.getRowObjects();
      total = Number(countReader.getRowObjects()[0]?.n ?? rows.length);
    }
    return {
      source: { id: entry.id, name: entry.name },
      hits: rows.map(r => ({ ...toOffProduct(r), _score: Number(r._rank) === 0 ? 2 : 1 })),
      count: total,
      page,
      page_size: pageSize,
    };
  } catch (e) {
    logger.warn(`[extra-food-dbs] search in "${entry.name}" failed for "${q}": ${e.message}`);
    return null;
  }
}

export async function lookupBarcodeInExtras(code) {
  syncSources();
  const safeCode = String(code || '').trim();
  if (!safeCode) return { status: 0, status_verbose: 'product not found', code: '' };

  for (const entry of _entries.values()) {
    const conn = await _ensureOpen(entry);
    if (!conn || !entry.hasCode) continue;
    try {
      let rows = (await _query(
        entry,
        conn,
        `SELECT * FROM products WHERE CAST(code AS VARCHAR) = $1 LIMIT 1`,
        [safeCode]
      )).getRowObjects();

      if (!rows.length && /^\d{12}$/.test(safeCode)) {
        rows = (await _query(
          entry,
          conn,
          `SELECT * FROM products WHERE CAST(code AS VARCHAR) = $1 LIMIT 1`,
          ['0' + safeCode]
        )).getRowObjects();
      }
      if (!rows.length && /^0\d{12}$/.test(safeCode)) {
        rows = (await _query(
          entry,
          conn,
          `SELECT * FROM products WHERE CAST(code AS VARCHAR) = $1 LIMIT 1`,
          [safeCode.slice(1)]
        )).getRowObjects();
      }
      if (rows.length > 0) {
        return {
          status: 1,
          status_verbose: 'product found',
          code: safeCode,
          product: toOffProduct(rows[0]),
          source: { id: entry.id, name: entry.name },
        };
      }
    } catch (e) {
      logger.warn(`[extra-food-dbs] barcode lookup in "${entry.name}" failed for ${safeCode}: ${e.message}`);
    }
  }
  return { status: 0, status_verbose: 'product not found', code: safeCode };
}
