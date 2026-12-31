import { writable, derived } from 'svelte/store';
import { NtApi } from '../lib/api.js';
import { Nutrition } from '../lib/nutrition.js';
import { localDateStr, DB } from '../lib/db.js';
import { regionalSetting } from './settings.js';
import { resolveAssetUrl, isNative, getServerUrl } from '../lib/platform.js';
import { serverMediaSource } from '../lib/server-media.js';
import { ownUploadPath, phoneFileAddress } from '../lib/image-address.js';
import { itemSourceRef } from '../lib/item-source.js';
import { markCatalogItemUsed, countsUseHere } from '../lib/catalog-kind.js';
import { foodServerIdFor, copyOfDiaryItem, copyToDays, moveItemsToMeal } from '../lib/diary-copy.js';

function todayStr() {
  return localDateStr();
}

export const currentDate  = writable(todayStr());
export const currentEntry = writable(null);
export const diaryLoadError = writable(false);
export const diaryLoadErrorMsg = writable('');
// UI state — controlled from App.svelte topbar buttons, consumed in Diary.svelte
export const diaryShowNutritionSummary = writable(false);
export const diaryShowBodyStats        = writable(false);

export const diaryTotals = derived(currentEntry, $entry => {
  if (!$entry || !$entry.items) return {};
  return Nutrition.sum($entry.items.map(i => Nutrition.calculate(i)));
});

export const macroPercents = derived(diaryTotals, $t => {
  return Nutrition.macroPercents($t);
});

// Map API snake_case → app camelCase, resolve image URLs for native server mode
function _fromApi(entry) {
  if (!entry) return null;
  const items = (entry.items || []).map(i => i.imgUrl ? { ...i, imgUrl: resolveAssetUrl(i.imgUrl) } : i);
  return { ...entry, items, bodyStats: entry.body_stats || {}, body_stats: undefined, notes: entry.notes || '' };
}

// Map app camelCase → API snake_case
// Strip Capacitor file paths from imgUrl before sending to server
function _stripCachedPaths(items) {
  if (!items || !Array.isArray(items)) return items;
  return items.map(i => {
    if (!i.imgUrl) return i;
    // The app's own path for a plain-HTTP server's picture (lib/server-media.js).
    i = { ...i, imgUrl: phoneFileAddress(serverMediaSource(i.imgUrl)) };
    // This server's full address → its relative /uploads/... path (see
    // lib/image-address.js): full URLs stay OUT of the persisted snapshot,
    // since they'd otherwise round-trip through the diary table and trigger
    // bad re-resolution on read. Only this server's: an item from a
    // CookTrace recipe keeps CookTrace's own address.
    if (/^https?:/i.test(i.imgUrl)) {
      const path = ownUploadPath(i.imgUrl, getServerUrl() || localStorage.getItem('nt:lastServerUrl') || '');
      if (path !== i.imgUrl) return { ...i, imgUrl: path };
    }
    // Capacitor cached path → only restore to /uploads/<filename> when the basename
    // matches the server's localized image-naming pattern (timestamp-md5.ext, see
    // server/lib/image-localizer.js). Externally-proxied images get cached under
    // their source URL basename (e.g., 'front.en.6.400.jpg' from OFF), which does
    // NOT correspond to any /uploads/ file — prepending /uploads/ would cross-
    // pollinate images across diary items that share an OFF basename.
    if (i.imgUrl.includes('_capacitor_file_') || i.imgUrl.includes('/image_cache/')) {
      const filename = i.imgUrl.split('/').pop();
      if (filename && /^\d{10,}-[0-9a-f]{8,16}\.\w+$/i.test(filename)) {
        return { ...i, imgUrl: '/uploads/' + filename };
      }
      // Cached basename doesn't match server's localized format — drop rather
      // than guess. The diary item loses its image, but won't display the wrong one.
      return { ...i, imgUrl: '' };
    }
    // Strip proxy URLs back to original (they get resolved at display time)
    if (i.imgUrl.includes('/api/proxy?url=')) {
      try {
        const proxyUrl = new URL(i.imgUrl);
        const original = proxyUrl.searchParams.get('url');
        if (original) return { ...i, imgUrl: original };
      } catch {}
    }
    return i;
  });
}

// Fields that stay snapshotted on the diary item forever (history
// protection: editing the source food/recipe later must not
// retroactively rewrite what the user logged) plus the render-time
// essentials the diary UI actually reads. Everything else on the source
// object — recipe ingredients (items[]), OFF metadata, category,
// barcode, favorite/usage counters, timestamps, alt_units, etc. — is
// dead cargo that ballooned the day's items JSON past the 5 MB PUT
// body limit for users logging recipes repeatedly (issue #125). Drop
// it here on write; the server + native reads use hydrateItems() to
// re-attach the safe-to-refresh fields (imgUrl already lived under
// this pattern via freshenItemImages).
const _KEEP_FIELDS = [
  'uuid',                                           // Option C stable per-item identity for merge
  'meal', 'addedAt', 'updatedAt', 'type',           // routing + display + branch
  'id', 'food_server_id', 'is_recipe',              // hydration keys
  'food_device',                                    // which phone's own id `id` is, until it syncs
  'food_name',                                      // its food's name when linked again, where it differs (#277)
  'name', 'brand', 'portion', 'unit', 'quantity',   // history-protected snapshot
  'nutrition', 'notes',                             // history-protected snapshot
  'imgUrl',                                         // scrubbed by _stripCachedPaths, hydrated on read
  'source', 'source_meal_id',                       // provenance (MCP writes / imports)
];
function _toReferenceShape(items) {
  if (!Array.isArray(items)) return items;
  return items.map(it => {
    if (!it || typeof it !== 'object') return it;
    const out = {};
    for (const k of _KEEP_FIELDS) if (k in it) out[k] = it[k];
    // _splitItems is a transient recipe-split; each child follows the same
    // shape rules recursively.
    if (Array.isArray(it._splitItems)) out._splitItems = _toReferenceShape(it._splitItems);
    return out;
  });
}

