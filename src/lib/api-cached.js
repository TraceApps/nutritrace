/**
 * api-cached.js — LOCAL-FIRST API layer for native server-connected mode.
 *
 * ALL reads come from local SQLite (instant, works offline).
 * ALL writes go to local SQLite first (with sync_status='pending'),
 * then attempt server write. If server fails, sync engine pushes later.
 *
 * The sync engine (sync.js) handles background data synchronization.
 * This module never blocks on server calls for reads.
 */

import {
  dbGetFoods, dbGetFood, dbCreateFood, dbUpdateFood, dbDeleteFood, dbCopyFood, dbBumpFoodUsage,
  dbGetMeals, dbGetMeal, dbCreateMeal, dbUpdateMeal, dbDeleteMeal, dbCopyMeal, dbBumpMealUsage,
  dbGetDiaryDate, dbSaveDiaryDate, dbGetAllDiary, dbSetDiaryCompletion, dbSetMealCompletion,
  dbQueueCompletionOp,
} from './db-native.js';
import {
  getServerUrl,
  getAuthToken,
  resolveAssetUrl,
  restoreCachedAssetUrl,
  apiUrl,
} from './platform.js';
import { schedulePush, flushCompletionOps } from './sync.js';
import { cleanCategories, storedCategories, foodCategoryFields } from './categories.js';
import { serverMediaSource } from './server-media.js';

function _headers() {
  const h = { 'Content-Type': 'application/json' };
  const token = getAuthToken();
  if (token) h['Authorization'] = `Bearer ${token}`;
  return h;
}

