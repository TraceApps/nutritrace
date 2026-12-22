/**
 * Ingredient pictures only one phone could open.
 *
 * The Android app's meal editor copies each food into an ingredient row
 * with its picture as the screen showed it, and app versions before the
 * December 2026 fix saved that address: the phone's offline copy
 * (.../_capacitor_file_/.../image_cache/...), a file on the phone, or the
 * app's own path for a plain-HTTP server. Nothing else can open those, so
 * the meal showed no ingredient pictures on any other device.
 *
 * Such a picture becomes the food's own picture, found as the diary finds
 * it (freshenItemImages: the food by id and name, then by name), else the
 * address the app's plain-HTTP path stands for; one with neither is kept:
 * on every meal save (an app not yet updated still sends them), and once
 * at each startup for meals saved before, until none are left.
 */
import db from '../db.js';
import { logger } from '../logger.js';
import { freshenItemImages } from './diary-helpers.js';

const PHONE_ONLY = /_capacitor_file_|\/image_cache\/|^file:|\/_server-media\//i;
export const phoneOnlyImage = u => typeof u === 'string' && PHONE_ONLY.test(u);

// The address the app's own path for a plain-HTTP server stands for.
function wrapped(u) {
  const i = u.indexOf('/_server-media/');
  if (i < 0) return null;
  try { const inner = decodeURIComponent(u.slice(i + '/_server-media/'.length)); return /^https?:\/\//i.test(inner) ? inner : null; } catch { return null; }
}

/**
 * The items with each phone-only picture replaced by the food's own, else
 * (the app's path for a plain-HTTP server) the address it stands for. One
 * with neither stays: the phone that saved it can still show it, and
 * nothing better is known. The same array when nothing changed.
 */
export function repairItemImages(items, userId = null) {
  if (!Array.isArray(items)) return items;
  const bad = [];
  items.forEach((it, i) => { if (it && phoneOnlyImage(it.imgUrl)) bad.push(i); });
  if (!bad.length) return items;
  const found = freshenItemImages(bad.map(i => items[i]), userId) || [];
  let out = null;
  bad.forEach((i, k) => {
    const live = found[k]?.imgUrl;
    const url = typeof live === 'string' && live && !phoneOnlyImage(live) ? live : wrapped(items[i].imgUrl);
    if (!url || url === items[i].imgUrl) return;
    out = out || items.slice();
    out[i] = { ...items[i], imgUrl: url };
  });
  return out || items;
}

/** Meals saved before: repaired in place. Idempotent; returns how many changed. */
export function repairStoredMealItems() {
  let repaired = 0;
  try {
    const rows = db.prepare(
      `SELECT id, user_id, items, field_times FROM meals WHERE deleted_at IS NULL AND (
         items LIKE '%capacitor\\_file\\_%' ESCAPE '\\' OR items LIKE '%/image\\_cache/%' ESCAPE '\\'
         OR items LIKE '%"file:%' OR items LIKE '%/\\_server-media/%' ESCAPE '\\')`
    ).all();
    // Phones pull the repaired meal (changed_at moves). Its edit time
    // (updated_at) and its fields' edit times stay: a field-time trigger
    // stamps items as edited now, which would beat an edit a phone made
    // offline before the upgrade (items, servings and nutrition go together)
    // and lose it, so field_times is put back as it was. A meal edited
    // meanwhile is left for the next start.
    const update = db.prepare('UPDATE meals SET items = ? WHERE id = ? AND items = ?');
    const keepTimes = db.prepare('UPDATE meals SET field_times = ? WHERE id = ?');
    const repair = db.transaction((row, fixed) => {
      const changes = update.run(JSON.stringify(fixed), row.id, row.items).changes;
      if (changes) keepTimes.run(row.field_times, row.id);
      return changes;
    });
    // One look at each user's foods: all their meals' items at once.
    const byUser = new Map();
    for (const row of rows) {
      let items;
      try { items = JSON.parse(row.items || '[]'); } catch { continue; }
      if (!Array.isArray(items)) continue;
      const u = row.user_id ?? null;
      if (!byUser.has(u)) byUser.set(u, []);
      byUser.get(u).push({ row, items });
    }
    for (const [u, list] of byUser) {
      const all = list.flatMap(e => e.items);
      const fixedAll = repairItemImages(all, u);
      if (fixedAll === all) continue;
      let at = 0;
      for (const { row, items } of list) {
        const fixed = fixedAll.slice(at, at + items.length);
        at += items.length;
        if (fixed.every((it, i) => it === items[i])) continue;
        repaired += repair(row, fixed);
      }
    }
  } catch (e) {
    logger.warn(`[meal-item-images] not repaired: ${e.message}`);
  }
  if (repaired) logger.info(`[meal-item-images] repaired ingredient pictures in ${repaired} meal(s)`);
  return repaired;
}