// Option C — stable per-item identity generator. Every new diary item
// and every new water entry needs a uuid so the server-side merge can
// tell "add this new one" from "update the existing one". crypto.randomUUID
// is available on all modern browsers and Node ≥14. Safe fallback for
// ancient WebViews via _uuidFallback below.
export function _newUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return _uuidFallback();
}
function _uuidFallback() {
  // Not crypto-strength; only used on WebViews that predate randomUUID.
  // The uuid is a sync identifier, not a security token, so this is fine.
  const rnd = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
  return `${rnd()}${rnd()}-${rnd()}-${rnd()}-${rnd()}-${rnd()}${rnd()}${rnd()}`;
}

function _toApi(entry, statsChanged = null) {
  const pd = entry._pendingDeletions || {};
  return {
    // Which measurements this save changed, when the caller knows: the
    // server leaves the others as they are there (a weight logged on the
    // phone since this copy was read stays).
    ...(Array.isArray(statsChanged) ? { body_stats_changed: statsChanged } : {}),
    items:      _toReferenceShape(_stripCachedPaths(entry.items || [])),
    body_stats: entry.bodyStats  || entry.body_stats || {},
    water:      entry.water      || [],
    notes:      entry.notes      || '',
    // Option C: explicit per-uuid deletions. The server preserves any
    // item/water entry it holds that isn't mentioned by the client AND
    // isn't listed here, so this list is what turns "item disappeared
    // from the client's list" from a wipe into a genuine delete.
    deleted_uuids: {
      items: Array.isArray(pd.items) ? pd.items.slice() : [],
      water: Array.isArray(pd.water) ? pd.water.slice() : [],
    },
  };
}

/** Shared PUT-payload builder for raw callers (Diary.svelte's multi-delete,
 *  water log write, and replace flow) that bypass _save(). Applies the same
 *  reference-shape trim + cached-path scrub, so no future raw NtApi.saveDiaryDate
 *  call can silently reintroduce the recipe-inlining bloat that #125 traced to. */
export function buildDiaryWritePayload({ items, body_stats, bodyStats, water, notes, deleted_uuids } = {}) {
  return {
    items:      _toReferenceShape(_stripCachedPaths(items || [])),
    body_stats: bodyStats || body_stats || {},
    water:      water || [],
    notes:      typeof notes === 'string' ? notes : '',
    deleted_uuids: {
      items: Array.isArray(deleted_uuids?.items) ? deleted_uuids.items.slice() : [],
      water: Array.isArray(deleted_uuids?.water) ? deleted_uuids.water.slice() : [],
    },
  };
}

let _userGen = 0;
/** The account changed or signed out (lib/user-state.js): drop the day on
 *  show, so the next account never sees or edits it. A load still running
 *  for the account before is dropped too. */
export function resetDiaryState() {
  _userGen++;
  currentEntry.set(null);
  currentDate.set(todayStr());
  diaryLoadError.set(false);
  diaryLoadErrorMsg.set('');
}

export async function loadEntry(dateStr) {
  const gen = _userGen;
  currentDate.set(dateStr);
  let entry = null;
  let failed = false;
  try {
    const raw = await NtApi.getDiaryDate(dateStr);
    entry = _fromApi(raw);
  } catch(e) {
    console.error('[diary] loadEntry error:', e);
    diaryLoadErrorMsg.set(e?.message || String(e));
    failed = true;
  }
  let curDate = null;
  currentDate.subscribe(v => curDate = v)();
  if (gen !== _userGen) return null;
  if (curDate === dateStr) {
    diaryLoadError.set(failed);
    // On failure, set currentEntry to null (not a synthetic placeholder) so
    // the cache-check in Diary.svelte's onMount can detect "no real entry"
    // and re-fetch on the next mount (e.g. after the user logs in following
    // a 401). A placeholder with date=targetDate would fool the skip-refetch
    // logic and leave the user staring at a permanent error banner.
    currentEntry.set(failed ? null : (entry || { date: dateStr, items: [], bodyStats: {}, water: [] }));
  }
  return entry || null;
}

/**
 * Issue #81 — always refetch the server's current entry before applying
 * a save mutation. The previous "use cached currentEntry" pattern silently
 * wiped body_stats / items / water / notes when one device's write
 * happened to land while another device's cache was still stale: the
 * stale cache had empty defaults for fields the user hadn't touched, the
 * full-row PUT echoed those empties, and the server's real values were
 * overwritten. By refetching first, the mutator operates on the freshest
 * possible server state and only the field the user actually touched
 * changes; everything else passes through untouched.
 *
 * Trade-off: every diary write now costs one extra GET round-trip. On a
 * typical session of 10–20 writes that's well under a second of total
 * extra wall time, in exchange for closing the data-loss class.
 *
 * Use this for APPEND and SET style mutations (addDiaryItem, addWaterLog,
 * saveBodyStats, saveDiaryNote, meal copy/move/clear). Index-based ops
 * (removeDiaryItem, updateDiaryItem, split-child mutations) intentionally
 * stay on the cached entry because their array indices are positional and
 * a refetch could cause the wrong item to be acted on; they have a
 * separate residual race that a stable per-item id would solve.
 *
 * The mutator returns the updated entry, or null to abort the save
 * (useful for short-circuit cases like saveDiaryNote when the new value
 * equals the existing one).
 */
async function _refetchAndSave(targetDate, mutator) {
  let entry = _fromApi(await NtApi.getDiaryDate(targetDate));
  if (!entry) entry = { date: targetDate, items: [], bodyStats: {}, water: [] };
  const updated = mutator(entry);
  if (updated == null) return null;
  const saved = await _save(updated, _statsChanged(entry, updated));
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (targetDate === viewDate) currentEntry.set(saved);
  return saved;
}

