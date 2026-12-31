/**
 * sync.js — Differential sync endpoints for the Android app.
 *
 * GET  /api/sync/pull?since=<ISO_timestamp> — returns all records modified after that timestamp
 * POST /api/sync/push — receives batch of changed records from the client
 *
 * Two edits of one row: the newer edit of each field stays, on the
 * server's clock (lib/field-sync.js, fields and groups in lib/sync-fields.js).
 * A pushed row is an edit made at its updated_at, changing the fields it
 * lists in `changed_fields`, or every field it sends when it lists none
 * (every app before this). A delete made before a later edit doesn't win,
 * and an edit made before a delete doesn't bring the row back. When what
 * stays isn't what the phone sent, the answer carries the row (`row`) and
 * the row's changed_at moves, so its next pull brings it too.
 * Soft-deleted records (deleted_at IS NOT NULL) are included in pull responses
 * so the client can remove them locally.
 */
import { Router } from 'express';
import db from '../db.js';
import { wrap } from '../logger.js';
import { requireAuth, userMgmtActive } from '../middleware/auth.js';
import { logger } from '../logger.js';
import { resolveNewItemVisibility } from '../lib/default-visibility.js';
import { isServerOnlyKey } from '../lib/server-only-keys.js';
import { fillIfSetupAnswers } from '../lib/profile-fields.js';
import { localizeImage, isExternalUrl } from '../lib/image-localizer.js';
import { mirrorWeightToBodyStats } from '../lib/wellness-mirror.js';
import { GOAL_HISTORY_FIELDS, GOAL_HISTORY_FIELD_OF_SETTING, GOAL_HISTORY_SETTING_KEYS, boundGoalDate, captureGoalSnapshot, currentGoalSnapshot, isGoalHistoryDate } from '../lib/goal-history.js';
import { cleanCreateKey, findByCreateKey, setCreateKey } from '../lib/create-keys.js';
import { clientClock, parseUtc, editMs, resolveNote, sqlTime, onServerClock } from '../lib/sync-clock.js';
import { repairItemImages } from '../lib/meal-item-images.js';
import { importWarningsJson } from '../lib/meal-save.js';
import { mergeEdit, deleteLoses, editRevives, rowTimes, readTimes, instantMs, stampTimes, createdTimes, isoTime, valueKey, laterThan } from '../lib/field-sync.js';
import { writeSetting } from '../lib/setting-merge.js';
import { SYNC_FIELDS, SYNC_GROUPS, SYNC_JSON } from '../lib/sync-fields.js';
import { mergeBodyStats, changedList } from '../lib/body-stats-merge.js';
import { readablePairingIds, createMessage, deleteMessage, messageOut, notifyMessage, pairingById } from '../lib/coaching-messages.js';
import { answerRecommendation, recommendationOut } from '../lib/coaching-recommendations.js';
import { linkBase } from '../lib/public-url.js';

// #199 (@tellis82): the POST /api/foods and POST /api/meals routes
// localize incoming data URLs to /uploads/ (via image-localizer). This
// sync-push handler wrote img_url verbatim, so an offline-created food
// with a camera photo (a data URL under isNative) landed in the img_url
// column raw. That fed the freshenItemImages 50 MB payload amplifier
// on the diary side. Same rule as the direct routes: if the caller
// sent an external URL (http/https or data:), route it through
// localizeImage; if it's already a local /uploads/ path, keep as-is.
async function _localizeIfNeeded(url, allowPrivate = false) {
  if (!url) return null;
  return isExternalUrl(url) ? await localizeImage(url, { allowPrivate }) : url;
}

// A new row imported from an app on the home network: its picture is fetched
// from the address saved in Settings, as the direct routes do (CookTrace's
// own are under /uploads/ too). A bulk import can push hundreds of rows and
// the phone gives up on a push after 30 s, so all of them together get
// SOURCE_PICTURES_MS; one there's no time left for keeps its link. A row the
// server already has (a retry) is skipped. Null when this isn't such a row.
const SOURCE_PICTURES_MS = 8000;
async function _localizeFromSource(table, row, u, until) {
  const trustedOrigins = row.server_id || row.deleted_at ? [] : trustedOriginsForSource(u, row.source_app);
  if (!trustedOrigins.some(o => { try { return new URL(row.img_url).origin === new URL(o).origin; } catch { return false; } })) return null;
  const left = until - Date.now();
  if (left < 250 || findByCreateKey(table, u, cleanCreateKey(row.client_key))) return row.img_url;
  if (row.source_external_id && db.prepare(`SELECT 1 FROM ${table} WHERE user_id IS ? AND source_app = ? AND source_external_id = ? AND deleted_at IS NULL`)
    .get(u ?? null, row.source_app, row.source_external_id)) return row.img_url;
  return localizeImage(row.img_url, { trustedOrigins, timeoutMs: left });
}

const router = Router();
router.use(requireAuth);

const uid = req => userMgmtActive() ? req.user?.id : null;

// The most goal days one sync push may carry (a little over a year). A queue
// months deep still goes up across several syncs; one request can't make the
// server rebuild thousands of snapshots field by field. A row past the cap is
// not echoed, so the phone keeps it queued for the next push.
const MAX_GOAL_HISTORY_ROWS = 400;

// Load prior tombstone uuids for a user+date+kind (item or water). Used by
// the diary merge in both /push (below) and /pull (to inline tombstones on
// the response). Duplicated intentionally from routes/diary.js — moving to
// a shared helper is a follow-up cleanup, not worth the churn today.
function _loadTombstoneUuids(u, date, kind) {
  const where = u == null ? 'user_id IS NULL' : 'user_id = ?';
  const stmt = db.prepare(`SELECT uuid FROM diary_tombstones WHERE ${where} AND date = ? AND kind = ?`);
  const rows = u == null ? stmt.all(date, kind) : stmt.all(u, date, kind);
  return rows.map(r => r.uuid);
}
function _loadTombstonesSince(u, sinceSql) {
  const where = u == null ? 'user_id IS NULL' : 'user_id = ?';
  const stmt = db.prepare(`SELECT date, kind, uuid, deleted_at FROM diary_tombstones WHERE ${where} AND deleted_at >= ? ORDER BY deleted_at`);
  return u == null ? stmt.all(sinceSql) : stmt.all(u, sinceSql);
}

import { freshenItemImages, hydrateItems } from '../lib/diary-helpers.js';
import { mergeEntries } from '../lib/diary-merge.js';
import { fromEmptyDay, dropMarksBeforeDelete, parseSlotArray } from '../lib/diary-revive.js';
import { categoriesFromSave, cleanCategories } from '../lib/categories.js';
import { ownerOrOptIn } from '../lib/outbound-policy.js';
import { trustedOriginsForSource } from '../lib/source-origins.js';
import { clientSettingRaw, settingToStore } from '../lib/secret-settings.js';

// Issues #69 + #70: normalize alt_units before storing. Accepts null /
// already-serialized string / array of {abbr, grams}. Filters malformed
// entries so a junk row from a misbehaving client can't break the column.
function _serializeAltUnitsForServer(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return null;
  const clean = v
    .filter(r => r && typeof r === 'object')
    .map(r => ({
      abbr: String(r.abbr || '').trim(),
      grams: Number(r.grams),
    }))
    .filter(r => r.abbr && Number.isFinite(r.grams) && r.grams > 0);
  return clean.length ? JSON.stringify(clean) : null;
}

function parse(row) {
  if (!row) return null;
  for (const key of ['nutrition', 'items', 'body_stats', 'water', 'metadata', 'alt_units', 'categories']) {
    if (typeof row[key] === 'string') {
      try { row[key] = JSON.parse(row[key]); } catch {}
    }
  }
  return row;
}

// Freshen diary item images at sync time so native clients get current images
// for items logged before their food had an image. Mirrors the behavior of
// /api/diary/* GET endpoints (see routes/diary.js).
function parseDiary(row) {
  const parsed = parse(row);
  if (parsed && Array.isArray(parsed.items)) {
    parsed.items = freshenItemImages(hydrateItems(parsed.items, row.user_id ?? null), row.user_id ?? null);
  }
  return parsed;
}