async function _serverFetch(method, path, body, timeoutMs = 3000) {
  const res = await fetch(apiUrl(path), {
    method,
    headers: _headers(),
    credentials: 'include',
    cache: 'no-store',
    body: body != null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`API error ${res.status}`);
  return res.json();
}

// The server answered (gone, not allowed, ...): that is the answer. Only a
// server that can't be reached copies this phone's own row of that number,
// which is a different food.
const _answered = e => /^API error \d+/.test(String(e?.message || ''));

// Field mapping helpers
//
// _fromApi resolves img_url through resolveAssetUrl so the device can show
// a locally-cached copy when offline. That resolved URL (a Capacitor
// `https://localhost/_capacitor_file_/...image_cache/...` path, or a
// proxy URL) MUST be stripped back to the original server-relative path
// before _toApi persists the food/meal — otherwise the cached path lands
// on the server and breaks display on PWA + other devices that don't
// share this device's filesystem. Mirrors what _stripCachedPaths does for
// diary item snapshots in stores/diary.js.
function _stripResolvedImgUrl(url) {
  if (!url) return url;
  // The app's own path for a plain-HTTP server's picture (lib/server-media.js).
  url = serverMediaSource(url);
  // Full server-host URL → strip back to relative /uploads/... path. The
  // native client's resolveAssetUrl prepends `<serverUrl>` to relative
  // upload paths for display; without this strip, the full URL gets written
  // back to the foods table on save, and then the (pre-removal) boot-time
  // image-localizer loop on the server would re-download from itself on
  // every restart, giving the row a fresh filename and orphaning every
  // diary snapshot that still pointed at the previous name.
  try {
    const idx = url.indexOf('/uploads/');
    if (url.startsWith('http') && idx >= 0) {
      return url.slice(idx);
    }
  } catch {}
  // Capacitor cache filenames are hashes and cannot be converted back by
  // inspecting their basename. Recover the exact source from the cache map.
  if (url.includes('_capacitor_file_') || url.includes('/image_cache/')) {
    return restoreCachedAssetUrl(url) || '';
  }
  // Proxy URL (`/api/proxy?url=https://...`) → restore the inner URL.
  if (url.includes('/api/proxy?url=')) {
    try {
      const inner = new URL(url, 'https://x').searchParams.get('url');
      if (inner) return inner;
    } catch {}
  }
  return url;
}

// Send a change to the server now, for a row the server already has.
// A row that hasn't been pushed yet has no server id, and its local id
// means nothing there (it used to be sent anyway, and could edit or delete
// a different row of the same account): the sync push carries it instead.
// A save sent straight to the server says which fields it changed (this
// change, made now: db-native.js _afterEdit), so it leaves the rest as they
// are there: an edit made elsewhere that hasn't reached this phone yet
// stays. Changes made here earlier and not sent yet go with the next push,
// each with its own time. One that can't say goes whole, as before.
function _withChanges(table, local, body) {
  const { _changed, ...rest } = body || {};
  return local && Array.isArray(local._changed) ? { ...rest, changed_fields: local._changed } : rest;
}

function _sendOrQueue(serverId, method, path, body) {
  if (!serverId) { schedulePush(); return; }
  _serverFetch(method, path(serverId), body).catch(() => schedulePush());
}

function _foodFromApi(row) {
  if (!row) return null;
  const { img_url, category, ...rest } = row;
  return { ...rest, imgUrl: resolveAssetUrl(img_url) || '', categories: storedCategories(row) };
}

function _foodToApi(food) {
  const { imgUrl, img_url, categories, category, ...rest } = food;
  return {
    ...rest,
    img_url: _stripResolvedImgUrl(imgUrl || img_url) || null,
    ...foodCategoryFields({ categories, category }),
  };
}

function _mealFromApi(row) {
  if (!row) return null;
  const { img_url, ...rest } = row;
  return { ...rest, imgUrl: resolveAssetUrl(img_url) || '', categories: storedCategories(row) };
}

// An ingredient's picture as the meal keeps it. The meal editor copies the
// whole food into the row, its picture as the screen showed it: the
// phone's offline copy, this server's full address, or the app's own path
// for a plain-HTTP server. Those go back to the picture's own address, as
// the meal's own picture does (_stripResolvedImgUrl). Any other address is
// kept: an ingredient brought from CookTrace is stored with CookTrace's
// own http://.../uploads/... address, never shown-and-copied, and must
// not be read as this server's.
function _itemImg(url) {
  if (!url || typeof url !== 'string') return url;
  url = serverMediaSource(url);
  if (url.includes('_capacitor_file_') || url.includes('/image_cache/')) return restoreCachedAssetUrl(url) || '';
  const server = getServerUrl();
  if (server && url.startsWith(server + '/uploads/')) return url.slice(server.length);
  return url;
}

function _mealToApi(meal) {
  const { imgUrl, img_url, ...rest } = meal;
  if (Array.isArray(rest.items)) rest.items = rest.items.map(i => (i && i.imgUrl ? { ...i, imgUrl: _itemImg(i.imgUrl) } : i));
  return { ...rest, img_url: _stripResolvedImgUrl(imgUrl || img_url) || null, ...('categories' in meal ? { categories: cleanCategories(meal.categories) } : {}) };
}

export const NtApiCached = {

  // ── Foods — always local-first ────────────────────────────────────────

  async getFoods() {
    return (await dbGetFoods().catch(() => [])).map(_foodFromApi);
  },

  async getGroupFoods() {
    // Group foods (shared by other users) — must come from server
    try {
      return (await _serverFetch('GET', '/api/foods?group=1')).map(_foodFromApi);
    } catch {
      return [];
    }
  },

  async getFood(id) {
    const local = await dbGetFood(id).catch(() => null);
    return _foodFromApi(local);
  },

  async createFood(data) {
    const local = await dbCreateFood(_foodToApi(data));
    // Route the server write exclusively through the sync engine. Previous
    // implementation also fired an inline POST /api/foods in parallel — the
    // race between that inline POST and a sync engine push (which can tick
    // any time on visibility change, the 30s timer, or a prior debounced
    // schedulePush) caused server-side duplicates when both paths inserted
    // the same row. The local row is pending; schedulePush debounces +
    // fires pushChanges, which is the single, idempotent server-write path.
    // Fixes #32.
    schedulePush();
    return _foodFromApi(local);
  },

  async updateFood(id, data) {
    const local = await dbUpdateFood(id, _foodToApi(data));
    // Try server in background
    _sendOrQueue(local?.server_id, 'PUT', sid => `/api/foods/${sid}`, _withChanges('foods', local, _foodToApi(data)));
    const { _changed, ...row } = local || {};
    return local ? _foodFromApi(row) : _foodFromApi(local);
  },

  async deleteFood(id) {
    await dbDeleteFood(id);
    const food = await dbGetFood(id).catch(() => null);
    _sendOrQueue(food?.server_id, 'DELETE', sid => `/api/foods/${sid}`);
    return { ok: true };
  },

  async shareFood(id, visibility, user_ids) {
    try { return await _serverFetch('PATCH', `/api/foods/${id}/share`, { visibility, user_ids }); }
    catch { return { ok: true }; }
  },

  async copyFood(id) {
    try {
      const r = await _serverFetch('POST', `/api/foods/${id}/copy`, {});
      return _foodFromApi(r);
    } catch (e) {
      if (_answered(e)) throw e;
      return _foodFromApi(await dbCopyFood(id));
    }
  },

  // Local-first usage bump — keeps sort order responsive offline; the
  // server-side counter catches up on next sync via /:id/used.
  async markFoodUsed(id, date) {
    const food = await dbGetFood(id).catch(() => null);
    await dbBumpFoodUsage(id, date);
    // Not pushed yet: the push carries the count with the food.
    if (food?.server_id) _serverFetch('POST', `/api/foods/${food.server_id}/used`, { date }).catch(() => schedulePush());
    return { ok: true };
  },

  // ── Meals & Recipes — always local-first ──────────────────────────────

  async getMeals() {
    return (await dbGetMeals(false).catch(() => [])).map(_mealFromApi);
  },

  async getGroupMeals() {
    try { return (await _serverFetch('GET', '/api/meals?group=1')).map(_mealFromApi); }
    catch { return []; }
  },

  async getRecipes() {
    return (await dbGetMeals(true).catch(() => [])).map(_mealFromApi);
  },

  async getGroupRecipes() {
    try { return (await _serverFetch('GET', '/api/meals?recipes=1&group=1')).map(_mealFromApi); }
    catch { return []; }
  },

  async getMeal(id) {
    return _mealFromApi(await dbGetMeal(id).catch(() => null));
  },

  async createMeal(data) {
    const local = await dbCreateMeal(_mealToApi(data));
    // Sync-engine-only server write — same race that bit createFood (#32)
    // applies to createMeal verbatim, with the same fix.
    schedulePush();
    return _mealFromApi(local);
  },

  async updateMeal(id, data) {
    const local = await dbUpdateMeal(id, _mealToApi(data));
    _sendOrQueue(local?.server_id, 'PUT', sid => `/api/meals/${sid}`, _withChanges('meals', local, _mealToApi(data)));
    const { _changed, ...row } = local || {};
    return local ? _mealFromApi(row) : _mealFromApi(local);
  },

  async deleteMeal(id) {
    const meal = await dbGetMeal(id).catch(() => null);
    await dbDeleteMeal(id);
    _sendOrQueue(meal?.server_id, 'DELETE', sid => `/api/meals/${sid}`);
    return { ok: true };
  },

  async shareMeal(id, visibility, user_ids) {
    try { return await _serverFetch('PATCH', `/api/meals/${id}/share`, { visibility, user_ids }); }
    catch { return { ok: true }; }
  },

  async copyMeal(id) {
    try { return _mealFromApi(await _serverFetch('POST', `/api/meals/${id}/copy`, {})); }
    catch (e) {
      if (_answered(e)) throw e;
      return _mealFromApi(await dbCopyMeal(id));
    }
  },

  async markMealUsed(id, date) {
    const meal = await dbGetMeal(id).catch(() => null);
    await dbBumpMealUsage(id, date);
    if (meal?.server_id) _serverFetch('POST', `/api/meals/${meal.server_id}/used`, { date }).catch(() => schedulePush());
    return { ok: true };
  },

  // ── Diary — always local-first ────────────────────────────────────────

  async getDiaryDate(date) {
    const local = await dbGetDiaryDate(date).catch(() => null);
    return local || { date, items: [], body_stats: {}, water: [] };
  },

  async saveDiaryDate(date, data) {
    const local = await dbSaveDiaryDate(date, data);
    // The day's note goes only when it was edited here, with when (the
    // newer note wins on the server); otherwise the server keeps its own,
    // which may be newer than the copy here. A server before sync_version
    // 2 clears a note a save leaves out, so it gets the note every time,
    // as it always did.
    const { notes: _n, notes_updated_at: _a, ...rest0 } = data || {};
    // The measurements this save changed (the diary store says; else this
    // change here): the server leaves the others as they are there.
    const rest = Array.isArray(rest0.body_stats_changed) || !Array.isArray(local?._stats_changed)
      ? rest0 : { ...rest0, body_stats_changed: local._stats_changed };
    const { serverKeepsNotes } = await import('./local-account.js');
    const keepsNotes = await serverKeepsNotes().catch(() => false);
    const body = (local?.notes_dirty || !keepsNotes)
      ? { ...rest, notes: local?.notes || '', notes_updated_at: local?.notes_updated_at, client_now: new Date().toISOString() }
      : rest;
    _serverFetch('PUT', `/api/diary/${date}`, body).catch(() => schedulePush());
    if (local) delete local._stats_changed;
    return local || await dbGetDiaryDate(date);
  },

  async getAllDiary() {
    return await dbGetAllDiary().catch(() => []);
  },

  // #207: local-first mark/unmark a day complete. The mark is queued and
  // sent through the one completion queue (sync.js flushCompletionOps), in
  // order; if it can't go now, the next sync sends it (the diary push
  // itself never carries marks, so an offline change used to be undone).
  // The server tags its copy (POST /api/diary/body-stats-units) and moves
  // those days forward, so the phone's copy follows at the next pull.
  async tagBodyStatUnits(weightUnit, lengthUnit) {
    return await _serverFetch('POST', '/api/diary/body-stats-units', { weight_unit: weightUnit, lengths_unit: lengthUnit }, 10000);
  },
  async setDiaryCompletion(date, completed) {
    const completedAt = await dbSetDiaryCompletion(date, !!completed);
    await dbQueueCompletionOp(date, null, !!completed);
    flushCompletionOps().catch(() => schedulePush());
    return { ok: true, date, completed_at: completedAt };
  },

  // #207 (per-meal): local-first mark/unmark a meal slot. Same shape.
  async setDiaryMealCompletion(date, slot, completed) {
    const arr = await dbSetMealCompletion(date, Number(slot), !!completed);
    await dbQueueCompletionOp(date, Number(slot), !!completed);
    flushCompletionOps().catch(() => schedulePush());
    return { ok: true, date, completed_meals: arr };
  },

  // ── Wellness ──────────────────────────────────────────────────────────
  //
  // Mirror the shape on _NtApiHttp + NtApiNative. Server-first with a
  // local fallback so the MET → kcal preview inside AddActivitySheet
  // works whether or not the server is reachable. Issue #162.
  async getLatestWellness(metric) {
    try {
      return await _serverFetch('GET', `/api/wellness/latest?metric=${encodeURIComponent(metric)}`);
    } catch {
      try {
        const { NtApiNative } = await import('./api-native.js');
        return await NtApiNative.getLatestWellness(metric);
      } catch {
        return null;
      }
    }
  },

  // ── Activity (server-only for now; no native cache yet) ───────────────

  async getActivity(date) {
    try { return await _serverFetch('GET', `/api/activity/${date}`); }
    catch { return []; }
  },
  async getActivitySum(date, policy = 'wearable_wins') {
    try { return await _serverFetch('GET', `/api/activity/sum/${date}?policy=${encodeURIComponent(policy)}`); }
    catch { return { manual: 0, wearable: 0, effective: 0, policy }; }
  },
  async getActivityRange(from, to) {
    try { return await _serverFetch('GET', `/api/activity?from=${from}&to=${to}`); }
    catch { return []; }
  },
  async createActivity(data)     { return _serverFetch('POST', '/api/activity', data); },
  async updateActivity(id, data) { return _serverFetch('PUT', `/api/activity/${id}`, data); },
  async deleteActivity(id)       { return _serverFetch('DELETE', `/api/activity/${id}`); },

  // ── Users (server-only) ───────────────────────────────────────────────

  async getUsersList() {
    try { return await _serverFetch('GET', '/api/auth/users/list'); }
    catch { return []; }
  },

  // ── App config (server-only) ──────────────────────────────────────────

  async getAppConfig() {
    try { return await _serverFetch('GET', '/api/app-config'); }
    catch { return { food_sharing_enabled: false }; }
  },

  async getSharingStatus() {
    try { return await _serverFetch('GET', '/api/app-config/sharing'); }
    catch { return { enabled: false }; }
  },

  // ── Your profile (server-only) ────────────────────────────────────────

  // Not one of the synced tables, so it goes straight to the server, and
  // with no connection it says so (the same request the coaching calls
  // use). Profile calls this; without it every save on Android failed
  // before any request was made (#269).
  async updateProfile(data) { return _coachingFetch('PUT', '/api/auth/profile', data); },

  // ── Upload ────────────────────────────────────────────────────────────

  async uploadImage(file) {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(apiUrl('/api/upload'), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${getAuthToken()}` },
      body: form,
    });
    if (!res.ok) throw new Error('Upload failed');
    const data = await res.json();
    return data.url;
  },

  /** Same as the browser's: copies of a former client's views go. */
  async forgetCoachingReads(activeClientIds = []) { return _coachingForget(activeClientIds); },

  // ── Pass-through for NtApi.post/get/put/del ───────────────────────────
  // GET: 3s (status checks, data reads — fail fast when server is down)
  // POST/PUT/PATCH/DELETE: 30s (sync operations call external APIs and can take time)
  async get(path) {
    if (_COACHING.test(path)) return _coachingGet(path);
    // Local-first for IF endpoints so the timer keeps working when the
    // server is unreachable. Server pulls on the next sync will reconcile.
    if (path.startsWith('/api/fasts')) return _fastsCachedGet(path);
    // Adaptive TDEE — try server first (fresher data), fall back to local
    // compute if the server is unreachable. Numbers will match because the
    // client compute is a direct port of the server lib.
    if (path === '/api/goals/adaptive-tdee') {
      try { return await _serverFetch('GET', path); }
      catch {
        const { computeAdaptiveTdeeLocal } = await import('./adaptive-tdee-local.js');
        return await computeAdaptiveTdeeLocal();
      }
    }
    // Yesterday's burn, for a Dynamic calorie goal: the same, so the Diary and
    // the celebrations keep that goal offline instead of the fixed one.
    if (path.startsWith('/api/wellness/calories-out')) {
      try { return await _serverFetch('GET', path); }
      catch {
        const { caloriesOutLocal } = await import('./calories-out-local.js');
        return await caloriesOutLocal(path);
      }
    }
    return _serverFetch('GET', path);
  },
  async post(path, body) {
    if (_COACHING.test(path)) return _coachingFetch('POST', path, body);
    if (path.startsWith('/api/fasts')) return _fastsCachedPost(path, body);
    return _serverFetch('POST', path, body, 30000);
  },
  put(path, body)     { return _serverFetch('PUT', path, body, 30000); },
  async patch(path, body) {
    if (path.startsWith('/api/fasts')) return _fastsCachedPatch(path, body);
    return _serverFetch('PATCH', path, body, 30000);
  },
  // _serverFetch is (method, path, body, timeoutMs). Pass body as null so we
  // don't ship a stray JSON-stringified number as the request body, and put
  // the 30s timeout in its actual position.
  async del(path) {
    if (_COACHING.test(path)) return _coachingFetch('DELETE', path);
    if (path.startsWith('/api/fasts')) return _fastsCachedDelete(path);
    return _serverFetch('DELETE', path, null, 30000);
  },
};

// ── Coaching ────────────────────────────────────────────────────────────────
// Reads (a coach's list and their views of a client) keep a copy on the
// phone for a dead zone (where you stand is kept by stores/coaching.js, which
// always has the newest answer); answering, asking and ending need the
// server and say so. The server's own message comes through (this person
// can't take a request, already answered), not just a status code.
const _COACHING = /^\/api\/coaching\//;
const _COACH_KEEP = /^\/api\/coaching\/clients(\?|$)|^\/api\/coaching\/clients\/\d+\/(overview|targets|recommendations|diary\/\d{4}-\d{2}-\d{2})(\?|$)/;
const _COACH_PREFIX = 'nt:coach-read:';
const _COACH_MAX = 60;
const _coachKey = (path) => `${_COACH_PREFIX}${localStorage.getItem('wl:userId') || ''}:${String(path).replace(/([?&])today=\d{4}-\d{2}-\d{2}(&|$)/, (_m, a, b) => (b ? a : '')).replace(/[?&]$/, '')}`;

async function _coachingFetch(method, path, body) {
  let res;
  try {
    res = await fetch(apiUrl(path), {
      method, headers: _headers(), credentials: 'include', cache: 'no-store',
      body: body != null && method !== 'GET' ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(method === 'GET' ? 5000 : 15000),
    });
  } catch {
    const err = new Error('This needs a connection.');
    err.offline = true;
    throw err;
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(data.error || `API error ${res.status}`);
    err.status = res.status;
    if (typeof data.code === 'string') { err.code = data.code; if (data.params && typeof data.params === 'object') err.params = data.params; }
    throw err;
  }
  return res.json();
}

async function _coachingGet(path) {
  const keep = _COACH_KEEP.test(path);
  try {
    const answer = await _coachingFetch('GET', path);
    if (keep) {
      try {
        localStorage.setItem(_coachKey(path), JSON.stringify({ at: Date.now(), body: answer }));
        const keys = Object.keys(localStorage).filter(k => k.startsWith(_COACH_PREFIX));
        if (keys.length > _COACH_MAX) {
          keys.map(k => [k, JSON.parse(localStorage.getItem(k) || '{}').at || 0])
            .sort((a, b) => a[1] - b[1]).slice(0, keys.length - _COACH_MAX)
            .forEach(([k]) => localStorage.removeItem(k));
        }
      } catch { /* storage full: the copy is only a convenience */ }
    }
    return answer;
  } catch (err) {
    if (!err.offline || !keep) throw err;
    try {
      const kept = JSON.parse(localStorage.getItem(_coachKey(path)) || 'null');
      if (kept) return kept.body;
    } catch { /* nothing usable kept */ }
    throw err;
  }
}

function _coachingForget(activeClientIds = []) {
  const keep = new Set((activeClientIds || []).map(String));
  let n = 0;
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(_COACH_PREFIX)) continue;
      if (!k.startsWith(`${_COACH_PREFIX}${localStorage.getItem('wl:userId') || ''}:`)) continue;
      const m = k.match(/:\/api\/coaching\/clients\/(\d+)\//);
      if (m && !keep.has(m[1])) { localStorage.removeItem(k); n++; }
    }
  } catch { /* private mode */ }
  return n;
}

// ── Fasting: local-first writes, server reconciliation in background ────────

async function _fastsCachedGet(path) {
  const { dbGetActiveFast, dbGetFasts } = await import('./db-native.js');
  if (path === '/api/fasts/active') return await dbGetActiveFast();
  if (path.startsWith('/api/fasts')) {
    const q = new URLSearchParams(path.includes('?') ? path.split('?')[1] : '');
    const limit = Math.min(100000, Math.max(1, parseInt(q.get('limit')) || 60));
    return await dbGetFasts(limit);
  }
  return null;
}

async function _fastsCachedPost(path, body) {
  const { dbStartFast, dbEndFast } = await import('./db-native.js');
  if (path === '/api/fasts/start') {
    const local = await dbStartFast({ goal_hours: body?.goal_hours, start_at: body?.start_at });
    // Best-effort server mirror so other clients see it too.
    _serverFetch('POST', '/api/fasts/start', body || {}, 30000)
      .then(async server => {
        if (server?.id && local?.id) {
          const { getDb } = await import('./db-native.js');
          const db = await getDb();
          await db.run(`UPDATE fasts SET server_id = ?, sync_status = 'synced' WHERE id = ?`, [server.id, local.id]);
        }
      })
      .catch(() => schedulePush());
    return local;
  }
  const m = path.match(/^\/api\/fasts\/(\d+)\/end$/);
  if (m) {
    const id = parseInt(m[1]);
    const local = await dbEndFast(id);
    // Need the server-side id to end-fast on the server. Look it up.
    const { getDb } = await import('./db-native.js');
    const db = await getDb();
    const r = await db.query(`SELECT server_id FROM fasts WHERE id = ?`, [id]);
    const serverId = (r?.values || [])[0]?.server_id;
    if (serverId) {
      _serverFetch('POST', `/api/fasts/${serverId}/end`, {}, 30000).catch(() => schedulePush());
    } else {
      // No server id yet — diff-sync push will create + end it together.
      schedulePush();
    }
    return local;
  }
  return null;
}

async function _fastsCachedPatch(path, body) {
  const { dbUpdateFast, getDb } = await import('./db-native.js');
  const m = path.match(/^\/api\/fasts\/(\d+)$/);
  if (m) {
    const id = parseInt(m[1]);
    const local = await dbUpdateFast(id, body || {});
    const db = await getDb();
    const r = await db.query(`SELECT server_id FROM fasts WHERE id = ?`, [id]);
    const serverId = (r?.values || [])[0]?.server_id;
    if (serverId) {
      _serverFetch('PATCH', `/api/fasts/${serverId}`, body || {}, 30000).catch(() => schedulePush());
    } else {
      schedulePush();
    }
    return local;
  }
  return null;
}

async function _fastsCachedDelete(path) {
  const { dbDeleteFast, getDb } = await import('./db-native.js');
  const m = path.match(/^\/api\/fasts\/(\d+)$/);
  if (m) {
    const id = parseInt(m[1]);
    const db = await getDb();
    const r = await db.query(`SELECT server_id FROM fasts WHERE id = ?`, [id]);
    const serverId = (r?.values || [])[0]?.server_id;
    await dbDeleteFast(id);
    if (serverId) {
      _serverFetch('DELETE', `/api/fasts/${serverId}`, null, 30000).catch(() => schedulePush());
    } else {
      schedulePush();
    }
    return { ok: true };
  }
  return null;
}
