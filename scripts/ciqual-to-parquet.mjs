#!/usr/bin/env node
/**
 * scripts/ciqual-to-parquet.mjs — host-side converter from ANSES CIQUAL XML
 * data to an Open Food Facts Parquet food database for NutriTrace's
 * EXTRA_FOOD_DBS_DIR (#193).
 *
 * Data source: ANSES Table de composition nutritionnelle des aliments CIQUAL
 * (Licence Ouverte Etalab 2.0, doi:10.57745/RDMHWY).
 *
 * Runs on the host machine (not inside the NutriTrace server container) and
 * writes an atomic .parquet file into the mounted extra-food-dbs folder.
 *
 * Usage:
 *   node scripts/ciqual-to-parquet.mjs --download --output ./extra-dbs/CIQUAL.parquet
 *   node scripts/ciqual-to-parquet.mjs --input-dir ./ciqual-xml --output ./extra-dbs/CIQUAL.parquet
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CIQUAL_DATASET_API =
  'https://entrepot.recherche.data.gouv.fr/api/datasets/:persistentId/?persistentId=doi:10.57745/RDMHWY';
const CIQUAL_DATAFILE_BASE = 'https://entrepot.recherche.data.gouv.fr/api/access/datafile/';

/** Mapping from ANSES CIQUAL const_code values to OFF nutriment keys and
 *  unit-to-grams scale factors expected by Open Food Facts Parquet files.
 *  Energy keeps kcal/kJ directly; macros stay in g; mg nutrients divide by
 *  1,000; µg nutrients divide by 1,000,000 (matching src/lib/off-map.js). */
export const CIQUAL_NUTRIENT_SPECS = [
  { offName: 'energy-kcal', codes: [328, 333], unit: 'kcal', divisor: 1 },
  { offName: 'energy', codes: [327, 332], unit: 'kJ', divisor: 1 },
  { offName: 'proteins', codes: [25000, 25003], unit: 'g', divisor: 1 },
  { offName: 'carbohydrates', codes: [31000], unit: 'g', divisor: 1 },
  { offName: 'sugars', codes: [32000], unit: 'g', divisor: 1 },
  { offName: 'starch', codes: [33110], unit: 'g', divisor: 1 },
  { offName: 'fiber', codes: [34100], unit: 'g', divisor: 1 },
  { offName: 'fat', codes: [40000], unit: 'g', divisor: 1 },
  { offName: 'saturated-fat', codes: [40302], unit: 'g', divisor: 1 },
  { offName: 'monounsaturated-fat', codes: [40303], unit: 'g', divisor: 1 },
  { offName: 'polyunsaturated-fat', codes: [40304], unit: 'g', divisor: 1 },
  { offName: 'alcohol', codes: [60000], unit: 'g', divisor: 1 },
  { offName: 'salt', codes: [10004], unit: 'g', divisor: 1 },
  { offName: 'sodium', codes: [10110], unit: 'mg', divisor: 1e3 },
  { offName: 'potassium', codes: [10190], unit: 'mg', divisor: 1e3 },
  { offName: 'calcium', codes: [10200], unit: 'mg', divisor: 1e3 },
  { offName: 'magnesium', codes: [10120], unit: 'mg', divisor: 1e3 },
  { offName: 'phosphorus', codes: [10150], unit: 'mg', divisor: 1e3 },
  { offName: 'iron', codes: [10260], unit: 'mg', divisor: 1e3 },
  { offName: 'zinc', codes: [10300], unit: 'mg', divisor: 1e3 },
  { offName: 'copper', codes: [10290], unit: 'mg', divisor: 1e3 },
  { offName: 'manganese', codes: [10251], unit: 'mg', divisor: 1e3 },
  { offName: 'cholesterol', codes: [75100], unit: 'mg', divisor: 1e3 },
  { offName: 'selenium', codes: [10340], unit: 'µg', divisor: 1e6 },
  { offName: 'iodine', codes: [10530], unit: 'µg', divisor: 1e6 },
  { offName: 'vitamin-e', codes: [53100, 71010], unit: 'mg', divisor: 1e3 },
  { offName: 'vitamin-c', codes: [55100], unit: 'mg', divisor: 1e3 },
  { offName: 'vitamin-b1', codes: [56100], unit: 'mg', divisor: 1e3 },
  { offName: 'vitamin-b2', codes: [56200], unit: 'mg', divisor: 1e3 },
  { offName: 'vitamin-b3', codes: [56310], unit: 'mg', divisor: 1e3 },
  { offName: 'pantothenic-acid', codes: [56400], unit: 'mg', divisor: 1e3 },
  { offName: 'vitamin-b6', codes: [56500], unit: 'mg', divisor: 1e3 },
  { offName: 'vitamin-b9', codes: [56700, 56702], unit: 'µg', divisor: 1e6 },
  { offName: 'vitamin-b12', codes: [56600], unit: 'µg', divisor: 1e6 },
];