// The measurements `after` changes in `before` (set, changed, taken away).
function _statsChanged(before, after) {
  const a = before?.bodyStats || before?.body_stats || {}, b = after?.bodyStats || after?.body_stats || {};
  const key = v => JSON.stringify(v ?? null);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => key(a[k]) !== key(b[k]));
}

// statsChanged: the measurements this save changed ([] for one that only
// changes the day's food, water or note), or null when it can't say.
async function _save(entry, statsChanged = null) {
  const saved = await NtApi.saveDiaryDate(entry.date, _toApi(entry, statsChanged));
  const result = _fromApi(saved);
  // Option C: pending tombstones only exist locally until a successful
  // save. Clear them once the server has acknowledged so a subsequent
  // save doesn't re-send the same delete list.
  if (result) result._pendingDeletions = { items: [], water: [] };

  // Check goals after every save (only for today)
  const today = new Date().toLocaleDateString('sv-SE');
  if (entry.date === today && result.items?.length) {
    try {
      const { Nutrition } = await import('../lib/nutrition.js');
      const { checkGoals } = await import('../lib/notifications.js');
      const { DB } = await import('../lib/db.js');
      const goals = DB.getSetting('goals', {});
      const totals = Nutrition.sum(result.items.map(i => Nutrition.calculate(i)));
      const waterMl = (result.water || []).reduce((s, l) => s + (l.amount || 0), 0);
      // Add water goal from waterGoalMl setting (it's separate from the goals object)
      const waterGoal = DB.getSetting('waterGoalMl', 0);
      if (waterGoal > 0) goals.water_ml = { min: waterGoal };
      // Not awaited: it may read the Dynamic/Adaptive figure, and a save mustn't wait on that.
      checkGoals(goals, { ...totals, water_ml: waterMl })
        .catch(e => console.debug('[diary] goal check failed:', e.message));
    } catch (e) {
      console.debug('[diary] goal check failed:', e.message);
    }
  }

  return result;
}

// kind: 'food' | 'meal' | 'recipe' when the caller knows what it logs (the
// Foods page does), so the right row's usage is counted (#282). shared: an
// ingredient of someone else's shared meal (its own item doesn't say so).
export async function addDiaryItem(foodItem, meal, date, { kind = null, shared = false } = {}) {
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  const targetDate = date || viewDate || todayStr();

  // food_server_id — the stable, cross-device identifier for the source
  // food. PWA's food rows omit a `server_id` key entirely and their `id`
  // IS the server's id. Android cache rows have an explicit `server_id`
  // column that may be a number (synced) or null (local-only). Detecting
  // by key presence avoids guessing which of the two ids is stable.
  // Stored on the diary item so liveImgFor and friends can look up the
  // correct food regardless of any local-autoincrement renumbering that
  // happens after an Android re-install.
  // #277: a diary item logged again (Yesterday's Meals) already says which
  // food it came from; on Android its `id` is the phone's own, not the
  // server's, so it keeps its food_server_id (and food_device) as is.
  const keepsSource = !('server_id' in foodItem) && 'food_server_id' in foodItem
    && (typeof foodItem.food_server_id === 'number' || foodItem.food_server_id === null);
  const food_server_id = foodServerIdFor(foodItem);
  const item = {
    ...foodItem,
    uuid: _newUuid(),
    meal: meal != null ? Number(meal) : 0,
    addedAt: new Date().toISOString(),
    food_server_id,
  };
  // Logged on the phone before its food reached the server: `id` is this
  // phone's own. Say which phone, so once the food syncs this phone (and
  // no other) fills in food_server_id, even if the food was renamed.
  // A saved meal's ingredient may already say which phone's id it is
  // (#277): that one stays.
  if (isNative && !keepsSource && food_server_id === null && typeof foodItem.id === 'number' && !foodItem.food_device) {
    try { item.food_device = await (await import('../lib/db-native.js')).dbInstallId(); } catch {}
  }

  // Issue #81: refetch from server before write so the append doesn't
  // wipe body_stats / water / notes that another device pushed in the
  // window since this client's cache was loaded.
  await _refetchAndSave(targetDate, (entry) => ({
    ...entry,
    items: [...(entry.items || []), item],
  }));

  // Bump usage_count + last_used_at on the correct source table so foods,
  // meals, and recipes can rise in their "Most Used" / "Recently Used"
  // sort modes. Fire-and-forget; a failed bump shouldn't block the diary
  // save the user already saw succeed.
  if (countsUseHere(item, { native: isNative, shared })) {
    markCatalogItemUsed(NtApi, kind, item, targetDate).catch(() => {});
  }
}

/** Add a "Quick Calories" entry to the diary — a calorie-(plus-optional-
 *  macros)-only row that bypasses the food/portion flow. Used for
 *  Fitbit-style "I just want to log 200 kcal and move on" cases AND the
 *  MFP-style "kcal + the macros I know off the label" case (nomad64
 *  follow-up on #42). Shape: type='quick_calories', name (user-supplied
 *  or default), nutrition.{calories, proteins?, carbohydrates?, fat?}.
 *  Optional macros are omitted entirely when blank so daily totals
 *  aren't polluted with zero-filled phantoms. Renders as a dedicated row
 *  in the diary; multiple entries per meal can be either summed or shown
 *  separately per the `quickCaloriesDisplay` setting. */