// ── GET /pull?since=<timestamp> ──────────────────────────────────────────────
// Returns all records modified after `since` for the current user.
// Includes soft-deleted records so client can propagate deletions.
router.get('/pull', wrap((req, res) => {
  const u = uid(req);
  const since = req.query.since || '1970-01-01T00:00:00.000Z';
  const serverTime = new Date().toISOString();

  // Convert ISO timestamp to SQLite format for comparison (YYYY-MM-DD HH:MM:SS)
  const sinceSql = since.replace('T', ' ').replace('Z', '').replace(/\.\d+$/, '');

  const userFilter = u != null ? 'AND user_id = ?' : '';
  const params = u != null ? [sinceSql, u] : [sinceSql];

  // Boundary inclusive (>= not >): SQLite's datetime('now') has 1-second
  // precision, so a row inserted in the same second as the previous pull's
  // serverTime can fall through the cracks of an exclusive boundary check.
  // Re-pulling the boundary second every time costs trivial bandwidth and
  // the client's ON CONFLICT DO UPDATE upserts handle the duplicates
  // idempotently. Eliminates the race that caused withings body-comp rows
  // to silently drop on partial pulls (issue diagnosed 2026-05-02).
  //
  // Foods, meals, activities and fasts are picked by changed_at, the
  // server's time of the last write (db.js), not updated_at: a phone's
  // pushed edit keeps the time it was made, which can be before this
  // device's last pull.
  const foods = db.prepare(
    `SELECT * FROM foods WHERE changed_at >= ? ${userFilter} ORDER BY changed_at`
  ).all(...params).map(parse);

  const meals = db.prepare(
    `SELECT * FROM meals WHERE changed_at >= ? ${userFilter} ORDER BY changed_at`
  ).all(...params).map(parse);

  const diary = db.prepare(
    `SELECT * FROM diary WHERE updated_at >= ? ${userFilter} ORDER BY updated_at`
  ).all(...params).map(parseDiary);

  // Per-item deletion tombstones since the same `since` boundary. Clients
  // apply these to their local mirror so an item deleted on device A stops
  // showing on device B on the next pull. See lib/diary-merge.js for the
  // shape (kind='item'|'water', uuid, date, deleted_at).
  const diary_tombstones = _loadTombstonesSince(u, sinceSql);

  const settings = u != null
    ? db.prepare('SELECT * FROM user_settings WHERE updated_at >= ? AND user_id = ? ORDER BY updated_at').all(sinceSql, u)
        .filter(s => !isServerOnlyKey(s.key)) // SECURITY: never push admin keys to clients
        // A secret only the server uses goes as its placeholder (TraceApps/cooktrace#92).
        .map(s => ({ ...s, value: clientSettingRaw(s.key, s.value) }))
    : [];

  // The goals in effect on each past day. The phone keeps its own copy only
  // so a change made with no connection carries the day it was made; the
  // server's copy is the one reports read. Single-user mode has no account
  // and no history: the key is left out (not sent empty), which is how a
  // phone tells a server that has no goal history from one that does.
  const goal_history = u != null
    ? db.prepare(
      `SELECT user_id, effective_date, snapshot, changed_at, updated_at, source
         FROM goal_history WHERE updated_at >= ? AND user_id = ? ORDER BY updated_at`
    ).all(sinceSql, u)
      .map(row => {
        let snapshot = {};
        try { snapshot = JSON.parse(row.snapshot || '{}'); } catch {}
        return { ...row, snapshot };
      })
    : null;

  // Wellness data — pull only (server-generated from Fitbit/Withings/Garmin syncs)
  const wellnessParams = u != null ? [sinceSql, u] : [sinceSql];
  const wellness = db.prepare(
    `SELECT * FROM wellness_data WHERE synced_at >= ? ${u != null ? 'AND user_id = ?' : ''} ORDER BY synced_at`
  ).all(...wellnessParams).map(parse);

  // Workouts — pull only (server-generated from Fitbit activity log syncs)
  const workoutsParams = u != null ? [sinceSql, u] : [sinceSql];
  const workouts = db.prepare(
    `SELECT * FROM workouts WHERE updated_at >= ? ${u != null ? 'AND user_id = ?' : ''} ORDER BY updated_at`
  ).all(...workoutsParams).map(parse);

  // AI chat history — pull only (client posts via /api/ai/history directly)
  const chatParams = u != null ? [sinceSql, u] : [sinceSql];
  const chat_history = db.prepare(
    `SELECT id, role, content, created_at FROM ai_chat_history WHERE created_at >= ? ${u != null ? 'AND user_id = ?' : 'AND user_id IS NULL'} ORDER BY created_at`
  ).all(...chatParams);

  // Activity log — server-side updates pulled to clients
  const activityParams = u != null ? [sinceSql, u] : [sinceSql];
  const activity = db.prepare(
    `SELECT * FROM activity_log WHERE changed_at >= ? ${u != null ? 'AND user_id = ?' : 'AND user_id IS NULL'} ORDER BY changed_at`
  ).all(...activityParams);

  // Intermittent-fasting log — same shape as activity. Soft-deleted rows
  // come through so the client can mirror the deletion locally.
  const fasts = db.prepare(
    `SELECT * FROM fasts WHERE changed_at >= ? ${u != null ? 'AND user_id = ?' : 'AND user_id IS NULL'} ORDER BY changed_at`
  ).all(...activityParams);

  // Rows the server removed outright (wellness and workouts have no
  // deleted_at): Clear all data, a wearable's re-sync of a day, the
  // Fitbit duplicate clean-up. The phone drops its copies. A row that
  // exists again (re-synced, restored) isn't gone, so it's left out.
  const deletions = _deletionsSince(u, sinceSql);

  logger.debug(`[sync] pull since=${sinceSql}: foods=${foods.length} meals=${meals.length} diary=${diary.length} activity=${activity.length} fasts=${fasts.length} settings=${settings.length} goal_history=${goal_history?.length ?? 'n/a'} wellness=${wellness.length} workouts=${workouts.length} chat=${chat_history.length} diary_tombstones=${diary_tombstones.length} deletions=${deletions.workouts.length + deletions.wellness.length}`);

  // server_time is the cursor (taken before the queries); clock_time is
  // the server's clock as the answer goes out, for the phone's edit times.
  // Coaching conversations, only for an app that asks (?coaching=1): an
  // Android app from before coaching gets exactly the answer it always did.
  // `coaching.pairings` lists every conversation this person may still read,
  // so the phone drops one a coach no longer has.
  const coachingOut = {};
  if (req.query.coaching && u != null) {
    const pairings = readablePairingIds(u);
    const msgs = pairings.length
      ? db.prepare(`SELECT * FROM coach_messages WHERE updated_at >= ? AND pairing_id IN (${pairings.map(() => '?').join(',')}) ORDER BY updated_at, id`).all(sinceSql, ...pairings)
      : [];
    coachingOut.coach_messages = msgs.map(messageOut);
    // Recommendations made to this person (a coach reads the ones they made
    // online, from the client's page): someone who is both never sees their
    // own as theirs to answer.
    const recs = db.prepare(`
      SELECT r.* FROM coach_recommendations r JOIN coach_clients cc ON cc.id = r.pairing_id
       WHERE r.updated_at >= ? AND r.client_id = ? AND cc.status IN ('active', 'ended')
       ORDER BY r.updated_at, r.id
    `).all(sinceSql, u);
    coachingOut.coach_recommendations = recs.map(recommendationOut);
    coachingOut.coaching = { pairings };
  }

  // When each field changed (field_times) stays here: apps write what
  // they're sent. A deleted row says when the delete was made
  // (delete_time), where that's known and isn't when it arrived (one made
  // offline on a phone): a change waiting on another phone keeps or loses
  // against it, as a push of that change would here (editRevives).
  for (const rows of [foods, meals, activity, fasts]) for (const r of rows) {
    const made = r.deleted_at ? readTimes(r.field_times).deleted_at : null;
    if (Number.isFinite(instantMs(made))) r.delete_time = made;
  }
  for (const rows of [foods, meals, diary, activity, fasts, settings]) for (const r of rows) delete r.field_times;
  res.json({ foods, meals, diary, diary_tombstones, activity, fasts, settings, ...(goal_history ? { goal_history } : {}), wellness, workouts, chat_history, deletions, ...coachingOut, server_time: serverTime, clock_time: new Date().toISOString() });
}));