const RELEVANT_CONST_CODES = new Set([
  ...CIQUAL_NUTRIENT_SPECS.flatMap(s => s.codes),
  51104, 51200, 51330, // Vitamin A RAE / Retinol / Beta-carotene
  52100, 52200, 52300, // Vitamin D / D2 / D3
  54101, 54104,        // Vitamin K1 / K2
]);

const NAMED_ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};

export function decodeXmlText(raw) {
  if (raw == null) return '';
  return String(raw)
    .replace(/&(?:amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g, (m, dec, hex) => {
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      return NAMED_ENTITIES[m] ?? m;
    })
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parse CIQUAL `teneur` strings ("12,5", "-", "traces", "< 0,5").
 *  Returns 0 for "traces", a finite number for numeric values, or null
 *  for missing / censored ("-" or "< x") entries. */
export function parseCiqualNumber(raw) {
  if (raw == null) return null;
  const s = decodeXmlText(raw);
  if (!s || s === '-' || s.startsWith('<')) return null;
  if (s.toLowerCase() === 'traces') return 0;
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function _detectEncoding(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 256)).toString('ascii');
  const m = /encoding=["']([^"']+)["']/i.exec(head);
  if (m) {
    const enc = m[1].toLowerCase();
    if (enc === 'utf-8' || enc === 'utf8') return 'utf-8';
    if (enc.includes('1252') || enc.includes('latin') || enc.includes('iso-8859-1')) {
      return 'windows-1252';
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return 'utf-8';
  } catch {
    return 'windows-1252';
  }
}

export function decodeXmlBuffer(buf) {
  const enc = _detectEncoding(buf);
  try {
    return new TextDecoder(enc).decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}

function _parseSingleBlock(innerXml) {
  const row = {};
  const fieldRe = /<([a-zA-Z_0-9]+)(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/\1>)/g;
  for (const f of innerXml.matchAll(fieldRe)) {
    const val = f[2] === undefined ? '' : decodeXmlText(f[2]);
    row[f[1]] = val || null;
  }
  return row;
}

/** Extract all `<TAG>...</TAG>` blocks from an XML string into plain objects. */
export function parseXmlBlocks(xml, tag) {
  const rows = [];
  const openTag = `<${tag}>`;
  const closeTag = `</${tag}>`;
  let pos = 0;
  while (true) {
    const start = xml.indexOf(openTag, pos);
    if (start < 0) break;
    const end = xml.indexOf(closeTag, start + openTag.length);
    if (end < 0) break;
    rows.push(_parseSingleBlock(xml.slice(start + openTag.length, end)));
    pos = end + closeTag.length;
  }
  return rows;
}

async function _streamXmlBlocks(filePath, tag, onRow) {
  const openTag = `<${tag}>`;
  const closeTag = `</${tag}>`;
  let enc = null;
  let utfDecoder = null;
  let winDecoder = null;
  let leftover = '';

  const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  for await (const chunk of stream) {
    if (!enc) {
      const head = chunk.subarray(0, Math.min(chunk.length, 512)).toString('ascii');
      const m = /encoding=["']([^"']+)["']/i.exec(head);
      if (m && (m[1].toLowerCase().includes('1252') || m[1].toLowerCase().includes('iso-8859-1'))) {
        enc = 'windows-1252';
        winDecoder = new TextDecoder('windows-1252');
      } else {
        enc = 'utf-8';
        utfDecoder = new TextDecoder('utf-8', { stream: true, fatal: false });
      }
    }
    const piece = enc === 'utf-8'
      ? utfDecoder.decode(chunk, { stream: true })
      : winDecoder.decode(chunk);
    leftover += piece;

    let searchFrom = 0;
    while (true) {
      const start = leftover.indexOf(openTag, searchFrom);
      if (start < 0) {
        leftover = leftover.slice(Math.max(searchFrom, leftover.length - openTag.length));
        break;
      }
      const end = leftover.indexOf(closeTag, start + openTag.length);
      if (end < 0) {
        leftover = leftover.slice(start);
        break;
      }
      onRow(_parseSingleBlock(leftover.slice(start + openTag.length, end)));
      searchFrom = end + closeTag.length;
    }
  }
  if (enc === 'utf-8' && utfDecoder) {
    leftover += utfDecoder.decode();
  }
  for (const row of parseXmlBlocks(leftover, tag)) onRow(row);
}

function _buildNutrimentsForFood(valuesMap) {
  const nutriments = [];
  const pushNutrient = (name, val, unit, divisor) => {
    if (val == null || !Number.isFinite(val)) return;
    const per100g = val / divisor;
    nutriments.push({
      name,
      '100g': Math.round(per100g * 1e9) / 1e9,
      serving: null,
      value: Math.round(val * 1e6) / 1e6,
      unit,
      modifier: '',
    });
  };

  for (const spec of CIQUAL_NUTRIENT_SPECS) {
    let chosen = null;
    for (const c of spec.codes) {
      if (valuesMap.has(c)) {
        chosen = valuesMap.get(c);
        break;
      }
    }
    if (chosen != null) pushNutrient(spec.offName, chosen, spec.unit, spec.divisor);
  }

  // Vitamin A: CIQUAL 2025 carries RAE directly (51104); CIQUAL 2020 provides
  // Retinol (51200) and Beta-carotene (51330), where 1 µg RAE = 1 µg retinol
  // + 1/12 µg dietary beta-carotene.
  let vitA = valuesMap.has(51104) ? valuesMap.get(51104) : null;
  if (vitA == null && (valuesMap.has(51200) || valuesMap.has(51330))) {
    const ret = valuesMap.get(51200) ?? 0;
    const bcar = valuesMap.get(51330) ?? 0;
    vitA = ret + bcar / 12;
  }
  if (vitA != null) pushNutrient('vitamin-a', vitA, 'µg', 1e6);

  // Vitamin D: primary 52100, fallback sum of D2 (52200) + D3 (52300).
  let vitD = valuesMap.has(52100) ? valuesMap.get(52100) : null;
  if (vitD == null && (valuesMap.has(52200) || valuesMap.has(52300))) {
    vitD = (valuesMap.get(52200) ?? 0) + (valuesMap.get(52300) ?? 0);
  }
  if (vitD != null) pushNutrient('vitamin-d', vitD, 'µg', 1e6);

  // Vitamin K: sum available K1 (54101) + K2 (54104).
  if (valuesMap.has(54101) || valuesMap.has(54104)) {
    const vitK = (valuesMap.get(54101) ?? 0) + (valuesMap.get(54104) ?? 0);
    pushNutrient('vitamin-k', vitK, 'µg', 1e6);
  }

  return nutriments;
}

function _tagify(text) {
  const slug = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `en:${slug}` : null;
}

function _findXmlFiles(dir) {
  const entries = fs.readdirSync(dir).filter(f => /\.xml$/i.test(f)).sort().reverse();
  const pick = (re, excludeRe) => entries.find(f => re.test(f) && !(excludeRe && excludeRe.test(f)));
  const alim = pick(/^alim_.*\.xml$/i, /^alim_grp_/i);
  const alimGrp = pick(/^alim_grp_.*\.xml$/i);
  const compo = pick(/^compo_.*\.xml$/i);
  if (!alim || !compo) {
    throw new Error(`Expected alim_*.xml and compo_*.xml inside ${dir}`);
  }
  return {
    alim: path.join(dir, alim),
    alimGrp: alimGrp ? path.join(dir, alimGrp) : null,
    compo: path.join(dir, compo),
  };
}

async function _downloadCiqualXml(targetDir) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'NutriTrace-CIQUAL-Converter/1.0',
  };
  const metaRes = await fetch(CIQUAL_DATASET_API, { headers });
  if (!metaRes.ok) {
    throw new Error(`Dataverse metadata request failed (${metaRes.status})`);
  }
  const meta = await metaRes.json();
  const files = meta?.data?.latestVersion?.files;
  if (!Array.isArray(files) || !files.length) {
    throw new Error('Could not read file list from Recherche Data Gouv dataset metadata');
  }

  const wanted = [
    { key: 'alim', match: n => /^alim_.*\.xml$/i.test(n) && !/^alim_grp_/i.test(n) },
    { key: 'alimGrp', match: n => /^alim_grp_.*\.xml$/i.test(n) },
    { key: 'compo', match: n => /^compo_.*\.xml$/i.test(n) },
  ];

  fs.mkdirSync(targetDir, { recursive: true });
  for (const w of wanted) {
    const matches = files
      .map(f => f?.dataFile)
      .filter(df => df?.filename && df?.id && w.match(df.filename))
      .sort((a, b) => (b.filename > a.filename ? 1 : -1));
    const df = matches[0];
    if (!df) {
      if (w.key === 'alimGrp') continue;
      throw new Error(`Required CIQUAL XML file (${w.key}) not found in dataset`);
    }
    const url = `${CIQUAL_DATAFILE_BASE}${df.id}`;
    const res = await fetch(url, { headers: { 'User-Agent': headers['User-Agent'] } });
    if (!res.ok) {
      throw new Error(`Failed downloading ${df.filename} (${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const expectedMd5 = df.md5 || (df.checksum?.type === 'MD5' ? df.checksum.value : null);
    if (expectedMd5) {
      const actualMd5 = crypto.createHash('md5').update(buf).digest('hex');
      if (actualMd5.toLowerCase() !== String(expectedMd5).toLowerCase()) {
        throw new Error(`Checksum mismatch for ${df.filename} (expected ${expectedMd5}, got ${actualMd5})`);
      }
    }
    fs.writeFileSync(path.join(targetDir, df.filename), buf);
  }
}

async function _loadDuckDB() {
  try {
    return await import('../server/node_modules/@duckdb/node-api/lib/index.js');
  } catch {
    return await import('@duckdb/node-api');
  }
}

/** Build an OFF-schema Parquet database from ANSES CIQUAL XML files. */
export async function buildCiqualParquet({ inputDir = null, outputPath = './CIQUAL.parquet', download = false } = {}) {
  const outAbs = path.resolve(outputPath);
  const outDir = path.dirname(outAbs);
  fs.mkdirSync(outDir, { recursive: true });

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ciqual-parquet-'));
  try {
    let xmlDir = inputDir ? path.resolve(inputDir) : null;
    if (!xmlDir || download) {
      xmlDir = path.join(workDir, 'xml');
      await _downloadCiqualXml(xmlDir);
    }

    const { alim, alimGrp, compo } = _findXmlFiles(xmlDir);

    // 1. Groups lookup (optional but enriches categories/categories_tags).
    const groupNames = new Map(); // groupKey -> { fr, eng }
    if (alimGrp && fs.existsSync(alimGrp)) {
      const grpXml = decodeXmlBuffer(fs.readFileSync(alimGrp));
      for (const g of parseXmlBlocks(grpXml, 'ALIM_GRP')) {
        if (!g.alim_grp_code) continue;
        const fr = g.alim_ssssgrp_nom_fr || g.alim_ssgrp_nom_fr || g.alim_grp_nom_fr || '';
        const eng = g.alim_ssssgrp_nom_eng || g.alim_ssgrp_nom_eng || g.alim_grp_nom_eng || '';
        const fullKey = `${g.alim_grp_code}|${g.alim_ssgrp_code || ''}|${g.alim_ssssgrp_code || ''}`;
        if (!groupNames.has(fullKey)) groupNames.set(fullKey, { fr, eng });
        const grpOnlyKey = `${g.alim_grp_code}||`;
        if (!groupNames.has(grpOnlyKey) && g.alim_grp_nom_fr) {
          groupNames.set(grpOnlyKey, { fr: g.alim_grp_nom_fr, eng: g.alim_grp_nom_eng || '' });
        }
        const ssgrpKey = `${g.alim_grp_code}|${g.alim_ssgrp_code || ''}|`;
        if (!groupNames.has(ssgrpKey) && (g.alim_ssgrp_nom_fr || g.alim_ssgrp_nom_eng)) {
          groupNames.set(ssgrpKey, { fr: g.alim_ssgrp_nom_fr || '', eng: g.alim_ssgrp_nom_eng || '' });
        }
      }
    }

    // 2. Foods list.
    const alimXml = decodeXmlBuffer(fs.readFileSync(alim));
    const foods = parseXmlBlocks(alimXml, 'ALIM').filter(r => r.alim_code);
    if (!foods.length) {
      throw new Error('No <ALIM> rows found in CIQUAL XML');
    }

    // 3. Composition map: alim_code -> Map<const_code, number>
    const compoByFood = new Map();
    await _streamXmlBlocks(compo, 'COMPO', (row) => {
      const aCode = row.alim_code;
      const cCode = Number(row.const_code);
      if (!aCode || !Number.isInteger(cCode) || !RELEVANT_CONST_CODES.has(cCode)) return;
      const val = parseCiqualNumber(row.teneur);
      if (val == null) return;
      let m = compoByFood.get(aCode);
      if (!m) {
        m = new Map();
        compoByFood.set(aCode, m);
      }
      if (!m.has(cCode)) m.set(cCode, val);
    });

    // 4. Write NDJSON records for explicit-schema DuckDB Parquet export.
    const ndjsonPath = path.join(workDir, 'ciqual.ndjson');
    const fd = fs.openSync(ndjsonPath, 'w');
    const totalSpecs = CIQUAL_NUTRIENT_SPECS.length + 3; // + vit A, D, K
    let rowCount = 0;

    try {
      for (const food of foods) {
        const alimCode = String(food.alim_code).trim();
        const nameFr = food.alim_nom_fr || food.alim_nom_eng || '';
        if (!nameFr) continue;
        const productNames = [{ lang: 'main', text: nameFr }];
        if (food.alim_nom_fr) productNames.push({ lang: 'fr', text: food.alim_nom_fr });
        if (food.alim_nom_eng) productNames.push({ lang: 'en', text: food.alim_nom_eng });

        const genericNames = food.alim_nom_sci
          ? [{ lang: 'la', text: food.alim_nom_sci }]
          : [];

        const grpKey = `${food.alim_grp_code || ''}|${food.alim_ssgrp_code || ''}|${food.alim_ssssgrp_code || ''}`;
        const ssgrpKey = `${food.alim_grp_code || ''}|${food.alim_ssgrp_code || ''}|`;
        const grp = groupNames.get(grpKey)
          || groupNames.get(ssgrpKey)
          || groupNames.get(`${food.alim_grp_code || ''}||`);
        const catTags = [];
        if (grp?.eng) {
          const t = _tagify(grp.eng);
          if (t) catTags.push(t);
        }

        const nutriments = _buildNutrimentsForFood(compoByFood.get(alimCode) || new Map());
        const completeness = Math.round(Math.min(1, nutriments.length / totalSpecs) * 1000) / 1000;
        // Shorter staple food names sort higher on ties when searching.
        const popularityKey = Math.max(1, 500 - Math.min(400, nameFr.length));

        const record = {
          code: `ciqual-${alimCode}`,
          product_name: productNames,
          generic_name: genericNames,
          brands: '',
          categories: grp?.fr || grp?.eng || '',
          categories_tags: catTags,
          countries_tags: ['en:france'],
          lang: 'fr',
          nutrition_data_per: '100g',
          serving_size: '',
          serving_quantity: '',
          quantity: '',
          completeness,
          popularity_key: popularityKey,
          nutriments,
        };
        fs.writeSync(fd, JSON.stringify(record) + '\n');
        rowCount++;
      }
    } finally {
      fs.closeSync(fd);
    }

    if (rowCount === 0) {
      throw new Error('Zero CIQUAL foods were written');
    }

    // 5. Convert NDJSON -> atomic Parquet via DuckDB.
    const { DuckDBInstance } = await _loadDuckDB();
    const tmpParquet = path.join(outDir, `.${path.basename(outAbs)}.${process.pid}.tmp`);
    const safeJson = ndjsonPath.replace(/'/g, "''");
    const safeTmp = tmpParquet.replace(/'/g, "''");

    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    try {
      await conn.run(`COPY (
        SELECT * FROM read_json(
          '${safeJson}',
          format = 'newline_delimited',
          columns = {
            code: 'VARCHAR',
            product_name: 'STRUCT(lang VARCHAR, text VARCHAR)[]',
            generic_name: 'STRUCT(lang VARCHAR, text VARCHAR)[]',
            brands: 'VARCHAR',
            categories: 'VARCHAR',
            categories_tags: 'VARCHAR[]',
            countries_tags: 'VARCHAR[]',
            lang: 'VARCHAR',
            nutrition_data_per: 'VARCHAR',
            serving_size: 'VARCHAR',
            serving_quantity: 'VARCHAR',
            quantity: 'VARCHAR',
            completeness: 'DOUBLE',
            popularity_key: 'BIGINT',
            nutriments: 'STRUCT(name VARCHAR, "100g" DOUBLE, serving DOUBLE, value DOUBLE, unit VARCHAR, modifier VARCHAR)[]'
          }
        )
      ) TO '${safeTmp}' (FORMAT PARQUET, COMPRESSION ZSTD);`);
    } finally {
      try { conn.closeSync(); } catch {}
      try { inst.closeSync(); } catch {}
    }

    fs.renameSync(tmpParquet, outAbs);
    return { outputPath: outAbs, foods: rowCount };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function _parseArgs(argv) {
  const opts = { inputDir: null, outputPath: './CIQUAL.parquet', download: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--download') opts.download = true;
    else if (a === '--input-dir' && argv[i + 1]) opts.inputDir = argv[++i];
    else if (a.startsWith('--input-dir=')) opts.inputDir = a.slice('--input-dir='.length);
    else if (a === '--output' && argv[i + 1]) opts.outputPath = argv[++i];
    else if (a.startsWith('--output=')) opts.outputPath = a.slice('--output='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.inputDir) opts.download = true;
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const opts = _parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage: node scripts/ciqual-to-parquet.mjs [options]

Convert ANSES CIQUAL XML data (Etalab-2.0, doi:10.57745/RDMHWY) to an OFF-schema
Parquet database for NutriTrace's EXTRA_FOOD_DBS_DIR.

Options:
  --download           Download official CIQUAL XML files from Recherche Data Gouv (default)
  --input-dir <dir>    Read local CIQUAL XML files offline (alim_*.xml, compo_*.xml, alim_grp_*.xml)
  --output <file>      Destination Parquet file (default: ./CIQUAL.parquet)
  -h, --help           Show this help
`);
      process.exit(0);
    }
    const res = await buildCiqualParquet(opts);
    console.log(`Wrote ${res.foods} CIQUAL foods to ${res.outputPath}`);
  } catch (e) {
    console.error(`[ciqual-to-parquet] ${e?.message || e}`);
    process.exit(1);
  }
}