export async function addQuickCalories({ kcal, name, meal, date, proteins, carbohydrates, fat } = {}) {
  const calories = Math.max(0, Math.round(Number(kcal) || 0));
  if (!calories) throw new Error('Quick Calories requires a positive kcal value.');
  const nutrition = { calories };
  // Optional macros — only include when a positive numeric value was supplied.
  // Round to 1 decimal place to match the rest of the diary's macro storage.
  const _opt = v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null;
  };
  const p = _opt(proteins),       c = _opt(carbohydrates), f = _opt(fat);
  if (p != null) nutrition.proteins      = p;
  if (c != null) nutrition.carbohydrates = c;
  if (f != null) nutrition.fat           = f;
  const item = {
    type: 'quick_calories',
    name: (typeof name === 'string' && name.trim()) ? name.trim().slice(0, 60) : 'Quick Calories',
    nutrition,
    // No portion/unit/quantity — render branch skips the portion line for this type.
    // Diary totals sum item.nutrition.* regardless of type, so macros flow through
    // to daily/weekly summaries + the existing macro ring without any extra wiring.
  };
  return addDiaryItem(item, meal, date);
}

// NOTE: removeDiaryItem / updateDiaryItem / splitRecipeItem /
// removeSplitChild / updateSplitChild all operate on a positional
// array index from the rendered cached view. Issue #81's refactor
// uses _refetchAndSave for append/set paths, but these index-based
// paths intentionally stay on the cached entry: refetching first
// could shift items in the array (another device added/removed
// items) and cause the deletion / update to land on the WRONG
// item. The residual race is that a concurrent write from another
// device can still get wiped by these paths' full-row PUT. A
// proper fix requires stable per-item identifiers; tracked for a
// follow-up commit.
/**
 * #207: mark or unmark the given date as fully logged. Updates the
 * currentEntry optimistically when it matches the affected date so the
 * checkmark reflects instantly; the underlying API call runs in the
 * background and reconciles the timestamp on success.
 *
 * NtApi.setDiaryCompletion routes correctly across all three transports
 * (server-cookie, native server-mode Bearer, cached local-first) so the
 * caller doesn't need to know which mode is active.
 */
export async function setDayCompletion(dateStr, completed) {
  if (!dateStr) return null;
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  const optimisticTs = completed ? new Date().toISOString() : null;
  if (entry && entry.date === dateStr) {
    currentEntry.set({ ...entry, completed_at: optimisticTs });
  }
  try {
    const result = await NtApi.setDiaryCompletion(dateStr, !!completed);
    let latest = null;
    currentEntry.subscribe(v => latest = v)();
    if (latest && latest.date === dateStr) {
      currentEntry.set({ ...latest, completed_at: result?.completed_at ?? optimisticTs });
    }
    return result?.completed_at ?? optimisticTs;
  } catch (e) {
    // Roll back the optimistic flip so the UI reflects reality.
    let latest = null;
    currentEntry.subscribe(v => latest = v)();
    if (latest && latest.date === dateStr) {
      currentEntry.set({ ...latest, completed_at: entry?.completed_at ?? null });
    }
    throw e;
  }
}

/**
 * #207 (per-meal companion): mark or unmark a single meal slot on the
 * viewed date. Optimistic flip on currentEntry.completed_meals so the
 * meal-card check reflects instantly. Rolls back on API failure so the
 * UI stays honest.
 */
export async function setMealCompletion(dateStr, slot, completed) {
  if (!dateStr || !Number.isInteger(slot)) return null;
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  const prior = Array.isArray(entry?.completed_meals) ? entry.completed_meals : [];
  const optimistic = (() => {
    const s = new Set(prior);
    if (completed) s.add(slot); else s.delete(slot);
    return Array.from(s).sort((a, b) => a - b);
  })();
  if (entry && entry.date === dateStr) {
    currentEntry.set({ ...entry, completed_meals: optimistic });
  }
  try {
    const result = await NtApi.setDiaryMealCompletion(dateStr, slot, !!completed);
    let latest = null;
    currentEntry.subscribe(v => latest = v)();
    if (latest && latest.date === dateStr) {
      currentEntry.set({ ...latest, completed_meals: Array.isArray(result?.completed_meals) ? result.completed_meals : optimistic });
    }
    return result?.completed_meals ?? optimistic;
  } catch (e) {
    let latest = null;
    currentEntry.subscribe(v => latest = v)();
    if (latest && latest.date === dateStr) {
      currentEntry.set({ ...latest, completed_meals: prior });
    }
    throw e;
  }
}

export async function removeDiaryItem(index) {
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  if (!entry) return;
  const removed = entry.items?.[index];
  const prior = entry._pendingDeletions || { items: [], water: [] };
  const updated = {
    ...entry,
    items: entry.items.filter((_, i) => i !== index),
    _pendingDeletions: {
      items: removed?.uuid ? [...(prior.items || []), removed.uuid] : (prior.items || []),
      water: prior.water || [],
    },
  };
  currentEntry.set(await _save(updated, []));
}

export async function updateDiaryItem(index, changes) {
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  if (!entry) return;
  const updated = {
    ...entry,
    items: entry.items.map((item, i) => i === index
      ? { ...item, ...changes, updatedAt: new Date().toISOString() }
      : item),
  };
  currentEntry.set(await _save(updated, []));
}

/**
 * Trace's edit_diary_entry and delete_diary_entry: change or remove one item
 * on any day, found by its uuid. Unlike the index-based helpers above these
 * read the day again first (_refetchAndSave: from the server, or this
 * device's own copy when offline or on Android), which is safe here because
 * the uuid still finds the right item when another device has added or
 * removed others since.
 */
async function _changeItemByUuid(date, uuid, change) {
  if (!uuid) return { error: 'entry_id required' };
  let result = null;
  await _refetchAndSave(date, (entry) => {
    const items = entry.items || [];
    const i = items.findIndex(it => it?.uuid === uuid);
    if (i < 0) { result = { error: 'No entry with that entry_id on that day. Read the day again with get_diary.' }; return null; }
    const changed = change(entry, items, i);
    result = changed.result;
    return changed.entry;
  });
  return result;
}