export function _deletionsSince(u, sinceSql) {
  const out = { workouts: [], wellness: [] };
  const rows = db.prepare(
    `SELECT table_name, row_id, row_key FROM sync_deletions WHERE deleted_at >= ? ${u != null ? 'AND user_id = ?' : ''} ORDER BY id`
  ).all(...(u != null ? [sinceSql, u] : [sinceSql]));
  const workoutLives = db.prepare('SELECT 1 FROM workouts WHERE id = ?');
  // Wellness rows are keyed by day, source and metric; single-user mode
  // writes them under NULL (the phone) or 0 (the wearable pollers).
  const wellnessLives = db.prepare(`SELECT 1 FROM wellness_data WHERE ${u != null ? 'user_id = @u' : '(user_id IS NULL OR user_id = 0)'} AND date = @date AND source = @source AND metric_type = @metric_type`);
  for (const r of rows) {
    if (r.table_name === 'workouts') {
      if (!workoutLives.get(r.row_id)) out.workouts.push(r.row_id);
    } else if (r.table_name === 'wellness_data') {
      let k; try { k = JSON.parse(r.row_key); } catch { continue; }
      if (!k || wellnessLives.get({ ...(u != null ? { u } : {}), date: k.date, source: k.source, metric_type: k.metric_type })) continue;
      out.wellness.push({ date: k.date, source: k.source, metric_type: k.metric_type });
    }
  }
  return out;
}

// A pushed row's id must be this account's own row. A phone could send an
// id it never had a right to (or one from another account signed in on the
// same device), and the push used to write whatever row it named.
// Same rule as the REST routes: with user management off, every row is
// the operator's.
function _ownsRow(row, u) {
  return u == null || row.user_id === u;
}

// Whose edit is newer, on the server's clock: lib/sync-clock.js. The
// underscore names stay exported for the tests.
export {
  clientClock as _clientClock, parseUtc as _parseUtc,
  pushWins as _pushWins, editStamp as _editStamp,
} from '../lib/sync-clock.js';
export function _clientOffsetMs(clientNow, serverNow = Date.now()) {
  return clientClock(clientNow, serverNow).offsetMs;
}
// Values for columns an app doesn't send, or sends empty: the row's own.
// Provenance is never cleared by an edit (nothing in the app clears it),
// and rows pulled before the phone had these columns send null.
function _keepIfEmpty(row, existing, cols) {
  return cols.map(c => row[c] || existing?.[c] || null);
}

// A pushed row's values as the table stores them, for the fields it sends
// (a field it leaves out stays as it is here). The same forms the inserts
// below write.
const _has = (row, k) => Object.prototype.hasOwnProperty.call(row, k) && row[k] !== undefined;
const _metOf = v => (v != null && Number.isFinite(Number(v))) ? Math.max(0, Math.min(25, Number(v))) : null;
const PUSH_VALUES = {
  foods: {
    name: f => f.name, brand: f => f.brand ?? null, nutrition: f => JSON.stringify(f.nutrition || {}),
    portion: f => f.portion ?? 100, unit: f => f.unit || 'g', img_url: f => f.img_url || null,
    notes: f => f.notes || null, category: f => f.category || null, barcode: f => f.barcode || null,
    categories: f => { const c = cleanCategories(f.categories); return c.length ? JSON.stringify(c) : null; },
    favorite: f => (f.favorite ? 1 : 0), nutrition_basis: f => f.nutrition_basis || null,
    alt_units: f => _serializeAltUnitsForServer(f.alt_units),
    density_g_ml: f => (f.density_g_ml != null && Number.isFinite(Number(f.density_g_ml)) ? Number(f.density_g_ml) : null),
  },
  meals: {
    name: m => m.name, nutrition: m => JSON.stringify(m.nutrition || {}), items: m => JSON.stringify(m.items || []),
    img_url: m => m.img_url || null, notes: m => m.notes || null, is_recipe: m => (m.is_recipe ? 1 : 0),
    categories: m => { const c = cleanCategories(m.categories); return c.length ? JSON.stringify(c) : null; },
    portion: m => m.portion ?? 100, unit: m => m.unit || 'g',
    servings: m => (m.servings != null ? Math.max(1, parseInt(m.servings) || 1) : null), favorite: m => (m.favorite ? 1 : 0),
  },
  activity_log: {
    date: a => a.date, name: a => a.name, kcal: a => Math.max(0, Math.round(Number(a.kcal) || 0)),
    duration_min: a => (a.duration_min != null ? Math.max(0, Math.round(Number(a.duration_min))) : null),
    distance: a => (a.distance != null ? String(a.distance).slice(0, 40) : null), source: a => a.source || 'manual_form',
    met: a => _metOf(a.met), is_template: a => (a.is_template ? 1 : 0),
  },
  fasts: {
    start_at: f => f.start_at, end_at: f => f.end_at || null, goal_hours: f => Number(f.goal_hours) || 16,
    notes: f => (f.notes != null ? String(f.notes).slice(0, 500) : null),
  },
};
// A food pushed by an app from before #332 sends its first category alone:
// the list follows it (lib/categories.js). One that sends the list sends
// the first with it.
export function _withCategories(row, existing) {
  if (!row || _has(row, 'categories') || !_has(row, 'category')) return row;
  const cats = categoriesFromSave({ category: row.category }, existing);
  return { ...row, category: cats.category, categories: cats.categories ? JSON.parse(cats.categories) : [] };
}
export function _pushValues(table, row) {
  const out = {};
  for (const [k, fn] of Object.entries(PUSH_VALUES[table])) if (_has(row, k)) out[k] = fn(row);
  return out;
}

// A row as it goes back to a phone: field_times stays here.
function _out(row) {
  if (!row) return row;
  const { field_times: _t, ...rest } = row;
  return parse(rest);
}

/**
 * One pushed row meeting this account's row here (lib/field-sync.js).
 * `at`: when the edit was made (ms, server clock). `extra`: columns that
 * merge their own way ({ sql: ', col = ...', args }), written with it.
 * `fieldAt`: when each field was edited, where the phone says (ms).
 * Returns { back }: true when what stays isn't what the phone sent, so the
 * answer hands it the row. The row is always written (or touched), so its
 * changed_at moves and every device's next pull brings what stays.
 */
export function _pushEdit(table, incoming, existing, at, extra = { sql: '', args: [] }, fieldAt = null) {
  const fields = SYNC_FIELDS[table];
  const touch = () => { db.prepare(`UPDATE ${table} SET changed_at = datetime('now') WHERE id = ?`).run(existing.id); return { back: true }; };
  const edit = sqlTime(at);
  if (incoming.deleted_at) {
    if (existing.deleted_at) return { back: false };
    // Kept when anything in it changed after the delete was made.
    if (deleteLoses({ existing, fields, at }) != null) return touch();
    db.prepare(`UPDATE ${table} SET deleted_at = datetime('now'), updated_at = ?, field_times = ? WHERE id = ?`)
      .run(_later(existing.updated_at, edit), JSON.stringify(stampTimes(rowTimes(existing), ['deleted_at'], at)), existing.id);
    return { back: false };
  }
  const changed = Array.isArray(incoming.changed_fields) ? incoming.changed_fields.filter(f => fields.includes(f)) : null;
  const m = mergeEdit({ existing, values: _pushValues(table, incoming), fields, groups: SYNC_GROUPS[table], json: SYNC_JSON[table], changed, at, fieldAt });
  let revive = false;
  if (existing.deleted_at) {
    // Deleted here: an edit made after the delete brings it back; one made
    // before it (or one that changes nothing) doesn't, and the phone gets
    // the delete.
    if (!m.write || !editRevives({ existing, at })) return touch();
    revive = true;
    m.times.deleted_at = isoTime(at);
  }
  db.prepare(
    `UPDATE ${table} SET ${fields.map(f => `${f} = ?`).join(', ')}, field_times = ?, updated_at = ?${revive ? ', deleted_at = NULL' : ''}${extra.sql} WHERE id = ?`
  ).run(...fields.map(f => m.row[f] ?? null), JSON.stringify(m.times), m.write ? _later(existing.updated_at, edit) : existing.updated_at, ...extra.args, existing.id);
  return { back: m.differs || m.lost.length > 0 };
}

// The later of two times as stored ('YYYY-MM-DD HH:MM:SS'): a row's edit
// time never goes back.
function _later(a, b) {
  const x = parseUtc(a), y = parseUtc(b);
  if (!Number.isFinite(x)) return b;
  if (!Number.isFinite(y)) return a;
  return y > x ? b : a;
}

