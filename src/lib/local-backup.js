/**
 * local-backup.js: the Android app's own backup when it has no server, one
 * .zip file.
 *
 * Format 2 (since v1.5.0):
 *   - manifest.json   { version, exportedAt, appVersion, counts, installs }
 *                     (installs: this phone's ids, which its diary items carry)
 *   - <table>.json    every row of BACKUP_TABLES (restore-local.js), as stored
 *   - settings.json   the settings (backup-settings.js: no keys or passwords)
 *   - pictures.json   { address a row has: file in images/ }
 *   - images/*        the pictures themselves
 * Format 1 had the rows as the app shows them, without the wearable data
 * (it was always empty), and still restores.
 *
 * Making one either has everything or fails and says why. Restoring adds and
 * brings back, and never takes away (restore-local.js); a file it can't read
 * changes nothing.
 */

import JSZip from 'jszip';
import { resolveAssetUrl } from './platform.js';
import { isPhonePicture, surelyThisPhones } from './phone-pictures.js';
import { phoneFileAddress } from './image-address.js';
import { BACKUP_TABLES, readBackupRows, restoreRows, rowsFromExport } from './restore-local.js';
import { backupSettings } from './backup-settings.js';

const FORMAT = 2;
const PICTURE_TIMEOUT_MS = 15_000;

const parsed = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

/** Read a picture. Null when there is none to read (deleted, or on the web
 *  with no connection): its address stays in the row. A file that is there
 *  and can't be read is an error, not a backup without it. */
async function _loadPicture(url, unreachable) {
  const own = phoneFileAddress(url);
  if (isPhonePicture(own)) {
    const { Filesystem } = await import('@capacitor/filesystem');
    try { await Filesystem.stat({ path: own }); } catch { return null; }
    const { data } = await Filesystem.readFile({ path: own });
    return { data, base64: true, ext: own.split('.').pop() };
  }
  if (own.startsWith('file:')) return null;
  const shown = resolveAssetUrl(url);
  let host = '';
  try { host = new URL(shown, globalThis.location?.href).host; } catch { return null; }
  if ((unreachable.get(host) || 0) >= 3) return null;
  try {
    const r = await fetch(shown, { signal: globalThis.AbortSignal?.timeout?.(PICTURE_TIMEOUT_MS) });
    const type = r.ok ? String(r.headers.get('content-type') || '') : '';
    if (!type.startsWith('image/')) return null;
    return { data: new Uint8Array(await r.arrayBuffer()), ext: type.slice(6) };
  } catch {
    unreachable.set(host, (unreachable.get(host) || 0) + 1);
    return null;
  }
}

/** Each picture address in `rows` and `settings` through `fn`. */
function _mapPictures(rows, settings, fn) {
  const inItems = v => {
    const items = parsed(v);
    if (!Array.isArray(items)) return v;
    return items.map(it => (it && typeof it === 'object' ? {
      ...it, ...(it.imgUrl ? { imgUrl: fn(it.imgUrl, 'item') } : {}), ...(Array.isArray(it._splitItems) ? { _splitItems: inItems(it._splitItems) } : {}),
    } : it));
  };
  const own = r => (r.img_url ? { ...r, img_url: fn(r.img_url, 'row') } : r);
  return {
    rows: {
      ...rows,
      foods: rows.foods.map(own),
      meals: rows.meals.map(m => ({ ...own(m), items: inItems(m.items) })),
      diary: rows.diary.map(d => ({ ...d, items: inItems(d.items) })),
    },
    settings: settings.localUserAvatar ? { ...settings, localUserAvatar: fn(settings.localUserAvatar, 'row') } : settings,
  };
}

/**
 * Build a full local backup ZIP and return it as a Blob. Pictures are always
 * in it: it must be enough on its own to move to another phone.
 *
 * @param {Object} opts
 * @param {(progress: number, label: string) => void} [opts.onProgress]
 * @returns {Promise<Blob>}
 */