/** `patch(item)` returns { item } or { error }. Returns { before, after } or { error }. */
export function editDiaryItemByUuid(date, uuid, patch) {
  return _changeItemByUuid(date, uuid, (entry, items, i) => {
    const res = patch(items[i]);
    if (res?.error) return { result: { error: res.error }, entry: null };
    const after = { ...res.item, updatedAt: new Date().toISOString() };
    return {
      result: { before: items[i], after },
      entry: { ...entry, items: items.map((it, j) => j === i ? after : it) },
    };
  });
}

/** Returns { removed } or { error }. */
export function deleteDiaryItemByUuid(date, uuid) {
  return _changeItemByUuid(date, uuid, (entry, items, i) => {
    // Named in deleted_uuids, as removeDiaryItem does: an item only left out
    // of the list is kept by the server's merge.
    const prior = entry._pendingDeletions || { items: [], water: [] };
    return {
      result: { removed: items[i] },
      entry: {
        ...entry,
        items: items.filter((_, j) => j !== i),
        _pendingDeletions: { items: [...(prior.items || []), uuid], water: prior.water || [] },
      },
    };
  });
}

/**
 * Split a single recipe diary item into its constituent ingredients while
 * preserving the recipe identity. The recipe row stays as a single line in
 * the diary (with its name + image) but gets a `_splitItems` array of
 * scaled children that the UI renders expandable underneath. Removing a
 * child decrements the parent's totals; removing the last child collapses
 * the parent back to a regular un-split entry.
 *
 * Mirrors Cronometer's "Explode Recipe" but keeps the parent visible —
 * users still see "Chicken Stir Fry" with its picture, and can drill in
 * via a chevron when they want to drop one ingredient. The saved recipe
 * in the library is untouched.
 *
 * Sources for ingredients (in priority order):
 *   1. The diary item's own `items[]` array — recipes added via Foods.svelte
 *      spread the meal/recipe row in, so each diary item already carries
 *      the full ingredient list.
 *   2. Fallback: fetch the recipe by `food_server_id` (or `id`) via NtApi.
 *
 * Scale factor: (item portion × item quantity) / (recipe portion × recipe
 * quantity). Logging 1.5 servings of a recipe produces 1.5x of every
 * ingredient.
 */
export async function splitRecipeItem(index) {
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  if (!entry || !Array.isArray(entry.items) || index < 0 || index >= entry.items.length) return false;

  const item = entry.items[index];
  // Already split — no-op. Avoids accidentally re-scaling.
  if (Array.isArray(item._splitItems) && item._splitItems.length > 0) return false;

  let recipe = item;
  if (!Array.isArray(item.items) || item.items.length === 0) {
    // getMeal takes this device's ids: the server's on the web, the
    // phone's own in the Android app (lib/item-source.js).
    const ref = itemSourceRef(item, { native: isNative });
    let recipeId = ref?.localId ?? null;
    if (ref?.serverId != null) {
      recipeId = isNative
        ? await import('../lib/db-native.js').then(m => m.dbFindLocalId('meals', ref.serverId)).catch(() => null)
        : ref.serverId;
    }
    if (typeof recipeId !== 'number') return false;
    try { recipe = await NtApi.getMeal(recipeId); }
    catch { return false; }
  }
  if (!Array.isArray(recipe.items) || recipe.items.length === 0) return false;

  const itemMass = (item.portion || 100) * (item.quantity || 1);
  // Derive the recipe's true total mass from the sum of its ingredients.
  // recipe.portion is unreliable for scale math because users can hand-edit
  // it after auto-fill (e.g., overwriting the 2299g auto-sum with a 300g
  // per-serving value). The ingredient totals are what they actually are.
  let ingredientsMass = 0;
  for (const ing of recipe.items) {
    const p = parseFloat(ing.portion);
    const q = parseFloat(ing.quantity);
    if (!Number.isFinite(p) || p <= 0) continue;
    ingredientsMass += p * (Number.isFinite(q) && q > 0 ? q : 1);
  }
  const recipeMass = ingredientsMass > 0
    ? ingredientsMass
    : (recipe.portion || 100) * (recipe.quantity || 1);
  const scale = recipeMass > 0 ? itemMass / recipeMass : 1;

  const now  = new Date().toISOString();
  // Bake the scale factor into portion + nutrition rather than into quantity.
  // The display math works out the same either way (portion × quantity ×
  // nutrition_per_unit), but storing scale-as-quantity (e.g. 454g × 0.13 =
  // 59.245g logged) means the edit sheet shows "Serving Size: 454, # Servings:
  // 0.13049151805132667" — opaque. With scale-as-portion the child carries
  // the scaled gram-equivalent as portion, quantity=1, nutrition pre-scaled.
  // Editing presents clean numbers and behaves like any other diary item.
  //
  // Portion rounded to 1 decimal (min 0.1) for readability — meat / pasta /
  // sauce in typical 50-500g amounts read like whole numbers, while tiny
  // ingredients (saffron 0.7g, vanilla 0.3g) keep their precision. Nutrition
  // is rebalanced from the rounded portion so per-gram density stays
  // accurate.
  const _round1 = v => Math.round(v * 10) / 10;
  // Each ingredient's food by its server id (#277): food_server_id on one
  // saved from the diary, server_id on one saved in the Android app (null:
  // not on the server yet), else its id (saved in the browser), the same
  // rule as log_meal (server/lib/mcp/tools/log-meal.js).
  const install = isNative ? await import('../lib/db-native.js').then(m => m.dbInstallId()).catch(() => null) : null;
  const splitItems = recipe.items.map(ing => {
    const food_server_id = (typeof ing.food_server_id === 'number' || ing.food_server_id === null)
      ? ing.food_server_id
      : ('server_id' in ing)
        ? (ing.server_id ?? null)
        : (typeof ing.id === 'number' ? ing.id : null);
    // Not on the server yet: which phone's id `id` is. One it says already
    // stays; one in the phone's own shape (server_id null) is this phone's,
    // as addDiaryItem has it; one saved from the diary stays untagged.
    const food_device = food_server_id === null && typeof ing.id === 'number'
      ? (ing.food_device || ('server_id' in ing && !('food_server_id' in ing) ? install : null) || undefined)
      : undefined;
    const origPortion  = parseFloat(ing.portion)  || 100;
    const origQuantity = parseFloat(ing.quantity) || 1;
    const exactScaledMass = origPortion * origQuantity * scale;
    const newPortion = Math.max(0.1, _round1(exactScaledMass));
    // Nutrition was stored per (origPortion × origQuantity) of the
    // ingredient. We want it per newPortion (with quantity=1), so the
    // multiplier is newPortion / (origPortion × origQuantity).
    const nutritionFactor = newPortion / (origPortion * origQuantity);
    let scaledNutrition = ing.nutrition;
    if (ing.nutrition && typeof ing.nutrition === 'object') {
      scaledNutrition = Object.fromEntries(
        Object.entries(ing.nutrition).map(([k, v]) => [k, (parseFloat(v) || 0) * nutritionFactor])
      );
    }
    const { food_device: _fd, ...ingRest } = ing;
    return {
      ...ingRest,
      portion: newPortion,
      quantity: 1,
      nutrition: scaledNutrition,
      addedAt: now,
      food_server_id,
      ...(food_device ? { food_device } : {}),
    };
  });

  // An edit of the item: its own time, so the server's merge keeps it
  // over an older copy (server/lib/diary-merge.js).
  const updated = {
    ...entry,
    items: entry.items.map((it, i) => i === index ? { ...item, _splitItems: splitItems, updatedAt: now } : it),
  };
  currentEntry.set(await _save(updated, []));
  return true;
}