// ── POST /push ───────────────────────────────────────────────────────────────
// Receives batch of changed records from the client.
// Each record has: client_id, server_id (if previously synced), and the data fields.
// Returns a mapping of client_id → server_id for newly created records.
router.post('/push', wrap(async (req, res) => {
  // Taken first: the image downloads below can take a while, and the
  // phone's clock is set against when its request arrived.
  const receivedAt = Date.now();
  const u = uid(req);
  const { foods = [], meals = [], diary = [], activity = [], fasts = [], wellness = [], settings = [], goal_history = [], workouts = [] } = req.body;
  const result = { foods: [], meals: [], diary: [], activity: [], fasts: [], wellness: [], settings: [], goal_history: [], workouts: [] };

  // #199 (@tellis82): localize any inbound img_url data URLs to
  // /uploads/ files before the sync transaction. Direct POST /api/foods
  // and /api/meals already do this via image-localizer; the sync path
  // was writing them verbatim, so a native user's camera-photo food
  // landed in the img_url column as a base64 blob and was then
  // amplified across every referencing diary row by freshenItemImages.
  // Runs outside the transaction because localizeImage does file IO
  // and db.transaction() is sync-only.
  const picturesUntil = Date.now() + SOURCE_PICTURES_MS;
  for (const [table, rows] of [['foods', foods], ['meals', meals]]) {
    for (const r of rows) {
      if (r.img_url) r.img_url = await _localizeFromSource(table, r, uid(req), picturesUntil) ?? await _localizeIfNeeded(r.img_url, ownerOrOptIn(req, 'ALLOW_PRIVATE_IMAGE_URLS'));
    }
  }

  // The newer edit of each field wins, on the server's clock. A row's
  // updated_at is the phone's clock at the edit; the phone also sends its
  // clock at the push (client_now), so a phone running minutes slow or fast
  // is put right before the times are compared. Apps that don't send it,
  // or a value that can't be right, compare as before. `row`: the server's
  // row, for the sanity bound (an edit can't be from before the row was made).
  const clock = clientClock(req.body?.client_now, receivedAt);
  // When a pushed row's edit was made (ms, server clock); NaN when it doesn't say.
  const editAt = (incoming, row) => editMs(incoming, clock, receivedAt, { createdAt: row?.created_at });
  // When each field was edited, where the app says (`field_edits`, `{ field:
  // time }` on its clock): one edited before a later edit of another field
  // keeps its own time. ms, on the server's clock.
  const editsAt = (map, row) => {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    const out = {};
    for (const [k, v] of Object.entries(map)) { const ms = editAt(v, row); if (Number.isFinite(ms)) out[k] = ms; }
    return out;
  };
  // A new row made from a push counts from when it was made there.
  const madeTimes = incoming => { const at = editAt(incoming); return Number.isFinite(at) ? JSON.stringify(createdTimes(at)) : null; };
  // When the server's copy wins, it goes back in the answer for the phone
  // to keep. The phone used to mark its losing copy synced and keep it for
  // good. The row itself is left alone, so its time stays the real one.
  const winner = (table, id) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  // A row sent before (the key is the same) is answered with the row made
  // then. If it was deleted meanwhile, with the row as well, so the phone
  // learns of the delete from this answer, not only from its next pull: it
  // is not a row it made just now, and nothing it fills in afterwards may
  // count as a change made after the delete.
  const madeAnswer = (table, made) => (made.deleted_at ? { row: _out(winner(table, made.id)) } : {});

  const run = db.transaction(() => {
    // ── Foods ────────────────────────────────────────────────────────────
    for (const f of foods) {
      // Defensive: if client has a server_id but server has no matching row
      // (e.g. after a disaster-recovery push from a device whose cached IDs
      // are now stale), fall through to INSERT instead of silently no-op-ing.
      const existing = f.server_id
        ? db.prepare('SELECT * FROM foods WHERE id = ?').get(f.server_id)
        : null;
      if (f.server_id && existing) {
        // Only this account's own row changes (as PUT /api/... does); anyone
        // else's is answered as if the push lost.
        const at = editAt(f.updated_at, existing);
        if (_ownsRow(existing, u) && Number.isFinite(at)) {
          // The newer edit of each field stays. How often and when it was
          // used: the larger. Where it came from: kept unless sent.
          const { back } = _pushEdit('foods', _withCategories(f, existing), existing, at, {
            sql: `, usage_count = MAX(usage_count, ?), last_used_at = MAX(COALESCE(last_used_at, ''), COALESCE(?, '')), source_app = ?, source_external_id = ?, source_url = ?`,
            args: [f.usage_count || 0, f.last_used_at || null, ..._keepIfEmpty(f, existing, ['source_app', 'source_external_id', 'source_url'])],
          }, editsAt(f.field_edits, existing));
          result.foods.push({ client_id: f.client_id, server_id: f.server_id, ...(back ? { row: _out(winner('foods', f.server_id)) } : {}) });
        } else if (_ownsRow(existing, u)) {
          result.foods.push({ client_id: f.client_id, server_id: f.server_id, row: _out(winner('foods', f.server_id)) });
        } else {
          result.foods.push({ client_id: f.client_id, server_id: f.server_id });
        }
      } else if (!f.deleted_at) {
        // New record (no server_id, OR server_id refs missing row -> re-create).
        // #183: honor caller's defaultShareVisibility on new inserts,
        // matching POST /api/foods. The sync path had been relying on
        // the SQLite column default ('private'), which silently made
        // the toggle a no-op for anything created offline first.
        // Sent before (the answer was lost): the row made then.
        const fKey = cleanCreateKey(f.client_key);
        const fMade = findByCreateKey('foods', u, fKey);
        if (fMade) { result.foods.push({ client_id: f.client_id, server_id: fMade.id, ...madeAnswer('foods', fMade) }); continue; }
        // The same source's food is already here (made on another device,
        // say a coach's food copied on the web): this is that food. A
        // deleted one lets go of its place in the unique source index.
        if (f.source_app && f.source_external_id) {
          const same = db.prepare(`SELECT id, deleted_at FROM foods WHERE user_id IS ? AND source_app = ? AND source_external_id = ?`).get(u ?? null, f.source_app, f.source_external_id);
          // The server's copy goes back with it, so the phone holds the same.
          if (same && !same.deleted_at) { result.foods.push({ client_id: f.client_id, server_id: same.id, row: parse(winner('foods', same.id)) }); continue; }
          if (same) db.prepare(`UPDATE foods SET source_app = NULL, source_external_id = NULL WHERE id = ?`).run(same.id);
        }
        const vis = resolveNewItemVisibility(u);
        const r = db.prepare(
          `INSERT INTO foods (user_id, name, brand, nutrition, portion, unit, img_url, notes, category, categories, barcode, favorite, usage_count, last_used_at, nutrition_basis, alt_units, density_g_ml, source_app, source_external_id, source_url, visibility, field_times, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
        ).run(u, f.name, f.brand || null, JSON.stringify(f.nutrition || {}), f.portion ?? 100, f.unit || 'g',
          f.img_url || null, f.notes || null, ...(c => [c?.category ?? null, c?.categories ?? null])(categoriesFromSave(f, null)), f.barcode || null,
          f.favorite ? 1 : 0, f.usage_count || 0, f.last_used_at || null,
          f.nutrition_basis || null,
          _serializeAltUnitsForServer(f.alt_units),
          f.density_g_ml != null && Number.isFinite(Number(f.density_g_ml))
            ? Number(f.density_g_ml)
            : null,
          f.source_app || null, f.source_external_id || null, f.source_url || null,
          vis, madeTimes(f.updated_at));
        setCreateKey('foods', r.lastInsertRowid, fKey);
        result.foods.push({ client_id: f.client_id, server_id: r.lastInsertRowid });
      }
    }

    // ── Meals ────────────────────────────────────────────────────────────
    for (const m of meals) {
      // An ingredient picture only this phone could open (an app from
      // before the fix still sends them): lib/meal-item-images.js.
      if (Array.isArray(m.items)) m.items = repairItemImages(m.items, u);
      const existing = m.server_id
        ? db.prepare('SELECT * FROM meals WHERE id = ?').get(m.server_id)
        : null;
      if (m.server_id && existing) {
        // Only this account's own row changes (as PUT /api/... does); anyone
        // else's is answered as if the push lost.
        const at = editAt(m.updated_at, existing);
        if (_ownsRow(existing, u) && Number.isFinite(at)) {
          const { back } = _pushEdit('meals', m, existing, at, {
            sql: `, usage_count = MAX(usage_count, ?), last_used_at = MAX(COALESCE(last_used_at, ''), COALESCE(?, ''))${_has(m, 'import_warnings') ? ', import_warnings = ?' : ''}`,
            // Imported again on the phone: what it came without this time.
            args: [m.usage_count || 0, m.last_used_at || null, ...(_has(m, 'import_warnings') ? [importWarningsJson(m.import_warnings)] : [])],
          }, editsAt(m.field_edits, existing));
          result.meals.push({ client_id: m.client_id, server_id: m.server_id, ...(back ? { row: _out(winner('meals', m.server_id)) } : {}) });
        } else if (_ownsRow(existing, u)) {
          result.meals.push({ client_id: m.client_id, server_id: m.server_id, row: _out(winner('meals', m.server_id)) });
        } else {
          result.meals.push({ client_id: m.client_id, server_id: m.server_id });
        }
      } else if (!m.deleted_at) {
        // #183 — same default-visibility handling as the foods branch.
        // Applies to both meals and recipes (is_recipe distinguishes them
        // but shares the same default).
        const mKey = cleanCreateKey(m.client_key);
        const mMade = findByCreateKey('meals', u, mKey);
        if (mMade) { result.meals.push({ client_id: m.client_id, server_id: mMade.id, ...madeAnswer('meals', mMade) }); continue; }
        // The same source's recipe is already here, as for foods above.
        if (m.source_app && m.source_external_id) {
          const same = db.prepare(`SELECT id, deleted_at FROM meals WHERE user_id IS ? AND source_app = ? AND source_external_id = ?`).get(u ?? null, m.source_app, m.source_external_id);
          if (same && !same.deleted_at) { result.meals.push({ client_id: m.client_id, server_id: same.id, row: _out(winner('meals', same.id)) }); continue; }
          if (same) db.prepare(`UPDATE meals SET source_app = NULL, source_external_id = NULL WHERE id = ?`).run(same.id);
        }
        const vis = resolveNewItemVisibility(u);
        const r = db.prepare(
          `INSERT INTO meals (user_id, name, nutrition, items, img_url, notes, categories, is_recipe, portion, unit, servings, favorite, usage_count, last_used_at, source_app, source_external_id, source_url, import_warnings, visibility, field_times, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
        ).run(u, m.name, JSON.stringify(m.nutrition || {}), JSON.stringify(m.items || []),
          m.img_url || null, m.notes || null, PUSH_VALUES.meals.categories(m), m.is_recipe ? 1 : 0, m.portion ?? 100, m.unit || 'g',
          Math.max(1, parseInt(m.servings) || 1),
          m.favorite ? 1 : 0, m.usage_count || 0, m.last_used_at || null,
          m.source_app || null, m.source_external_id || null, m.source_url || null, importWarningsJson(m.import_warnings),
          vis, madeTimes(m.updated_at));
        setCreateKey('meals', r.lastInsertRowid, mKey);
        result.meals.push({ client_id: m.client_id, server_id: r.lastInsertRowid });
      }
    }

    // ── Diary (keyed by date, not ID) ────────────────────────────────────
    //
    // Merge semantics (Option C, 2026-08-11): items and water use per-uuid
    // merge via lib/diary-merge. Prior implementation replaced items/water
    // wholesale, letting a stale mobile client wipe the day on push. See
    // project_nutritrace_diary_persist_gap for the 2026-07-23 and 2026-08-11
    // incidents. body_stats keeps its ad-hoc empty-guard (issue #81);
    // day-level soft delete still uses whole-row deleted_at.
    for (const d of diary) {
      if (!d.date) continue;
      const dayWhere = `date = ? AND user_id ${u != null ? '= ?' : 'IS NULL'}`;
      const dayArgs = [d.date, ...(u != null ? [u] : [])];
      // The day is written to (updated_at, the pull's cursor), so every
      // device's next pull brings it as it stays here.
      const touchDay = () => db.prepare(`UPDATE diary SET updated_at = datetime('now') WHERE ${dayWhere}`).run(...dayArgs);
      if (d.deleted_at) {
        // A delete made before the day's last write here (a food logged on
        // the web since) loses. One with no readable time is made now, and
        // so is one whose clock the server can't put right (no client_now):
        // its time can't be set against the server's writes.
        const live = db.prepare(`SELECT updated_at, deleted_at FROM diary WHERE ${dayWhere}`).get(...dayArgs);
        const delAt = (clock.known || onServerClock(d.updated_at)) ? editAt(d.updated_at) : NaN;
        if (live && !live.deleted_at && Number.isFinite(delAt) && deleteLoses({ existing: live, fields: [], at: delAt, times: { _base: live.updated_at } }) != null) touchDay();
        else db.prepare(`UPDATE diary SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE ${dayWhere} AND deleted_at IS NULL`).run(...dayArgs);
      } else {
        const existingRow = u == null
          ? db.prepare(`SELECT * FROM diary WHERE date = ? AND user_id IS NULL`).get(d.date)
          : db.prepare(`SELECT * FROM diary WHERE date = ? AND user_id = ?`).get(d.date, u);

        // Parse client-sent deletions in either shape (per-kind object or
        // legacy flat array = items).
        const deletedRaw = d.deleted_uuids;
        const deletedItemUuids = Array.isArray(deletedRaw?.items) ? deletedRaw.items
          : Array.isArray(deletedRaw) ? deletedRaw
          : [];
        const deletedWaterUuids = Array.isArray(deletedRaw?.water) ? deletedRaw.water : [];

        // Prior tombstones for this date/user.
        const priorItemTombstones = _loadTombstoneUuids(u, d.date, 'item');
        const priorWaterTombstones = _loadTombstoneUuids(u, d.date, 'water');

        // Server state → merge with client state. `row`: the day here, or
        // the empty day a deleted one comes back as (below).
        const dayAt = editAt(d.updated_at);
        const mergeInto = (row, sent) => {
          const serverItems = row ? JSON.parse(row.items || '[]') : [];
          const serverWater = row ? JSON.parse(row.water || '[]') : [];
          const items = mergeEntries(serverItems, sent.items || [], deletedItemUuids, priorItemTombstones);
          const water = mergeEntries(serverWater, sent.water || [], deletedWaterUuids, priorWaterTombstones);
          // body_stats: each measurement on its own, the newer edit of each
          // staying (lib/body-stats-merge.js), at the day's edit time. An
          // empty one changes nothing (#81). The phone says which it changed
          // (body_stats_changed); an app before that changed all it sends.
          const bs = mergeBodyStats(row, sent.body_stats, {
            at: Number.isFinite(dayAt) ? dayAt : receivedAt, changed: changedList(d.body_stats_changed),
            fieldAt: editsAt(d.body_stats_edits),
          });
          // The day's note: the newer edit wins, a cleared note included
          // (lib/sync-clock.js resolveNote). A phone sends it only when it
          // edited the note, with the time it did. A note sent without that
          // time is dated by the day's own edit time. Pushes with no note at
          // all (every app before this, or a day whose note wasn't touched)
          // keep the server's: they used to write null over it.
          const hasNoteTime = Number.isFinite(parseUtc(d.notes_updated_at));
          const note = resolveNote(row, {
            has: hasNoteTime || Object.prototype.hasOwnProperty.call(d, 'notes'),
            notes: sent.notes,
            at: hasNoteTime ? d.notes_updated_at : (d.updated_at || null),
          }, clock);
          return {
            mergedItems: items.merged, newItemTombstones: items.newTombstoneUuids,
            mergedWater: water.merged, newWaterTombstones: water.newTombstoneUuids,
            bs, bsJson: bs ? bs.json : (row?.body_stats ?? '{}'),
            dayTimes: bs ? JSON.stringify(bs.times) : (row?.field_times ?? null),
            dNotes: note.notes, dNotesAt: note.at,
          };
        };
        const loadedItems = existingRow ? JSON.parse(existingRow.items || '[]') : [];
        const loadedWater = existingRow ? JSON.parse(existingRow.water || '[]') : [];
        let m = mergeInto(existingRow, d);

        // #207: completion marks, the newer mark or unmark staying (as the
        // completion routes keep them: completion_marked_at, meal_marks_at).
        // A push carries the day's mark (completed_at is when it was made)
        // and its marked meals. A push without a mark (an offline phone that
        // hasn't heard of another device's) keeps the mark here: a phone's
        // unmark goes through the completion routes, with its time. A mark
        // goes in unless unmarked here after it was made; one with no
        // readable time, and a meal (no time of its own), don't undo an
        // unmark here, so an older push can't mark again what the web
        // unmarked; a tie keeps the unmark. A day or meal never unmarked at
        // a known time here takes the push's mark, as before.
        const incomingCompletedAt = (typeof d.completed_at === 'string' && d.completed_at) ? d.completed_at : null;
        // The earlier of the mark's time as sent and set by the phone's
        // clock: a mark pulled from here comes back in the server's time,
        // which the phone's clock offset would move later than it was.
        const markMs = incomingCompletedAt ? Math.min(editMs(incomingCompletedAt, clock, receivedAt), parseUtc(incomingCompletedAt)) : NaN;
        const unmarkAt = existingRow?.completion_marked_at;
        const markWins = !!incomingCompletedAt && !existingRow?.completed_at
          && (!Number.isFinite(parseUtc(unmarkAt)) || laterThan(markMs, parseUtc(unmarkAt)));
        const completedAt = existingRow?.completed_at || (markWins ? incomingCompletedAt : null);
        let mealMarks = {};
        try { mealMarks = JSON.parse(existingRow?.meal_marks_at || '{}') || {}; } catch { /* none */ }
        const existingMeals = parseSlotArray(existingRow?.completed_meals);
        const incomingMeals = (Array.isArray(d.completed_meals) ? d.completed_meals : [])
          .filter(sl => Number.isInteger(sl) && sl >= 0 && sl <= 31 && !existingMeals.includes(sl) && !Number.isFinite(parseUtc(mealMarks[sl])));
        const mergedMeals = [...new Set([...existingMeals, ...incomingMeals])].sort((a, b) => a - b);
        const completedMealsJson = mergedMeals.length ? JSON.stringify(mergedMeals) : null;

        // A day deleted here comes back only for a change made after the
        // delete (lib/field-sync.js editRevives): the day's edit time, or
        // an item's own (updatedAt, else addedAt), so one logged after the
        // delete is never lost (water has no time of its own: the day's
        // moves with it). A push made before the
        // delete, one with no readable time, or one that changes nothing
        // (an item deleted offline) leaves the day deleted; it is touched
        // so the phone's next pull takes the delete.
        const revives = !existingRow?.deleted_at || (() => {
          const after = ms => Number.isFinite(ms) && editRevives({ existing: existingRow, at: ms });
          const was = new Map([...loadedItems, ...loadedWater].filter(e => e && e.uuid).map(e => [e.uuid, valueKey(e, true)]));
          const gone = new Set([...deletedItemUuids, ...deletedWaterUuids, ...priorItemTombstones, ...priorWaterTombstones]);
          const changedEntries = [...(Array.isArray(d.items) ? d.items : []), ...(Array.isArray(d.water) ? d.water : [])]
            .filter(e => e && typeof e === 'object' && !gone.has(e.uuid) && was.get(e.uuid) !== valueKey(e, true));
          if (changedEntries.some(e => after(editAt(typeof (e.updatedAt || e.addedAt) === 'string' ? (e.updatedAt || e.addedAt) : null)))) return true;
          const changes = changedEntries.length > 0 || (m.bs?.applied?.length > 0) || (m.dNotes ?? null) !== (existingRow.notes ?? null);
          return changes && after(dayAt);
        })();
        // Brought back: from an empty day, as a save on the web brings it
        // (lib/diary-revive.js), with only what was logged or changed after
        // the delete. The deleted day's own entries stay deleted
        // (tombstoned), and so do its measurements, note and completion
        // marks, unless changed or made after the delete.
        const revived = revives && existingRow?.deleted_at
          ? fromEmptyDay(existingRow, { items: d.items, water: d.water, body_stats: d.body_stats, changed: changedList(d.body_stats_changed), notes: d.notes, notesAt: d.notes_updated_at }, clock, receivedAt)
          : null;
        if (revived) {
          m = mergeInto(revived.row, { ...d, items: revived.items.kept, water: revived.water.kept, body_stats: revived.body_stats, notes: revived.notes });
          for (const x of revived.items.gone) if (!m.newItemTombstones.includes(x)) m.newItemTombstones.push(x);
          for (const x of revived.water.gone) if (!m.newWaterTombstones.includes(x)) m.newWaterTombstones.push(x);
        }
        const { mergedItems, newItemTombstones, mergedWater, newWaterTombstones, bsJson, dayTimes, dNotes, dNotesAt } = m;
        const itemsJson = JSON.stringify(mergedItems);
        const waterJson = JSON.stringify(mergedWater);
        if (!revives) {
          touchDay();
        } else if (u == null) {
          // Single-user mode: NULL user_id never collides under SQLite UNIQUE
          // (see diary.js PUT for the same workaround, issue #37).
          const existing = db.prepare(`SELECT id FROM diary WHERE date = ? AND user_id IS NULL`).get(d.date);
          if (existing) {
            db.prepare(`UPDATE diary SET items=?, body_stats=?, water=?, notes=?, notes_updated_at=?, completed_at=?, completed_meals=?, field_times=?, updated_at=datetime('now'), deleted_at=NULL WHERE id=?`)
              .run(itemsJson, bsJson, waterJson, dNotes, dNotesAt, completedAt, completedMealsJson, dayTimes, existing.id);
          } else {
            db.prepare(`INSERT INTO diary (date, items, body_stats, water, notes, notes_updated_at, completed_at, completed_meals, field_times, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`)
              .run(d.date, itemsJson, bsJson, waterJson, dNotes, dNotesAt, completedAt, completedMealsJson, dayTimes);
          }
        } else {
          db.prepare(
            `INSERT INTO diary (user_id, date, items, body_stats, water, notes, notes_updated_at, completed_at, completed_meals, field_times, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
             ON CONFLICT(date, user_id) DO UPDATE SET
               items = excluded.items, body_stats = excluded.body_stats, water = excluded.water,
               notes = excluded.notes, notes_updated_at = excluded.notes_updated_at,
               completed_at = excluded.completed_at,
               completed_meals = excluded.completed_meals,
               field_times = excluded.field_times,
               updated_at = datetime('now'), deleted_at = NULL`
          ).run(u, d.date, itemsJson, bsJson, waterJson, dNotes, dNotesAt, completedAt, completedMealsJson, dayTimes);
        }

        // Persist new tombstones idempotently.
        const insertTombstone = db.prepare(
          `INSERT OR IGNORE INTO diary_tombstones (user_id, date, kind, uuid, deleted_at)
           VALUES (?, ?, ?, ?, datetime('now'))`
        );
        for (const uuid of newItemTombstones) insertTombstone.run(u, d.date, 'item', uuid);
        for (const uuid of newWaterTombstones) insertTombstone.run(u, d.date, 'water', uuid);
        if (revived) dropMarksBeforeDelete(db, existingRow, { completed_at: d.completed_at, completed_meals: d.completed_meals, clock, now: receivedAt });
        // The push's mark that went in keeps when it was made.
        else if (revives && markWins && Number.isFinite(markMs)) db.prepare(`UPDATE diary SET completion_marked_at = ? WHERE date = ? AND user_id ${u != null ? '= ?' : 'IS NULL'}`).run(sqlTime(markMs), d.date, ...(u != null ? [u] : []));
      }
      const row = db.prepare(`SELECT id FROM diary WHERE date = ? AND user_id ${u != null ? '= ?' : 'IS NULL'}`)
        .get(d.date, ...(u != null ? [u] : []));
      result.diary.push({ client_id: d.client_id, server_id: row?.id, date: d.date });
    }

    // ── Activity (keyed by id, mirrors foods/meals upsert pattern) ───────
    // met + is_template threaded through so compendium picks and saved
    // templates round-trip across devices without loss. #77.
    for (const a of activity) {
      const metVal = (a.met != null && Number.isFinite(Number(a.met)))
        ? Math.max(0, Math.min(25, Number(a.met))) : null;
      const isTplVal = a.is_template ? 1 : 0;
      const existing = a.server_id
        ? db.prepare('SELECT * FROM activity_log WHERE id = ?').get(a.server_id)
        : null;
      if (a.server_id && existing) {
        // Only this account's own row changes (as PUT /api/... does); anyone
        // else's is answered as if the push lost.
        const at = editAt(a.updated_at, existing);
        if (_ownsRow(existing, u) && Number.isFinite(at)) {
          const { back } = _pushEdit('activity_log', a, existing, at, undefined, editsAt(a.field_edits, existing));
          result.activity.push({ client_id: a.client_id, server_id: a.server_id, ...(back ? { row: _out(winner('activity_log', a.server_id)) } : {}) });
        } else if (_ownsRow(existing, u)) {
          result.activity.push({ client_id: a.client_id, server_id: a.server_id, row: _out(winner('activity_log', a.server_id)) });
        } else {
          result.activity.push({ client_id: a.client_id, server_id: a.server_id });
        }
      } else if (!a.deleted_at) {
        const aKey = cleanCreateKey(a.client_key);
        const aMade = findByCreateKey('activity_log', u, aKey);
        if (aMade) { result.activity.push({ client_id: a.client_id, server_id: aMade.id, ...madeAnswer('activity_log', aMade) }); continue; }
        const r = db.prepare(
          `INSERT INTO activity_log (user_id, date, name, kcal, duration_min, distance, source, met, is_template, field_times, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
        ).run(u, a.date, String(a.name || '').slice(0, 80),
          Math.max(0, Math.round(Number(a.kcal) || 0)),
          a.duration_min != null ? Math.max(0, Math.round(Number(a.duration_min))) : null,
          a.distance != null ? String(a.distance).slice(0, 40) : null,
          a.source || 'manual_form', metVal, isTplVal, madeTimes(a.updated_at));
        setCreateKey('activity_log', r.lastInsertRowid, aKey);
        result.activity.push({ client_id: a.client_id, server_id: r.lastInsertRowid });
      }
    }

    // ── Fasts (intermittent fasting tracker) ─────────────────────────────
    for (const f of fasts) {
      const existing = f.server_id
        ? db.prepare('SELECT * FROM fasts WHERE id = ?').get(f.server_id)
        : null;
      if (f.server_id && existing) {
        // Only this account's own row changes (as PUT /api/... does); anyone
        // else's is answered as if the push lost.
        const at = editAt(f.updated_at, existing);
        if (_ownsRow(existing, u) && Number.isFinite(at)) {
          const { back } = _pushEdit('fasts', f, existing, at, undefined, editsAt(f.field_edits, existing));
          result.fasts.push({ client_id: f.client_id, server_id: f.server_id, ...(back ? { row: _out(winner('fasts', f.server_id)) } : {}) });
        } else if (_ownsRow(existing, u)) {
          result.fasts.push({ client_id: f.client_id, server_id: f.server_id, row: _out(winner('fasts', f.server_id)) });
        } else {
          result.fasts.push({ client_id: f.client_id, server_id: f.server_id });
        }
      } else if (!f.deleted_at) {
        const fsKey = cleanCreateKey(f.client_key);
        const fsMade = findByCreateKey('fasts', u, fsKey);
        if (fsMade) { result.fasts.push({ client_id: f.client_id, server_id: fsMade.id, ...madeAnswer('fasts', fsMade) }); continue; }
        const r = db.prepare(
          `INSERT INTO fasts (user_id, start_at, end_at, goal_hours, notes, field_times, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
        ).run(u, f.start_at, f.end_at || null, Number(f.goal_hours) || 16,
          f.notes != null ? String(f.notes).slice(0, 500) : null, madeTimes(f.updated_at));
        setCreateKey('fasts', r.lastInsertRowid, fsKey);
        result.fasts.push({ client_id: f.client_id, server_id: r.lastInsertRowid });
      }
    }

    // ── Wellness (Health Connect, etc — keyed by date+source+metric_type) ─
    // Native-only wellness sources (Health Connect on Android) need to flow
    // up to the server so the web app + other devices can render them.
    // Server-side OAuth sources (Fitbit/Garmin/Withings/Google Health) write
    // their own rows; an incoming row with source='fitbit' from a client is
    // accepted but would just get overwritten by the next server sync, so
    // it's harmless. Keyed by (user_id, date, source, metric_type).
    const wellnessUid = u ?? 0;
    for (const w of wellness) {
      if (!w.date || !w.source || !w.metric_type) continue;
      db.prepare(
        `INSERT INTO wellness_data (user_id, date, source, metric_type, value, metadata, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id, date, source, metric_type) DO UPDATE SET
           value = excluded.value, metadata = excluded.metadata, synced_at = datetime('now')`
      ).run(wellnessUid, w.date, w.source, w.metric_type,
        w.value == null ? null : Number(w.value),
        typeof w.metadata === 'string' ? w.metadata : JSON.stringify(w.metadata || {}));
      result.wellness.push({ date: w.date, source: w.source, metric_type: w.metric_type });
      // #200: mirror weight readings into diary body_stats when the
      // per-user toggle is on. Pass the resolved diary uid (u), not the
      // wellness sentinel (wellnessUid=0 for anonymous) — the mirror
      // helper is a no-op for single-user mode anyway, but keeping the
      // two identifiers separate here matches the diary route's own
      // "IS NULL vs = uid" convention.
      if (w.metric_type === 'weight_kg' && w.value != null) {
        mirrorWeightToBodyStats(u, w.date, Number(w.value));
      }
    }

    // ── Workouts (client-authored, e.g. Health Connect ExerciseSession) ──
    // Keyed by (user_id, source, source_id). Client-authored workouts come
    // from the Android app's Health Connect integration (source='health_connect').
    // Fitbit / Garmin / Google Health workouts land here too if a future client
    // ever pushes them, but today those live entirely server-side via the
    // OAuth-driven sync path in fitbit.js / google-health.js.
    //
    // Handles both new inserts (no server_id) and upserts against an existing
    // (user_id, source, source_id) key. Fitbit's dedup pass at
    // server/routes/fitbit.js:842-869 keys on date+start_time+activity_name so
    // it won't touch health_connect-source rows — Fitbit users who also grant
    // HC exercise permission will see one workout per source, which matches
    // how Fitbit+Google-Health already behave today. Cross-source dedup is a
    // separate follow-up (issue #91 audit calls it out).
    const workoutUid = u ?? 0;
    for (const w of workouts) {
      if (!w.source || !w.source_id || !w.date) continue;
      const r = db.prepare(
        `INSERT INTO workouts (user_id, source, source_id, date, activity_type, activity_name, start_time, duration_ms, distance_km, calories, avg_hr, max_hr, steps, has_gps, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id, source, source_id) DO UPDATE SET
           date          = excluded.date,
           activity_type = excluded.activity_type,
           activity_name = excluded.activity_name,
           start_time    = excluded.start_time,
           duration_ms   = excluded.duration_ms,
           distance_km   = excluded.distance_km,
           calories      = excluded.calories,
           avg_hr        = excluded.avg_hr,
           max_hr        = excluded.max_hr,
           steps         = excluded.steps,
           has_gps       = MAX(has_gps, excluded.has_gps),
           updated_at    = datetime('now')`
      ).run(workoutUid, w.source, String(w.source_id), w.date,
        w.activity_type || null, w.activity_name || null, w.start_time || null,
        w.duration_ms != null ? Math.round(Number(w.duration_ms)) : null,
        w.distance_km != null ? Number(w.distance_km) : null,
        w.calories != null ? Math.round(Number(w.calories)) : null,
        w.avg_hr != null ? Math.round(Number(w.avg_hr)) : null,
        w.max_hr != null ? Math.round(Number(w.max_hr)) : null,
        w.steps != null ? Math.round(Number(w.steps)) : null,
        w.has_gps ? 1 : 0);
      // Resolve the server-side row id whether we inserted or upserted.
      const existing = db.prepare(
        `SELECT id FROM workouts WHERE user_id = ? AND source = ? AND source_id = ?`
      ).get(workoutUid, w.source, String(w.source_id));
      result.workouts.push({ client_id: w.client_id, server_id: existing?.id ?? r.lastInsertRowid });
    }

    // ── Settings (keyed by key, not ID) ──────────────────────────────────
    // SECURITY: server-only keys are rejected — clients can't overwrite admin config.
    if (u != null) {
      // The newer edit of a setting stays (its value is its one field): an
      // older change made offline no longer replaces a newer one. A setting
      // whose pushed change lost is written anyway (updated_at, the pull's
      // cursor), so the phone's next pull puts the newer one back.
      const taken = [];
      // Every setting edit meets the one here by the same rule, in
      // milliseconds (lib/setting-merge.js); a losing edit only moves
      // updated_at (the pull's cursor) so the phone's next pull brings the
      // winner back.
      // The goal settings this push sent, with the day and time of each: the
      // day's history keeps what the phone sent even when the live value
      // lost to a newer edit (below).
      const sentGoals = [];
      for (const s of settings) {
        if (!s || typeof s.key !== 'string' || !s.key) continue;
        if (isServerOnlyKey(s.key)) continue; // silently skip; don't tell client what's protected
        const existing = db.prepare('SELECT * FROM user_settings WHERE user_id = ? AND key = ?').get(u, s.key);
        // A secret is stored encrypted; the placeholder this phone was sent
        // for one leaves it be (TraceApps/cooktrace#92).
        const stored = s.deleted_at ? null : settingToStore(s.key, s.value, existing && !existing.deleted_at ? existing.value : null);
        if (stored === undefined) { result.settings.push({ key: s.key }); continue; }
        const sAt = editAt(s.updated_at);
        const at = Number.isFinite(sAt) ? sAt : receivedAt;
        const written = writeSetting(
          db, u, s.key,
          s.deleted_at ? { deleted: true } : { value: stored },
          at,
          // A copy with no readable time never brings a delete back.
          { mayRevive: Number.isFinite(sAt) }
        );
        if (written.kept && !s.deleted_at) taken.push(s.key);
        if (GOAL_HISTORY_SETTING_KEYS.has(s.key)) {
          sentGoals.push({ key: s.key, value: s.value, deleted: !!s.deleted_at, at, kept: !!written.kept });
        }
        result.settings.push({ key: s.key });
      }
      // Setup's birthday and gender belong on the account too (#269): an
      // app moving its local data to this account sends them this way.
      fillIfSetupAnswers(db, u, taken);

      // Effective-dated goal history the phone captured with no connection:
      // each row carries the configuration of its day, with the fields it
      // changed and when (field_times), so the day merges field by field as
      // the settings do. Fields the phone only carried (an older copy of
      // another device's setting) are left to the day's own history.
      const historyRows = (Array.isArray(goal_history) ? goal_history : []).slice(0, MAX_GOAL_HISTORY_ROWS);
      // The fields each day's pushed history already claimed. The settings
      // fallback below is only for days and fields these rows did not bring:
      // the same push's settings must not date them again from today's config.
      const carried = new Map();
      for (const h of historyRows) {
        if (!h || !isGoalHistoryDate(h.effective_date)) continue;
        let snapshot = h.snapshot;
        if (typeof snapshot === 'string') {
          try { snapshot = JSON.parse(snapshot); } catch { snapshot = null; }
        }
        let fieldTimes = h.field_times;
        if (typeof fieldTimes === 'string') {
          try { fieldTimes = JSON.parse(fieldTimes); } catch { fieldTimes = null; }
        }
        // The phone's clock set right, as every pushed edit's time is. Each
        // field's time goes through the same correction and bounds as the
        // row's, so a phone running ahead doesn't leave a claim in the
        // future while its settings are set right.
        const hAt = editAt(h.changed_at);
        const rowAt = Number.isFinite(hAt) ? hAt : receivedAt;
        const claimed = {};
        if (fieldTimes && typeof fieldTimes === 'object' && !Array.isArray(fieldTimes)) {
          for (const [field, raw] of Object.entries(fieldTimes)) {
            const ms = editAt(raw);
            claimed[field] = new Date(Number.isFinite(ms) ? ms : rowAt).toISOString();
          }
        }
        // The same day bound the direct routes use: a wrong clock can't file
        // the row under another day, and can't push the newest history date
        // far ahead. A write error aborts the push (the transaction rolls
        // back), so the phone doesn't confirm a day that wasn't saved.
        const date = boundGoalDate(u, h.effective_date, rowAt);
        const claims = Object.keys(claimed).length ? Object.keys(claimed) : GOAL_HISTORY_FIELDS;
        const day = carried.get(date) || new Set();
        for (const field of claims) day.add(field);
        carried.set(date, day);
        captureGoalSnapshot(u, {
          effectiveDate: date,
          changedAt: new Date(rowAt).toISOString(),
          source: 'client_sync',
          snapshot: snapshot && typeof snapshot === 'object' ? snapshot : null,
          fieldTimes: Object.keys(claimed).length ? claimed : null,
        });
        // The phone's own row keeps its date, so it can mark it sent.
        result.goal_history.push({ effective_date: h.effective_date });
      }

      // Goal settings sent without history (an app from before this feature,
      // or a phone whose day never reached the queue) still say what they
      // changed for their own day: each sent value, at its own time, whether
      // it won the live setting or lost to a newer one. Grouped by day and
      // field, so two changes on different days are not collapsed into one,
      // and a change to one field does not suppress another. A delete that
      // lost is not a change to the day's configuration.
      const sentDays = new Map();
      for (const change of sentGoals) {
        if (change.deleted && !change.kept) continue;
        const date = boundGoalDate(u, null, change.at);
        let day = sentDays.get(date);
        if (!day) { day = []; sentDays.set(date, day); }
        day.push(change);
      }
      for (const [date, changes] of sentDays) {
        const snapshot = currentGoalSnapshot(u);
        const fieldTimes = {};
        const already = carried.get(date);
        for (const change of changes) {
          const field = GOAL_HISTORY_FIELD_OF_SETTING[change.key];
          if (!field) continue;
          // This day's pushed history already says what the field became
          // then; the settings can't date it again from today's config.
          if (already?.has(field)) continue;
          // A delete that won leaves the default; a value keeps what was sent.
          if (!change.deleted) snapshot[field] = change.value;
          fieldTimes[field] = new Date(change.at).toISOString();
        }
        if (!Object.keys(fieldTimes).length) continue;
        captureGoalSnapshot(u, {
          effectiveDate: date,
          changedAt: new Date(Math.max(...changes.map(c => c.at))).toISOString(),
          source: 'client_sync',
          snapshot,
          fieldTimes,
        });
      }
    }
  });

  run();

  // Coaching messages written on the phone, each with the uuid it was made
  // with: one sent again (a retry after a lost answer) is stored once.
  // Deleting one's own message travels the same way.
  if (Array.isArray(req.body?.coach_messages) && u != null) {
    result.coach_messages = [];
    for (const m of req.body.coach_messages.slice(0, 200)) {
      const uuid = String(m?.uuid || '');
      try {
        if (m?.deleted_at) {
          result.coach_messages.push({ uuid, row: messageOut(deleteMessage(uuid, u)) });
          continue;
        }
        const p = pairingById(Number(m?.pairing_id));
        const out = createMessage(p, u, { uuid, body: m?.body, image: m?.image || null });
        if (out.created) notifyMessage(p, out.row, linkBase(req));
        result.coach_messages.push({ uuid, row: messageOut(out.row) });
      } catch (e) {
        result.coach_messages.push({ uuid, error: e.message, status: e.status || 500 });
      }
    }
  }

  // Answers to recommendations made on the phone (Accept works offline: the
  // goals changed there and went up with the settings).
  if (Array.isArray(req.body?.coach_answers) && u != null) {
    result.coach_answers = [];
    for (const a of req.body.coach_answers.slice(0, 200)) {
      try { result.coach_answers.push({ id: a?.id, row: answerRecommendation(a?.id, u, a || {}) }); }
      catch (e) { result.coach_answers.push({ id: a?.id, error: e.message, status: e.status || 500, ...(e.row ? { row: e.row } : {}) }); }
    }
  }

  logger.debug(`[sync] push: foods=${foods.length} meals=${meals.length} diary=${diary.length} activity=${activity.length} fasts=${fasts.length} wellness=${wellness.length} settings=${settings.length} goal_history=${goal_history.length} workouts=${workouts.length}`);
  // The server's clock, for the phone to stamp its next edits on.
  res.json({ ok: true, ...result, server_time: new Date().toISOString() });
}));

export default router;