export async function exportLocalBackup(opts = {}) {
  const onProgress = opts.onProgress || (() => {});
  onProgress(0, 'Reading data…');

  const { DB } = await import('./db.js');
  const { dbOwnInstallIds } = await import('./db-native.js');
  const rows = await readBackupRows();
  const settings = backupSettings(DB.getAllSettings());

  // A food's picture on the web comes along; the copies of its address in
  // the diary and in meals find it there. A photo on this phone always does.
  const wanted = new Set();
  _mapPictures(rows, settings, (url, where) => {
    if (typeof url === 'string' && !url.startsWith('data:') && (where === 'row' || isPhonePicture(phoneFileAddress(url)))) wanted.add(url);
    return url;
  });

  const zip = new JSZip();
  const pictures = {}, unreachable = new Map(), urls = [...wanted];
  for (let i = 0; i < urls.length; i += 6) {
    onProgress(15 + (i / urls.length) * 60, `Packing images (${i}/${urls.length})…`);
    await Promise.all(urls.slice(i, i + 6).map(async (url, n) => {
      const got = await _loadPicture(url, unreachable);
      if (!got) return;
      const ext = String(got.ext).toLowerCase().replace(/[^a-z0-9].*$/, '').slice(0, 5) || 'jpg';
      pictures[url] = `images/${i + n + 1}.${ext}`;
      zip.file(pictures[url], got.data, got.base64 ? { base64: true } : {});
    }));
  }

  onProgress(80, 'Writing JSON…');
  const counts = Object.fromEntries(BACKUP_TABLES.map(t => [t, rows[t].length]));
  zip.file('manifest.json', JSON.stringify({
    app: 'nutritrace',
    version: FORMAT,
    exportedAt: new Date().toISOString(),
    appVersion: (await import('./version.js').then(m => m.APP_VERSION).catch(() => 'unknown')),
    installs: [...await dbOwnInstallIds()],
    counts: { ...counts, settings: Object.keys(settings).length, pictures: Object.keys(pictures).length },
  }, null, 2));
  for (const t of BACKUP_TABLES) zip.file(`${t}.json`, JSON.stringify(rows[t]));
  zip.file('settings.json', JSON.stringify(settings, null, 2));
  zip.file('pictures.json', JSON.stringify(pictures));

  onProgress(90, 'Compressing…');
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  onProgress(100, 'Done');
  return blob;
}

const _error = (code, message) => Object.assign(new Error(message), { code });

/**
 * Restore a local backup ZIP into this phone's database. What is here and
 * not in the backup stays.
 *
 * @param {Blob|File|ArrayBuffer} zipFile
 * @param {Object} opts
 * @param {(progress: number, label: string) => void} [opts.onProgress]
 * @returns {Promise<{counts: object, manifest: object}>}
 */
export async function importLocalBackup(zipFile, opts = {}) {
  const onProgress = opts.onProgress || (() => {});
  onProgress(0, 'Reading backup…');

  const buf = zipFile instanceof Blob ? await zipFile.arrayBuffer() : zipFile;
  const zip = await JSZip.loadAsync(buf).catch(() => null);
  if (!['manifest.json', 'foods.json', 'diary.json'].every(n => zip?.file(n))) {
    throw _error('NOT_A_BACKUP', 'Not a NutriTrace backup file');
  }
  // A file that is there and can't be read stops the restore.
  const read = async (name, def) => (zip.file(name) ? JSON.parse(await zip.file(name).async('string')) : def);

  const manifest = await read('manifest.json');
  if (![1, FORMAT].includes(manifest?.version)) throw _error(manifest?.version > FORMAT ? 'NEWER_BACKUP' : 'NOT_A_BACKUP', `Unsupported backup version ${manifest?.version}`);

  let rows, pictures = {};
  if (manifest.version === 1) {
    const [foods, meals, recipes, diary, activity, fasts, wellness, workouts, goalHistory] = await Promise.all(
      ['foods', 'meals', 'recipes', 'diary', 'activity', 'fasts', 'wellness', 'workouts', 'goal_history'].map(n => read(`${n}.json`, [])));
    rows = rowsFromExport({ foods, meals, recipes, diary, activity, fasts, wellness, workouts, goalHistory });
  } else {
    rows = {};
    for (const t of BACKUP_TABLES) rows[t] = await read(`${t}.json`, []);
    pictures = await read('pictures.json', {});
  }
  let settings = backupSettings(await read('settings.json', {}));

  // The pictures first: a full phone stops here, with nothing changed yet.
  // Named with the time of the backup: 1.jpg of another one is another
  // food's picture, and restoring this one again writes the same files.
  onProgress(20, 'Extracting images…');
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const stamp = Date.parse(manifest.exportedAt) || Date.now();
  const placed = new Map(), urls = new Set();
  _mapPictures(rows, settings, url => { urls.add(url); return url; });
  for (const url of urls) {
    // Format 1 names the file itself.
    const inZip = typeof url !== 'string' ? null : url.startsWith('images/') ? url : pictures[url];
    if (!inZip) continue;
    const file = zip.file(inZip);
    if (!file) { if (url === inZip) placed.set(url, ''); continue; }
    const own = phoneFileAddress(url);
    // Still on this phone.
    if (surelyThisPhones(own) && await Filesystem.stat({ path: own }).then(() => true, () => false)) continue;
    const written = await Filesystem.writeFile({
      path: `nutritrace-images/${stamp}-${inZip.split('/').pop().replace(/[^\w.-]/g, '_')}`,
      data: await file.async('base64'), directory: Directory.Data, recursive: true,
    });
    placed.set(url, written.uri);
  }
  ({ rows, settings } = _mapPictures(rows, settings, url => (placed.has(url) ? placed.get(url) : phoneFileAddress(url))));

  onProgress(50, 'Importing data…');
  const counts = await restoreRows(rows, { installs: Array.isArray(manifest.installs) ? new Set(manifest.installs) : null });

  const { bulkSet } = await import('../stores/settings.js');
  await bulkSet(settings);
  counts.settings = Object.keys(settings).length;

  onProgress(100, 'Done');
  return { counts, manifest };
}