/**
 * Remove a single ingredient from a split recipe parent. Updates the
 * parent's `_splitItems` array (and the parent's nutrition recomputes
 * automatically via Nutrition.calculate). If the removal empties the
 * children array, the entire parent is removed from the diary — the user
 * has effectively dropped the whole recipe.
 */
export async function removeSplitChild(parentIndex, childIndex) {
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  if (!entry || !Array.isArray(entry.items) || parentIndex < 0 || parentIndex >= entry.items.length) return;

  const parent = entry.items[parentIndex];
  if (!Array.isArray(parent._splitItems) || childIndex < 0 || childIndex >= parent._splitItems.length) return;

  const remaining = parent._splitItems.filter((_, i) => i !== childIndex);
  let newItems;
  if (remaining.length === 0) {
    newItems = entry.items.filter((_, i) => i !== parentIndex);
  } else {
    newItems = entry.items.map((it, i) =>
      i === parentIndex ? { ...parent, _splitItems: remaining, updatedAt: new Date().toISOString() } : it
    );
  }
  currentEntry.set(await _save({ ...entry, items: newItems }, []));
}

/**
 * Update one ingredient inside a split recipe parent. Used when the user
 * tweaks a child's quantity / portion — keeps the parent intact, only
 * the child changes.
 */
export async function updateSplitChild(parentIndex, childIndex, changes) {
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  if (!entry || !Array.isArray(entry.items) || parentIndex < 0 || parentIndex >= entry.items.length) return;

  const parent = entry.items[parentIndex];
  if (!Array.isArray(parent._splitItems) || childIndex < 0 || childIndex >= parent._splitItems.length) return;

  const newChildren = parent._splitItems.map((c, i) =>
    i === childIndex ? { ...c, ...changes } : c
  );
  const newItems = entry.items.map((it, i) =>
    i === parentIndex ? { ...parent, _splitItems: newChildren, updatedAt: new Date().toISOString() } : it
  );
  currentEntry.set(await _save({ ...entry, items: newItems }, []));
}

export async function copyMealItems(fromMealIdx, toMealIdx) {
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!viewDate) return 0;
  let copiedCount = 0;
  await _refetchAndSave(viewDate, (entry) => {
    const src = (entry.items || []).filter(it => Number(it.meal ?? 0) === Number(fromMealIdx));
    if (!src.length) { copiedCount = 0; return null; }
    copiedCount = src.length;
    const now = new Date().toISOString();
    // Fresh uuid on every copy — see copyMealToDate for the full write-up.
    // Without this the same-day copy showed as duplicated items in local
    // UI while the server-side merge deduped by uuid.
    const copies = src.map(it => ({ ...it, uuid: _newUuid(), meal: Number(toMealIdx), addedAt: now }));
    return { ...entry, items: [...(entry.items || []), ...copies] };
  });
  return copiedCount;
}

export async function moveMealItems(fromMealIdx, toMealIdx) {
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!viewDate) return 0;
  let movedCount = 0;
  await _refetchAndSave(viewDate, (entry) => {
    let count = 0;
    const items = (entry.items || []).map(it => {
      if (Number(it.meal ?? 0) === Number(fromMealIdx)) {
        count++;
        return { ...it, meal: Number(toMealIdx), updatedAt: new Date().toISOString() };
      }
      return it;
    });
    if (!count) { movedCount = 0; return null; }
    movedCount = count;
    return { ...entry, items };
  });
  return movedCount;
}

export async function clearMealItems(mealIdx) {
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!viewDate) return 0;
  let removedCount = 0;
  await _refetchAndSave(viewDate, (entry) => {
    const before = entry.items?.length || 0;
    const kept    = (entry.items || []).filter(it => Number(it.meal ?? 0) !== Number(mealIdx));
    const removed = (entry.items || []).filter(it => Number(it.meal ?? 0) === Number(mealIdx));
    if (kept.length === before) { removedCount = 0; return null; }
    removedCount = before - kept.length;
    // Option C tombstones: server preserves any item not in the payload
    // AND not in deleted_uuids, so a filtered-only clear was a no-op on
    // the server side (#169). Emit a uuid tombstone for every removed
    // item that has one; items without a uuid predate Option C and get
    // dropped by omission alone (safe because the server still bases its
    // "seen" set on uuid — non-uuid items were already best-effort).
    const prior = entry._pendingDeletions || { items: [], water: [] };
    const newTombstones = removed.map(it => it?.uuid).filter(Boolean);
    return {
      ...entry,
      items: kept,
      _pendingDeletions: {
        items: [...(prior.items || []), ...newTombstones],
        water: prior.water || [],
      },
    };
  });
  return removedCount;
}

export async function copyMealToDate(fromMealIdx, targetDate, targetMealIdx) {
  // Source mealItems read from the CURRENTLY-VIEWED date's freshest server
  // state, target date gets its own refetch + append. Both sides use
  // _refetchAndSave for consistent stale-cache-race protection (#81).
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!viewDate) return 0;

  const srcEntry = _fromApi(await NtApi.getDiaryDate(viewDate));
  if (!srcEntry) return 0;
  const src = (srcEntry.items || []).filter(it => Number(it.meal ?? 0) === Number(fromMealIdx));
  if (!src.length) return 0;
  const now = new Date().toISOString();
  // Fresh uuid on every copy: a "copy" is a NEW diary item, not a
  // moved one. Reusing the source uuid meant a same-day copy (e.g.
  // breakfast → breakfast) showed as duplicate items in the local
  // UI (the wholesale local save appended both), while the server's
  // Option C merge deduped by uuid so the two views drifted until
  // the next reload. Also affected same-day cross-meal copies.
  const copies = src.map(it => ({ ...it, uuid: _newUuid(), meal: Number(targetMealIdx), addedAt: now }));

  await _refetchAndSave(targetDate, (target) => ({
    ...target,
    items: [...(target.items || []), ...copies],
  }));
  return src.length;
}

/**
 * #283: copy the given diary items to each of `dates`, into meal `meal` (null
 * keeps each item's own meal). Each copy is what Copy makes of one item
 * (see copyOfDiaryItem); `items` is read once, so a copy landing on the day
 * it came from is never copied again. One save per day: offline it queues
 * like any diary change. Returns copyToDays' { copied, failed, items }.
 */
export async function copyItemsToDates(items, dates, meal) {
  const src = (items || []).filter(Boolean);
  if (!src.length) return { copied: [], failed: [], items: 0, nothing: true };
  return copyToDays(dates, async (date) => {
    const now = new Date().toISOString();
    const copies = src.map(it => copyOfDiaryItem(it, meal, { uuid: _newUuid(), now }));
    await _refetchAndSave(date, (target) => ({
      ...target,
      items: [...(target.items || []), ...copies],
    }));
    return copies.length;
  });
}

/**
 * #283: copyMealToDate for several days. The meal is read once from the
 * viewed day, so copying it onto that same day doesn't grow what the next
 * days get. Returns copyToDays' { copied, failed, items, nothing }.
 */
export async function copyMealToDates(fromMealIdx, dates, targetMealIdx) {
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!viewDate) return { copied: [], failed: [], items: 0, nothing: true };
  const srcEntry = _fromApi(await NtApi.getDiaryDate(viewDate));
  const src = (srcEntry?.items || []).filter(it => Number(it.meal ?? 0) === Number(fromMealIdx));
  if (!src.length) return { copied: [], failed: [], items: 0, nothing: true };
  return copyToDays(dates, async (date) => {
    const now = new Date().toISOString();
    // Fresh uuid on every copy, as copyMealToDate explains.
    const copies = src.map(it => ({ ...it, uuid: _newUuid(), meal: Number(targetMealIdx), addedAt: now }));
    await _refetchAndSave(date, (target) => ({
      ...target,
      items: [...(target.items || []), ...copies],
    }));
    return copies.length;
  });
}

/**
 * #283: move the items at `indices` (the viewed day's rows) to meal `toMeal`,
 * the way Move to Meal moves one. Returns how many moved (items already in
 * that meal stay put and aren't counted).
 */
export async function moveDiaryItemsToMeal(indices, toMeal) {
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  if (!entry) return 0;
  const { items, moved } = moveItemsToMeal(entry.items, indices, toMeal, new Date().toISOString());
  if (!moved) return 0;
  currentEntry.set(await _save({ ...entry, items }, []));
  return moved;
}

// The same logged row: what it is, how much, and when it was added (for rows
// with no uuid to tell them apart, #267).
function _sameRow(a, b) {
  if (!a || !b) return false;
  if (a.uuid && b.uuid) return a.uuid === b.uuid;
  return a.name === b.name && a.addedAt === b.addedAt && Number(a.meal ?? 0) === Number(b.meal ?? 0)
    && String(a.quantity ?? '') === String(b.quantity ?? '') && String(a.portion ?? '') === String(b.portion ?? '');
}

/**
 * #267: move the items at `indices` (rows of the viewed day) to meal `toMeal`
 * on another day. Safe order: the items are written to the other day first,
 * and only once that save has gone through (or is queued, offline) are they
 * removed from this day. If the write fails nothing is removed. If removing
 * them here fails, the copies on the other day are taken back out; if that
 * fails too, or it can't be told whether they left here, they are left on
 * both days (never on neither), and the result says so.
 * The moved items get new uuids there (the day's merge is per day, so this
 * is a copy there plus a delete here, the two steps every transport already
 * has); everything else about them stays.
 * Returns { moved, status: 'ok' | 'failed' | 'both', error }.
 */
export async function moveDiaryItemsToDate(indices, targetDate, toMeal) {
  let entry = null;
  currentEntry.subscribe(v => entry = v)();
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!entry || !targetDate || entry.date !== viewDate) return { moved: 0, status: 'failed', error: null };
  if (targetDate === viewDate) {
    const moved = await moveDiaryItemsToMeal(indices, toMeal);
    return { moved, status: 'ok', error: null };
  }
  const pick = new Set(indices);
  const src = (entry.items || []).filter((_, i) => pick.has(i));
  if (!src.length) return { moved: 0, status: 'ok', error: null };
  const now = new Date().toISOString();
  const placed = src.map(it => ({ ...it, uuid: _newUuid(), meal: Number(toMeal), updatedAt: now }));
  const placedUuids = new Set(placed.map(it => it.uuid));

  // 1. The other day first. Nothing has been removed if this throws.
  try {
    await _refetchAndSave(targetDate, (target) => ({
      ...target,
      items: [...(target.items || []), ...placed],
    }));
  } catch (error) {
    return { moved: 0, status: 'failed', error };
  }

  // 2. Then out of this day, the way Delete takes them out (uuid tombstones).
  // By uuid on the day as it is now (the rows shown may be older than what
  // another device saved since), when each uuid names exactly one row there.
  // Otherwise (an item from before uuids, or two rows sharing one) by row,
  // then checked: the server keeps a row it isn't told to delete.
  try {
    const tomb = src.map(it => it?.uuid).filter(Boolean);
    let byUuid = tomb.length === src.length;
    if (byUuid) {
      const gone = new Set(tomb);
      const saved = await _refetchAndSave(viewDate, (day) => {
        const rows = (day.items || []).filter(it => gone.has(it?.uuid));
        if (rows.length !== gone.size) { byUuid = false; return null; }
        const prior = day._pendingDeletions || { items: [], water: [] };
        return {
          ...day,
          items: (day.items || []).filter(it => !gone.has(it?.uuid)),
          _pendingDeletions: { items: [...(prior.items || []), ...tomb], water: prior.water || [] },
        };
      });
      if (byUuid && !saved) byUuid = false;
    }
    if (!byUuid) {
      // A uuid two rows share is not sent: it would delete the one not moved.
      const count = new Map();
      for (const it of entry.items || []) if (it?.uuid) count.set(it.uuid, (count.get(it.uuid) || 0) + 1);
      const own = tomb.filter(u => count.get(u) === 1);
      const prior = entry._pendingDeletions || { items: [], water: [] };
      const saved = await _save({
        ...entry,
        items: (entry.items || []).filter((_, i) => !pick.has(i)),
        _pendingDeletions: { items: [...(prior.items || []), ...own], water: prior.water || [] },
      }, []);
      currentEntry.set(saved);
      const left = (saved?.items || []).filter(it => src.some(s => _sameRow(s, it)));
      if (left.length) return { moved: 0, status: 'both', error: null };
    }
    return { moved: src.length, status: 'ok', error: null };
  } catch (error) {
    // 3. The save here failed. If it went through after all (the answer was
    // lost), the move is done. If it can't be told, both days keep them:
    // a duplicate the user is told about, never a lost item.
    const srcUuids = src.map(it => it?.uuid).filter(Boolean);
    let stillHere = null;
    try {
      const fresh = _fromApi(await NtApi.getDiaryDate(viewDate));
      const have = new Set((fresh?.items || []).map(it => it?.uuid));
      if (srcUuids.length) stillHere = srcUuids.some(u => have.has(u));
    } catch { /* can't tell */ }
    if (stillHere === false) {
      await loadEntry(viewDate).catch(() => {});
      return { moved: src.length, status: 'ok', error: null };
    }
    if (stillHere !== true) return { moved: 0, status: 'both', error };
    // Still here: take them back out of the other day.
    try {
      await _refetchAndSave(targetDate, (target) => {
        const prior = target._pendingDeletions || { items: [], water: [] };
        return {
          ...target,
          items: (target.items || []).filter(it => !placedUuids.has(it?.uuid)),
          _pendingDeletions: { items: [...(prior.items || []), ...placedUuids], water: prior.water || [] },
        };
      });
      return { moved: 0, status: 'failed', error };
    } catch {
      return { moved: 0, status: 'both', error };
    }
  }
}

export async function addWaterLog(amountMl, date) {
  const todayStr = () => new Date().toLocaleDateString('sv-SE');
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  const targetDate = date || viewDate || todayStr();

  const use24 = regionalSetting('timeFormat', '12h') === '24h';
  const log = {
    uuid: _newUuid(),
    amount: Math.round(amountMl),
    time: new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: !use24 }),
  };

  await _refetchAndSave(targetDate, (entry) => ({
    ...entry,
    water: [...(entry.water || []), log],
  }));
}

export async function saveDiaryNote(notes) {
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!viewDate) return;
  const trimmed = (notes || '').replace(/\s+$/g, '');
  await _refetchAndSave(viewDate, (entry) => {
    if ((entry.notes || '') === trimmed) return null;
    return { ...entry, notes: trimmed };
  });
}

export async function saveBodyStats(stats) {
  let viewDate = null;
  currentDate.subscribe(v => viewDate = v)();
  if (!viewDate) return;
  await _refetchAndSave(viewDate, (entry) => ({
    ...entry,
    bodyStats: { ...entry.bodyStats, ...stats },
  }));
}

export function prevDay() {
  let d = null;
  currentDate.subscribe(v => d = v)();
  const dt = new Date(d + 'T12:00:00');
  dt.setDate(dt.getDate() - 1);
  loadEntry(localDateStr(dt));
}

export function nextDay() {
  let d = null;
  currentDate.subscribe(v => d = v)();
  const dt = new Date(d + 'T12:00:00');
  dt.setDate(dt.getDate() + 1);
  loadEntry(localDateStr(dt));
}
