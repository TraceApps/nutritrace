import { writable, get, derived } from 'svelte/store';
import { pickInitialLocale } from '../i18n/index.js';
import { DB } from '../lib/db.js';
import { GOAL_HISTORY_FIELD_OF_SETTING, GOAL_HISTORY_SETTING_KEYS, goalDateInZone, goalSnapshot } from '../lib/goal-snapshot.js';
import { noteCoachingSignature } from './coaching.js';
import { FIRST_DAY_DEFAULT, resolveFirstDay } from '../lib/week.js';
import { FACTS_COLUMN_DEFAULT } from '../lib/facts-column.js';
import { regionalDefault, rememberInstanceDefaults } from '../lib/regional-defaults.js';
import { settingScope } from '../lib/setting-key.js';
import { REGIONAL_OPTIONS } from '../../server/lib/regional-options.js';

// Verbose settings sync logs gated on dev OR opt-in verbose mode
// (Settings → Diagnostics → Verbose diagnostic logging).
const _dlog = import.meta.env.DEV
  ? console.log
  : (...a) => { try { if (localStorage.getItem('nt:verboseLogging') === '1') console.log(...a); } catch {} };

// ── Settings categorization ────────────────────────────────────────────────
//
// USER_PREFS — synced to server, travel with the user across devices.
//   Includes nutrition prefs, units, integrations (creds), notifications.
//
// DEVICE_PREFS — local-only, never synced. Each device chooses its own value.
//   Reasons: form factor (sidebar vs bottom nav), screen lighting (dark/light
//   theme), performance (animations on/off per device), or device-specific
//   hardware (camera flashlight is meaningless on desktop).
//
// SERVER_ADMIN — server-only, never reach clients (filtered in
//   server/lib/server-only-keys.js). OAuth app credentials etc.
//
export const USER_PREFS = new Set([
  'energyUnit','mealNames','goals','goalTemplates','calorieGoalMode','calorieGoalFactor',
  'fastingEnabled','fastingDefaultHours','fastingNotifyOnGoal','fastingCustomPresets',
  'fastingScheduleEnabled','fastingScheduleTime','fastingScheduleDays','fastingScheduleGoal',
  'fastingScheduleLastFired',
  'visibleNutriments','nutrimentsOrder','customNutriments',
  'bodyStatsOrder','hiddenBodyStats','foodCategories','customUnits',
  'diaryShowNutritionBar','diaryTotalsMode','macroLegendMode',
  'diaryShowBrands','diaryShowTimestamps','diaryShowThumbnails',
  'diaryShowAllNutrients','dailyTargetsEnabled','diaryShowNutritionUnits','diaryShowMacroSummary',
  'diaryPromptQuantity','diaryShowPortionSize','diaryShowNotes','warnUnitMismatch','showUnitMetadata',
  'diaryShowCompletion',
  'diaryDefaultField',
  'diaryShowActivity','manualActivityPolicy','activityAutoEstimate','calorieAdjustFromActivity',
  'showQuickCalories','quickCaloriesDisplay',
  'foodsShowCategories','foodsShowLabels','foodsShowNotes','foodsShowThumbnails',
  'foodsShowYesterdayMeals','foodsYesterdayCollapsed','foodsSavedCollapsed','foodsSort','mealsSort','recipesSort',
  'foodsDefaultSource',
  'nutritionFactsColumn',
  'updateCheckInterval', // hours between checks: 1, 4, 12, 24, or 0 for manual only
  'barcodeBeep','cropPhotos',
  'offEnabled','offSearchLanguage','offSearchCountry','offUploadCountry','offImportPortion',
  'weightUnit','heightUnit','lengthUnit','distUnit','tempUnit',
  'waterGoalMl','waterUnit','waterContainers','waterShowInStats','waterShowInDiary',
  'dateFormat','timeFormat','timezone','firstDayOfWeek',
  'statsChartType','statsYZero','statsAvgLine','statsGoalLine','statsTrendLine','statsIncludeToday','statsShowEmptyDays',
  'statsMetricOrder','statsHiddenMetrics',
  // User profile (collected by Wizard, used for goal calculation; sync so multi-device
  // users see the same body profile)
  'gender','dob','height_cm','weight_kg','target_weight','activity','tdee',
  // Native local-mode profile fields (no auth → no users table; these stand in for
  // the server's full_name / nickname / avatar_url). In USER_PREFS so they're
  // captured by the local full-backup ZIP. In server mode they're unused.
  'localUserName','localUserNickname','localUserAvatar',
  'aiEnabled','aiProvider','aiApiKey','aiModel','aiBaseUrl','aiAssistantName','aiKeyVerified','quickLogEnabled','aiGoalInsights','smartLogVoiceLang',
  'usdaEnabled','usdaApiKey','offUsername','offPassword',
  'mealieEnabled','mealieBaseUrl','mealieApiToken',
  'tandoorEnabled','tandoorBaseUrl','tandoorApiToken',
  'cooktraceEnabled','cooktraceBaseUrl','cooktraceApiToken',
  'wellnessEnabled','fitbitEnabled','googleHealthEnabled','healthConnectEnabled','wellnessMetrics','workoutsEnabled',
  'mirrorWellnessWeight',
  'lifttraceOverlapFill',
  'wellnessSyncRange',
  'fitbitSyncMode','fitbitSyncInterval','fitbitSyncWindowStart','fitbitSyncWindowEnd',
  'googleHealthSyncMode','googleHealthSyncInterval','googleHealthSyncWindowStart','googleHealthSyncWindowEnd',
  'withingsEnabled','withingsSyncRange',
  'withingsSyncMode','withingsSyncInterval','withingsSyncWindowStart','withingsSyncWindowEnd',
  'garminEnabled','garminSyncRange',
  'garminSyncMode','garminSyncInterval','garminSyncWindowStart','garminSyncWindowEnd',
  'healthConnectSyncMode','healthConnectSyncInterval','healthConnectSyncWindowStart','healthConnectSyncWindowEnd',
  'defaultShareVisibility',
  // Notifications
  'notifLocalEnabled','notifPushService',
  'notifWaterReminders','notifWaterInterval','notifMealReminders','notifMealTimes',
  'notifGoalCelebrations','notifStepGoal',
  'notifWeighIn','notifWeighInTime',
  'notifBedtime','notifBedtimeTime','notifBedtimeWindDown','notifBedtimeWindDownMin','notifBedtimeSmart',
  'notifWeeklySummary','weeklySummaryDay','weeklySummaryTime',
  'notifWellnessAlerts','notifWorkoutSummary','notifSyncFailures',
  // Coaching (on unless turned off; the server sends these)
  'notifCoachMessage','notifCoachMessageEmail','notifCoachRecommendation','notifClientAnswer',
  'appriseUrl','appriseTag','gotifyUrl','gotifyToken','ntfyUrl','ntfyTopic','ntfyToken',
  // UI behavior prefs that should match across devices
  'accentColor','startPage','goalCelebrations','pageBanners','bannerStyle','bannerAnimation','language',
]);

// DEVICE_PREFS — local-only, never synced.
export const DEVICE_PREFS = new Set([
  'appearance',         // light/dark — depends on each device's lighting context
  'navStyle',           // bottom-nav makes no sense on desktop, sidebar makes none on phone
  'sidebarPersistent',  // form-factor specific
  'disableAnimations',  // performance pref tied to device speed
  'barcodeFlashlight',  // hardware-specific (no flashlight on desktop)
  'biometricLoginEnabled', // Android-only, per-device biometric unlock for sign-in
]);

// Backwards-compat alias — keeps existing .has(key) checks working without
// touching every call site. Equivalent to USER_PREFS.
const SERVER_SETTINGS = USER_PREFS;

// A change to one of the goal settings also records that day's goals, so a
// report on a past week can read the targets that were in effect then
// (server/lib/goal-history.js, app copy in lib/db-native.js).

/** The goal configuration as this device has it now. */
function _currentGoalSnapshot() {
  const values = {};
  for (const key of GOAL_HISTORY_SETTING_KEYS) values[key] = DB.getSetting(key, undefined);
  return goalSnapshot(values);
}

/** The goal configuration a batch is for: the values it set, on top of
 *  what this device has now, independent of how much of it was written. */
function _goalSnapshotForBatch(changed) {
  const values = {};
  for (const key of GOAL_HISTORY_SETTING_KEYS) values[key] = DB.getSetting(key, undefined);
  for (const [key, value] of Object.entries(changed)) values[key] = value;
  return goalSnapshot(values);
}

/** The fields a batch or a change claims, each with when it was made. */
function _goalFieldTimes(keys, at) {
  const out = {};
  for (const key of keys) {
    const field = GOAL_HISTORY_FIELD_OF_SETTING[key];
    if (field) out[field] = at;
  }
  return out;
}

// A setting from this phone goes into its SQLite copy at once (marked
// pending, so a pull doesn't overwrite it). A goal setting also records the
// day's goals for the server: the push may reach it after the day ended.
// Only the setting this write changed is claimed; the day it is for and the
// edit time come from the write itself.
async function _nativeSettingWrite(key, value, at) {
  const { dbUpsertSetting, dbCaptureGoalHistory } = await import('../lib/db-native.js');
  // The edit's own moment, so the queued row and its push name it (#335).
  const updatedAt = await dbUpsertSetting(key, value, at);
  if (GOAL_HISTORY_SETTING_KEYS.has(key)) {
    const madeOn = goalDateInZone(DB.getSetting('timezone', null));
    await dbCaptureGoalHistory(madeOn, { changedKeys: [key] });
  }
  return updatedAt;
}

import { isNative, getServerUrl, getAuthToken, apiUrl } from '../lib/platform.js';

function _settingsUrl() {
  return apiUrl('/api/settings');
}

function _authHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (isNative && getServerUrl()) {
    // Native server-connected mode: Bearer auth (cookies don't persist across
    // WebView reloads). Bearer requests are inherently CSRF-safe.
    const token = getAuthToken();
    if (token) h['Authorization'] = `Bearer ${token}`;
  } else if (!isNative) {
    // PWA cookie-based session: needs CSRF token on state-changing requests
    // when the server has user management active. The token is populated by
    // auth.js after /api/auth/me, and absent for unauthenticated / single-user
    // mode (in which case the server's CSRF middleware also skips the check).
    const csrf = localStorage.getItem('nt:csrf');
    if (csrf) h['X-CSRF-Token'] = csrf;
  }
  return h;
}

const _saveQueue = {};
// Track recently changed keys to protect from pull overwrites during race window
const _recentlyChanged = new Map(); // key → timestamp
export function isRecentlyChanged(key) {
  const ts = _recentlyChanged.get(key);
  return ts && Date.now() - ts < 10000; // 10-second protection window
}
// Suppress scheduleSave when loading settings from server (prevents feedback loop)
let _suppressSync = false;

/** Apply a server-sourced setting to localStorage + notify stores without pushing back */
export function _applySetting(key, value) {
  _suppressSync = true;
  DB.setSetting(key, value);
  _suppressSync = false;
}
/** A setting reset on the server: back to its default here, the stores
 *  following (wl:setting), nothing pushed back. */
export function _resetSetting(key) {
  if (DEVICE_PREFS.has(key)) return;
  _suppressSync = true;
  try {
    DB.removeSetting(key);
    window.dispatchEvent(new CustomEvent('wl:setting', { detail: { key } }));
  } finally { _suppressSync = false; }
}
function _isLoggedIn() { return !!localStorage.getItem('wl:userId'); }
function _shouldSyncToServer() { return _isLoggedIn() && !(isNative && !getServerUrl()); }
async function _serverRequestDeferred() {
  if (!isNative) return false;
  try {
    const { checkOnline } = await import('../lib/sync.js');
    return !(await checkOnline());
  } catch {
    return false;
  }
}
export function scheduleSave(key, value, at = new Date().toISOString()) {
  if (!SERVER_SETTINGS.has(key)) return;
  if (_suppressSync) return;
  clearTimeout(_saveQueue[key]);
  // The moment this change was made, kept in its retry too: a save sent after
  // a timeout must name the same edit time as the request that may have
  // reached the server. An older save arriving late therefore loses to a
  // newer edit instead of overwriting it.
  // The day and configuration this change is for, taken now with the change:
  // a save pushed just after midnight is still the evening's targets, and a
  // template applied, a pull or a goal changed while the request is out
  // can't rewrite what this day's goals were. The snapshot is what the queue
  // carries if the request doesn't get through.
  const changesGoals = GOAL_HISTORY_SETTING_KEYS.has(key);
  // The account's calendar day, not this device's: the server dates its own
  // captures the same way, so one edit resolves to one day everywhere.
  const madeOn = goalDateInZone(DB.getSetting('timezone', null));
  const madeAt = at || new Date().toISOString();
  const madeGoals = changesGoals ? _currentGoalSnapshot() : null;
  const madeFields = changesGoals ? _goalFieldTimes([key], madeAt) : null;
  // The account the change was made for: if another one is signed in by
  // the time it goes, it doesn't go (it would land in that account).
  const forUser = _userKey();
  _saveQueue[key] = setTimeout(async () => {
    if (_userKey() !== forUser) return;
    // Try direct push to server (fast path when online)
    if (!_shouldSyncToServer()) return;
    if (await _serverRequestDeferred()) {
      _dlog(`[settings] deferring ${key} push — server is currently unreachable`);
      return;
    }

    // Snapshot the row's updated_at BEFORE the network push so the
    // mark-synced step afterward can detect if the user re-edited the same
    // setting during the round-trip and leave the row pending for the next
    // sync. Without this, mid-flight re-edits get silently overwritten by
    // a later pull (see dbMarkSettingsSynced for the full race description).
    let snapshotUpdatedAt = null;
    if (isNative) {
      try {
        const { dbGetSettingUpdatedAt } = await import('../lib/db-native.js');
        snapshotUpdatedAt = await dbGetSettingUpdatedAt(key);
      } catch {}
    }

    try {
      const url = _settingsUrl();
      _dlog(`[settings] pushing ${key}=${JSON.stringify(value)} to ${url}`);
      const res = await fetch(url, {
        method: 'PUT',
        credentials: 'include',
        headers: _authHeaders(),
        body: JSON.stringify({
          key, value, changed_at: madeAt, client_now: new Date().toISOString(),
          ...(changesGoals ? { effective_date: madeOn } : {}),
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`Server responded ${res.status}`);
      _dlog(`[settings] pushed ${key} to server OK`);
      // If direct push succeeded on native, mark as synced so differential
      // sync skips it. Conditional on the snapshot updated_at matching the
      // row's current updated_at — if the user re-edited during the push,
      // the WHERE clause won't match and the row stays pending.
      if (isNative && snapshotUpdatedAt) {
        try {
          const { dbMarkSettingsSynced } = await import('../lib/db-native.js');
          await dbMarkSettingsSynced([{ key, updated_at: snapshotUpdatedAt }]);
        } catch {}
      }
    } catch (e) {
      console.warn(`[settings] direct push failed for ${key}:`, e.message);
      // Native: leave it 'pending' in local SQLite, differential sync pushes
      // it later. Web: the browser has no such table, so the change would be
      // lost at the next pull; hand it to the offline queue instead (#211).
      if (!isNative) {
        try {
          const { queueSetting } = await import('../lib/offline-api.js');
          await queueSetting(key, value, madeAt);
          if (changesGoals) {
            const { queueGoalHistory } = await import('../lib/offline-api.js');
            await queueGoalHistory(madeOn, madeGoals, { changedAt: madeAt, fieldTimes: madeFields });
          }
        } catch { /* nothing more to try */ }
      }
    }
  }, 600);
}

/**
 * Bulk-set many settings at once with a SINGLE server push.
 *
 * Used by onboarding flows (Wizard) where ~15 settings get written in
 * sequence. Without this, each individual write would fire the global
 * wl:setting listener and trigger its own debounced server push,
 * resulting in 15 separate API calls within a second.
 *
 * Behavior:
 *  - Writes all keys to localStorage (with wl:setting events suppressed
 *    to avoid the listener echoing them as individual server pushes)
 *  - Native: writes all keys to local SQLite user_settings as 'pending'
 *  - Fires a single bulk API call to PUT /api/settings/bulk
 *  - After the API call, marks all keys as 'synced' in native SQLite
 *  - DEVICE_PREFS and SERVER_ADMIN keys are silently filtered out
 */
export async function bulkSet(settingsObj) {
  if (!settingsObj || typeof settingsObj !== 'object') return;
  const entries = Object.entries(settingsObj);
  if (entries.length === 0) return;

  // Filter to USER_PREFS only
  const userPrefEntries = entries.filter(([k]) => USER_PREFS.has(k));
  // One request, one moment: every key of the batch is edited at the time
  // the batch was made, and its retry keeps that time too. The day this
  // batch is for; one request, so one snapshot (below), taken as soon as
  // the batch is applied, never after the network has been waited on.
  const madeOn = goalDateInZone(DB.getSetting('timezone', null));
  const madeAt = new Date().toISOString();
  const goalKeys = userPrefEntries.map(([key]) => key).filter(key => GOAL_HISTORY_SETTING_KEYS.has(key));
  const changesGoals = goalKeys.length > 0;

  // Step 1: write to localStorage WITH suppressSync so the global listener
  // doesn't fire individual debounced pushes for each key
  _suppressSync = true;
  try {
    for (const [key, value] of entries) {
      DB.setSetting(key, value);
    }
  } finally {
    _suppressSync = false;
  }

  // The batch as it now stands, taken here from the values it set (not from
  // how much of them happened to be written): a pull, another edit, midnight
  // or a failed local write during the request below must not change what
  // this day's goals were.
  const madeGoals = changesGoals
    ? _goalSnapshotForBatch(Object.fromEntries(userPrefEntries.filter(([key]) => GOAL_HISTORY_SETTING_KEYS.has(key))))
    : null;
  const madeFields = changesGoals ? _goalFieldTimes(goalKeys, madeAt) : null;

  // Step 2: native — write all USER_PREFS to local SQLite as pending. Capture
  // the per-key updated_at so the mark-synced step after the bulk push can
  // detect mid-flight re-edits and leave them pending for the next sync.
  const snapshotByKey = new Map();
  if (isNative && userPrefEntries.length > 0) {
    try {
      const { dbUpsertSetting, dbCaptureGoalHistory } = await import('../lib/db-native.js');
      for (const [key, value] of userPrefEntries) {
        const updatedAt = await dbUpsertSetting(key, value, madeAt);
        snapshotByKey.set(key, updatedAt);
      }
      // After every key is written, so the day's snapshot is the complete
      // template, not the half of it written so far; only the goal keys the
      // batch touched are claimed.
      if (changesGoals) await dbCaptureGoalHistory(madeOn, { changedKeys: goalKeys });
    } catch (e) {
      console.warn('[settings] bulk native upsert failed:', e.message);
    }
  }

  // Step 3: single bulk API call. Any way it doesn't get through — a known
  // offline server, a failed request, a refused answer — takes the same
  // path: the browser hands the whole batch (and its day) to the offline
  // queue, so nothing of the template is lost.
  if (!_shouldSyncToServer() || userPrefEntries.length === 0) return;
  const queueForLater = async () => {
    if (isNative) return; // native rows stay pending in SQLite for the next sync
    try {
      const { queueSetting, queueGoalHistory } = await import('../lib/offline-api.js');
      for (const [key, value] of userPrefEntries) await queueSetting(key, value, madeAt);
      if (changesGoals) {
        await queueGoalHistory(madeOn, madeGoals, { changedAt: madeAt, fieldTimes: madeFields });
      }
    } catch { /* nothing more to try */ }
  };
  if (await _serverRequestDeferred()) {
    _dlog(`[settings] deferring bulk push — server is currently unreachable`);
    await queueForLater();
    return;
  }
  try {
    const url = _settingsUrl() + '/bulk';
    const bulkObj = Object.fromEntries(userPrefEntries);
    _dlog(`[settings] bulk pushing ${userPrefEntries.length} keys`);
    const res = await fetch(url, {
      method: 'PUT',
      credentials: 'include',
      headers: _authHeaders(),
      body: JSON.stringify({
        settings: bulkObj, changed_at: madeAt, client_now: new Date().toISOString(),
        ...(changesGoals ? { effective_date: madeOn } : {}),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Server responded ${res.status}`);
    _dlog(`[settings] bulk pushed ${userPrefEntries.length} keys OK`);
    // Mark all keys as synced in native SQLite, gated on the snapshot
    // updated_at matching so any mid-flight re-edits stay pending.
    if (isNative && snapshotByKey.size > 0) {
      try {
        const { dbMarkSettingsSynced } = await import('../lib/db-native.js');
        await dbMarkSettingsSynced(
          [...snapshotByKey.entries()].map(([key, updated_at]) => ({ key, updated_at }))
        );
      } catch {}
    }
  } catch (e) {
    console.warn('[settings] bulk push failed:', e.message);
    await queueForLater();
  }
}

/**
 * Called after login/auth-check. Fetches all server settings and populates
 * localStorage + notifies all stores via wl:setting events.
 *
 * On native, ALSO writes each setting to the native SQLite user_settings
 * table so background workers (ReminderWorker, etc.) read fresh values.
 * Without this, WorkManager would see stale or missing settings even after
 * the JS app pulls everything from the server.
 */
// Settings changed on this phone and not sent yet: the newer ones, kept
// when the server's come down. Only while the phone's copy is this
// account's (before, its rows can be the last account's).
async function _unsentSettingKeys(forUser) {
  try {
    const la = await import('../lib/local-account.js');
    if (!la.localCopyIsCurrent(forUser)) return new Set();
    const { dbGetPendingSettings } = await import('../lib/db-native.js');
    return new Set((await dbGetPendingSettings()).map(s => s.key));
  } catch { return new Set(); }
}

async function _mirrorServerSettings(serverSettings, forUser) {
  const la = await import('../lib/local-account.js');
  if (!(await la.whenLocalCopyIsCurrent(forUser))) return;
  // Checked before every write, as sync does: once another account signs
  // in (the account generation moves), nothing more goes into the copy.
  const gen = la.accountGeneration();
  const live = () => la.accountGeneration() === gen && la.localCopyIsCurrent(forUser)
    && Number(localStorage.getItem('wl:userId')) === forUser;
  if (!live()) return;
  try {
    const { dbMirrorSetting } = await import('../lib/db-native.js');
    for (const [key, value] of Object.entries(serverSettings)) {
      if (DEVICE_PREFS.has(key)) continue;
      if (!live()) return;
      await dbMirrorSetting(key, value);
    }
  } catch (e) {
    console.warn('[settings] native SQLite mirror failed:', e.message);
  }
}

export async function loadServerSettings() {
  if (!_shouldSyncToServer()) return;
  if (await _serverRequestDeferred()) return;
  try {
    const res = await fetch(_settingsUrl(), { credentials: 'include', headers: _authHeaders(), signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    // Coaching rides along as a header: a new request or an ended pairing
    // shows up here without a request of its own (stores/coaching.js).
    try { noteCoachingSignature(res.headers.get('X-NT-Coaching')); } catch { /* older server */ }
    const serverSettings = await res.json();
    const forUser = Number(localStorage.getItem('wl:userId'));
    const unsent = isNative ? await _unsentSettingKeys(forUser) : new Set();
    _suppressSync = true; // Don't push these back to server

    // Write all to localStorage (PWA + native JS layer). Pass force=true so
    // the wl:setting event fires even when localStorage values match: this
    // is the post-logout-then-relogin case where in-memory stores were
    // re-initialized with defaults but the per-user-scoped localStorage
    // entries survived the logout. Without the forced dispatch, subscribed
    // components (Trace FAB, Wellness section, theme application, etc.)
    // never get woken up to re-read the now-correct values.
    //
    // CRITICAL: skip DEVICE_PREFS keys. These are local-only (form-factor or
    // hardware specific) and should never be overwritten by server values.
    // Stale rows can exist from before the device-pref filter was added on
    // the write path — without this filter every settings poll would
    // overwrite a phone's `sidebarPersistent: true` with the desktop's
    // `false`, and the persistent-sidebar toggle would silently turn off.
    for (const [key, value] of Object.entries(serverSettings)) {
      if (DEVICE_PREFS.has(key)) continue;
      if (unsent.has(key)) continue; // changed here, not sent yet: the newer value
      DB.setSetting(key, value, true);
    }

    _suppressSync = false;

    // Native: also mirror into the native SQLite user_settings table so the
    // WorkManager / background workers have access to fresh values. Mark as
    // 'synced' so the differential sync doesn't try to re-push them.
    // Same DEVICE_PREFS skip as the localStorage loop above.
    // Only once the phone's copy is this account's (lib/local-account.js):
    // before, it can still hold the previous account's unsent settings. In
    // the background, so signing in never waits on the check.
    if (isNative) _mirrorServerSettings(serverSettings, forUser).catch(() => {});

    // After settings are written to localStorage, force-apply the theme
    // settings directly to the DOM. The reactive `$: applyAccentColor(…)`
    // in App.svelte only fires when Svelte sees the store value change —
    // if the in-memory store value matches what the server returned, the
    // reactive skips, leaving the document still styled with whatever was
    // applied previously (or defaults, on the post-login first-paint).
    // Calling apply* here guarantees the document picks up the right
    // values whether or not Svelte's reactive system fires.
    try {
      if (typeof window !== 'undefined') {
        const accent = DB.getSetting('accentColor', 'mint');
        const appearanceVal = DB.getSetting('appearance', 'system');
        applyAccentColor(accent);
        applyAppearance(appearanceVal);
      }
    } catch {}

    // Days saved without a unit get the ones this account shows them in.
    import('../lib/body-stats-tagging.js').then(m => m.tagBodyStatUnits()).catch(() => {});
  } catch { _suppressSync = false; }
}

/**
 * Creates a Svelte store backed by a DB setting.
 * Syncs with the 'wl:setting' window event so changes in one
 * component are immediately reflected everywhere.
 */
// ── Global wl:setting listener — catches direct DB.setSetting() calls ──────
// Some legacy code paths write settings via DB.setSetting() directly instead
// of going through a store's .set(). Without this listener, those writes
// would never trigger a server push for USER_PREFS keys, leaving the server
// (and other devices) out of sync. This single listener fixes all bypass
// call sites at once without touching them individually.
//
// The store-based path also fires this listener, but scheduleSave() is
// debounced (600ms) on a per-key basis, so the duplicate trigger is harmless
// — only the latest call wins. The early-exit in DB.setSetting() further
// prevents unnecessary re-entry when the value is unchanged.
if (typeof window !== 'undefined') {
  window.addEventListener('wl:setting', (e) => {
    const key = e.detail?.key;
    if (!key) return;
    if (!USER_PREFS.has(key)) return;        // device-only or unknown key — skip
    if (_suppressSync) return;                // server-sourced update — don't echo
    const value = DB.getSetting(key, undefined);
    // The moment this edit was made: shared by the native row and the save.
    const at = new Date().toISOString();
    _recentlyChanged.set(key, Date.now());
    // Native: write to local SQLite immediately (marks as pending for sync protection)
    // Not while the phone's copy may still be the previous account's.
    if (isNative) {
      import('../lib/local-account.js').then(async la => {
        if (!la.localCopyIsCurrent()) return;
        await _nativeSettingWrite(key, value, at);
      }).catch(() => {});
    }
    scheduleSave(key, value, at);
  });
}

// Every setting store, so they can all be read again for another account
// (reloadSettingStores). Settings are kept per account in this app's
// storage (lib/db.js), but a store holds the value it read when the app
// started; without this, the next account to sign in saw the last one's
// values (goals, meal names, keys...) and could save them as its own.
const _settingStores = [];
const _userKey = () => { try { return localStorage.getItem('wl:userId') || ''; } catch { return ''; } };
let _storesUser = _userKey();

/** Read every setting store again if the signed-in account changed (or
 *  `force`), and drop the last account's changes still waiting to go to
 *  the server. Values are set straight into the stores: nothing is
 *  written or sent. */
export function reloadSettingStores({ force = false } = {}) {
  const now = _userKey();
  if (!force && now === _storesUser) return false;
  _storesUser = now;
  for (const k of Object.keys(_saveQueue)) { clearTimeout(_saveQueue[k]); delete _saveQueue[k]; }
  _recentlyChanged.clear();
  for (const { key, defaultValue, store } of _settingStores) store.set(DB.getSetting(key, _resolve(defaultValue)));
  return true;
}

// A store's default may be a function, worked out each time it's needed:
// the regional ones follow the server's defaults and this device's locale
// (regionalStore, below).
const _resolve = d => (typeof d === 'function' ? d() : d);

function createSettingStore(key, defaultValue) {
  const store = writable(DB.getSetting(key, _resolve(defaultValue)));
  _settingStores.push({ key, defaultValue, store });

  window.addEventListener('wl:setting', (e) => {
    if (e.detail && e.detail.key === key) {
      const next = DB.getSetting(key, _resolve(defaultValue));
      const prev = get(store);
      // Only update if the value actually changed. Without this guard,
      // the 30s settings poll (loadServerSettings dispatches force=true
      // on every key) would re-set every store with identical values,
      // firing all subscribers, which makes reactive blocks like
      // `$: meals = $mealNames` re-evaluate and any in:transition'd
      // children flash on every poll.
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        store.set(next);
      }
    }
  });

  return {
    subscribe: store.subscribe,
    set(value) {
      // Skip if value hasn't changed (prevents $: reactive statements from flooding on mount)
      const current = DB.getSetting(key, _resolve(defaultValue));
      if (JSON.stringify(current) === JSON.stringify(value)) {
        store.set(value); // still update store in case it's stale
        return;
      }
      DB.setSetting(key, value);
      store.set(value);
      if (_suppressSync) return; // Server-sourced update — don't push back
      const at = new Date().toISOString();
      _recentlyChanged.set(key, Date.now());
      // On native: write to local SQLite immediately (marks as pending for sync protection)
      if (isNative && SERVER_SETTINGS.has(key)) {
        _nativeSettingWrite(key, value, at).catch(() => {});
      }
      scheduleSave(key, value, at);
    },
    update(fn) {
      const current = DB.getSetting(key, _resolve(defaultValue));
      this.set(fn(current));
    },
    get() {
      return get(store);
    }
  };
}

// ── Regional defaults (nutritrace#326) ───────────────────────────────────
// Language, units, date and time, and food search start, for someone who
// never chose, from the server's defaults (Settings > Users), else this
// device's locale, else `fallback`. Their own choice always wins, and the
// default is never saved as theirs.

/** Whose defaults: the server's, as settings are kept per server (the
 *  Android app can switch servers; lib/setting-key.js). */
export function instanceDefaultsScope() {
  return settingScope();
}

/** What a regional setting nobody chose shows. */
export function regionalFallback(key, fallback) {
  // Not a setting with a default here (the units: server/lib/regional-options.js).
  if (!REGIONAL_OPTIONS[key]) return fallback;
  return regionalDefault(key, fallback, { scope: instanceDefaultsScope(), allowed: REGIONAL_OPTIONS[key]?.values || null });
}

/** A regional setting as it shows: the person's choice, else the default.
 *  For code that reads settings outside the stores. */
export function regionalSetting(key, fallback) {
  return DB.getSetting(key, regionalFallback(key, fallback));
}

function regionalStore(key, fallback) {
  return createSettingStore(key, () => regionalFallback(key, fallback));
}

/**
 * The server's defaults, kept for offline, and every store showing a
 * default (nobody chose) moved to them at once. Nothing is written into
 * the account or sent.
 */
export function applyInstanceDefaults(values) {
  if (!rememberInstanceDefaults(values, instanceDefaultsScope())) return false;
  for (const { key, defaultValue, store } of _settingStores) {
    if (typeof defaultValue === 'function') store.set(DB.getSetting(key, defaultValue()));
  }
  return true;
}

/** Ask the server for its defaults (signed in or not). Offline, the last
 *  ones stay. In the Android app's Local mode there's no server: the
 *  phone's locale alone. */
export async function loadInstanceDefaults() {
  if (isNative && !getServerUrl()) return;
  try {
    const res = await fetch(apiUrl('/api/app-config/defaults'), { credentials: 'include', signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const body = await res.json();
    applyInstanceDefaults(body?.values || {});
  } catch { /* offline: the last ones stay */ }
}

export const appearance       = createSettingStore('appearance',       'system');
// The browser or phone's own language until one is chosen (#323).
export const language          = regionalStore('language',          pickInitialLocale);
export const energyUnit        = regionalStore('energyUnit',       'kcal');
export const mealNames         = createSettingStore('mealNames',        ['Breakfast','Lunch','Dinner','Snacks']);
export const goals             = createSettingStore('goals',            {});
export const goalTemplates     = createSettingStore('goalTemplates',    []);
export const calorieGoalMode   = createSettingStore('calorieGoalMode',   'fixed');  // 'fixed' | 'dynamic' | 'adaptive'
// Intermittent-fasting tracker — opt-in widget on the Diary plus a Stats card.
export const fastingEnabled    = createSettingStore('fastingEnabled',    false);
export const fastingDefaultHours = createSettingStore('fastingDefaultHours', 16);
export const fastingNotifyOnGoal = createSettingStore('fastingNotifyOnGoal', true);
// User-saved custom presets ({name, hours}), max 3 entries.
export const fastingCustomPresets = createSettingStore('fastingCustomPresets', []);
// Recurring schedule — auto-starts a fast at fastingScheduleTime on the
// days in fastingScheduleDays (0=Sun .. 6=Sat). Server tick triggers when
// connected; on-app-open backstop catches the case in local-only mode.
export const fastingScheduleEnabled = createSettingStore('fastingScheduleEnabled', false);
export const fastingScheduleTime    = createSettingStore('fastingScheduleTime',    '20:00');
export const fastingScheduleDays    = createSettingStore('fastingScheduleDays',    [0,1,2,3,4,5,6]);
export const fastingScheduleGoal    = createSettingStore('fastingScheduleGoal',    16);
// Idempotency guard — records the last YYYY-MM-DD the schedule fired so
// the same day doesn't double-start (both client and server triggers
// honor this, and the active-fast 409 on /start is the belt-and-suspenders).
export const fastingScheduleLastFired = createSettingStore('fastingScheduleLastFired', null);
export const calorieGoalFactor = createSettingStore('calorieGoalFactor', 1.0);      // 0.80 | 1.00 | 1.20
export const visibleNutriments = createSettingStore('visibleNutriments', null);
export const nutrimentsOrder   = createSettingStore('nutrimentsOrder',  []);
export const customNutriments  = createSettingStore('customNutriments', []);
export const bodyStatsOrder    = createSettingStore('bodyStatsOrder',   []);
export const hiddenBodyStats   = createSettingStore('hiddenBodyStats',  []);
export const foodCategories    = createSettingStore('foodCategories',   []);
// Custom units the user has added on top of the built-in catalog. Each
// entry is { abbr, full }. They show in the UnitPicker's "Custom" group
// at the top of the popover. They are NOT mass-convertible — picking a
// custom unit falls back to the pure-portion-ratio scaling path. Managed
// in Settings → Foods → Custom Units.
export const customUnits       = createSettingStore('customUnits',      []);

// Display prefs used in multiple pages
export const diaryShowNutritionBar = createSettingStore('diaryShowNutritionBar', true);
export const diaryTotalsMode      = createSettingStore('diaryTotalsMode', 'consumed'); // 'consumed' | 'remaining'
export const macroLegendMode      = createSettingStore('macroLegendMode', 'percent');  // 'percent' | 'grams' — MacroRing legend under the ring on the Nutrition Summary sheet
export const diaryShowBrands        = createSettingStore('diaryShowBrands',        true);
export const diaryShowTimestamps    = createSettingStore('diaryShowTimestamps',     false);
export const diaryShowThumbnails    = createSettingStore('diaryShowThumbnails',     true);
export const diaryShowAllNutrients  = createSettingStore('diaryShowAllNutrients',   false);
export const dailyTargetsEnabled   = createSettingStore('dailyTargetsEnabled', false); // recommended targets from the profile on the Nutrition Summary only; a goal set in Goals wins
export const diaryShowNutritionUnits= createSettingStore('diaryShowNutritionUnits', true);
export const diaryShowMacroSummary  = createSettingStore('diaryShowMacroSummary',   true);
export const diaryPromptQuantity    = createSettingStore('diaryPromptQuantity',     true);
// Issues #69 + #70: opt-in master toggle that exposes the nutrition basis,
// serving units, and density UI in the Food Editor + on the Add to Diary
// sheet + on the Foods list row. Default off so users who don't need the
// extra fields aren't distracted by them. Reactive gate at call sites:
//   show = $showUnitMetadata || $warnUnitMismatch
// so users who already opted into the warning toggle (the most likely
// signal of intent for this feature) automatically keep the UI without a
// migration. FoodEditor additionally shows the fields when the food being
// edited already has any of them populated, so a user can never lose
// access to edit or clear their own data.
export const showUnitMetadata       = createSettingStore('showUnitMetadata',        false);
// Sub-feature of showUnitMetadata: warning when the picked unit's system
// (mass vs volume) doesn't match the food's nutrition_basis AND no density
// is set on the food. Default off so duplaja-style users who weigh
// everything in grams don't get nagged; maxerbox-style accuracy-conscious
// users flip it on for the guard. This toggle is also the auto-on trigger
// for showUnitMetadata above, so flipping warnUnitMismatch on lights up
// the full editor UI without two separate toggles.
export const warnUnitMismatch       = createSettingStore('warnUnitMismatch',        false);
export const diaryShowPortionSize   = createSettingStore('diaryShowPortionSize',    false);
// Quick Calories — Fitbit-style "punch in just kcal" entry per meal. Bolt
// button on each meal section opens the QuickCaloriesSheet. Default ON for
// discoverability on upgrade; users who don't want it can hide the button.
// Display mode toggles whether multiple per-meal entries collapse to one
// summed row ('summed', default) or render as separate rows ('separate').
// Issue #42 (roseyhead).
export const showQuickCalories      = createSettingStore('showQuickCalories',       true);
export const quickCaloriesDisplay   = createSettingStore('quickCaloriesDisplay',    'summed');
export const diaryShowNotes         = createSettingStore('diaryShowNotes',          true);
// #207: master toggle for every completion surface (day + per-meal).
// Off by default. When on: the day-completion toggle appears in the
// date bar, WeekStrip + DatePicker badges render, Statistics gains a
// completion KPI + x-axis tick dots, meal cards get per-meal checks,
// day-close confirms empty-and-unmarked meals, and the bedtime + weekly
// summary hooks activate on the server / native side too. Off: every
// surface reverts to what NT looked like before #207 landed.
export const diaryShowCompletion = createSettingStore('diaryShowCompletion', false);
// #224: which box the add and edit sheets put the cursor in, 'servings'
// (Number of Servings) or 'portion' (Serving Size).
export const diaryDefaultField = createSettingStore('diaryDefaultField', 'servings');

// Desktop diary redesign — right-rail widget visibility. Each widget
// can be independently hidden by the user. Defaults show everything so
// a fresh install feels complete; power users trim to their taste in
// Settings → Diary → Desktop rail widgets.
// Force-mobile layout: when true, the desktop breakpoints (two-pane
// Settings, Diary right rail, week strip, etc.) are all gated off
// even at wide viewport widths so users who prefer the mobile
// pattern on their desktop get exactly that.
export const forceMobileLayout         = createSettingStore('forceMobileLayout',         false);

export const diaryRailShowSummary      = createSettingStore('diaryRailShowSummary',       true);
export const diaryRailShowWater        = createSettingStore('diaryRailShowWater',         true);
export const diaryRailShowBodyStats    = createSettingStore('diaryRailShowBodyStats',     true);
export const diaryRailShowActivity     = createSettingStore('diaryRailShowActivity',      true);
export const diaryRailShowNotes        = createSettingStore('diaryRailShowNotes',         true);

// Activity logging (issue #3 — opt-in calorie-burn entry that offsets daily goal)
export const diaryShowActivity      = createSettingStore('diaryShowActivity',        false);
export const manualActivityPolicy   = createSettingStore('manualActivityPolicy',     'wearable_wins'); // 'wearable_wins' | 'manual_wins' | 'additive'
export const activityAutoEstimate   = createSettingStore('activityAutoEstimate',     false);
export const calorieAdjustFromActivity = createSettingStore('calorieAdjustFromActivity', false);

export const foodsShowCategories    = createSettingStore('foodsShowCategories',    true);
export const foodsShowLabels        = createSettingStore('foodsShowLabels',        true);
export const foodsShowNotes         = createSettingStore('foodsShowNotes',         true);
export const foodsShowThumbnails    = createSettingStore('foodsShowThumbnails',    true);
export const foodsShowYesterdayMeals= createSettingStore('foodsShowYesterdayMeals',true);
// Foods → Meals tab: per-section collapse state (only takes effect when both Yesterday and Saved
// sections are visible — i.e. yesterday has items + user is in pick mode). Default expanded.
export const foodsYesterdayCollapsed= createSettingStore('foodsYesterdayCollapsed',false);
export const foodsSavedCollapsed    = createSettingStore('foodsSavedCollapsed',    false);
// Sort order is per-tab so users can pick e.g. Recently Used for Foods (where
// they speed-log) and Alphabetical for Recipes (where they browse a curated
// library). Each defaults to 'alpha' to preserve the original behaviour.
export const foodsSort              = createSettingStore('foodsSort',              'alpha');
export const mealsSort              = createSettingStore('mealsSort',              'alpha');
export const recipesSort            = createSettingStore('recipesSort',            'alpha');
// Default source chip on the Foods page. 'local' preserves the historical
// implicit behaviour (My Foods first — optimises for "log a food I've
// eaten before"); users who spend more time discovering new foods can
// switch to 'all' to fan out across OFF/USDA/Mealie every visit
// (requested via #128). Foods.svelte reads this on mount and initialises
// searchSource from it.
export const foodsDefaultSource     = createSettingStore('foodsDefaultSource',     'local');
// Right-hand column of the Nutrition Facts label: 'dv' (% Daily Value) or
// 'per100' (Per 100 g / 100 ml), #297. See lib/facts-column.js.
export const nutritionFactsColumn   = createSettingStore('nutritionFactsColumn',   FACTS_COLUMN_DEFAULT);

// Hours between automatic update checks. 0 = manual only (Settings →
// Updates → Check now is the only way). Also gates the visibility-change
// re-check trigger in App.svelte. #updates-cadence-settable.
export const updateCheckInterval    = createSettingStore('updateCheckInterval',    4);

export const barcodeBeep            = createSettingStore('barcodeBeep',            false);
export const barcodeFlashlight      = createSettingStore('barcodeFlashlight',      false);
export const biometricLoginEnabled  = createSettingStore('biometricLoginEnabled',  false);
export const cropPhotos             = createSettingStore('cropPhotos',             false);
// OFF search is enabled by default — it's the public crowd-sourced food
// database and the primary search source. Users who don't want their queries
// hitting OFF servers (privacy / offline-first) can disable it.
export const offEnabled             = createSettingStore('offEnabled',             true);
export const offSearchLanguage      = regionalStore('offSearchLanguage',      'en');
export const offSearchCountry       = regionalStore('offSearchCountry',       'World');
export const offUploadCountry       = createSettingStore('offUploadCountry',       'Auto');
export const offImportPortion       = createSettingStore('offImportPortion',       'per100g');

export const accentColor = createSettingStore('accentColor', 'mint');

/** Apply accent color — supports named presets and custom hex (#rrggbb) */
// Track what's currently applied so periodic re-applies (every 30s settings
// poll, on tab visibilitychange, after login) don't unnecessarily mutate the
// DOM and cause a visible flash. Only the first call OR a real change does
// the work.
let _lastAppliedAccent = null;
export function applyAccentColor(value) {
  if (value === _lastAppliedAccent) {
    accentColor.set(value);
    return;
  }
  _lastAppliedAccent = value;
  const isHex = /^#[0-9a-fA-F]{6}$/.test(value);
  // Clear any previously injected custom vars
  ['--accent','--accent-2','--accent-dim','--accent-text'].forEach(v =>
    document.documentElement.style.removeProperty(v));
  if (value === 'mint') {
    document.documentElement.removeAttribute('data-accent');
  } else if (isHex) {
    // Custom hex: remove data-accent and inject CSS vars directly
    document.documentElement.removeAttribute('data-accent');
    const r = parseInt(value.slice(1,3), 16);
    const g = parseInt(value.slice(3,5), 16);
    const b = parseInt(value.slice(5,7), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    document.documentElement.style.setProperty('--accent',      value);
    document.documentElement.style.setProperty('--accent-2',    value);
    document.documentElement.style.setProperty('--accent-dim',  `rgba(${r},${g},${b},0.15)`);
    document.documentElement.style.setProperty('--accent-text', lum > 0.55 ? '#0A0B0F' : '#FFFFFF');
  } else {
    document.documentElement.setAttribute('data-accent', value);
  }
  // Tint the browser-chrome tab bar to match the accent. Chromium
  // reads <meta name="theme-color"> and paints the address-bar strip
  // (and the top of the focused tab on Android) with it, so multi-
  // instance self-hosters can spot which install a tab belongs to at
  // a glance. Favicon stays the branded NT logo (issue #108 pushback).
  _applyThemeColor(value);
  accentColor.set(value);
}

/** Resolve any accent value (named, hex, or fallback) to a hex string.
 *  Kept simple so we don't have to import the full picker metadata. */
function _accentToHex(value) {
  if (typeof value !== 'string') return null;
  if (/^#[0-9a-fA-F]{6}$/.test(value)) return value;
  // Names match ACCENT_COLORS in Settings.svelte's picker; both files
  // must stay in sync when accents are added.
  const NAMED = {
    mint:   '#4FFFB0', blue:  '#4FC3F7', red:    '#FF7070',
    purple: '#CE93D8', orange:'#FFB547', teal:   '#4DD0E1',
    pink:   '#F48FB1', yellow:'#FFF176', indigo: '#9FA8DA',
    lime:   '#C5E1A5', rose:  '#FF80AB', cyan:   '#80DEEA',
  };
  return NAMED[value] || null;
}

function _applyThemeColor(accentValue) {
  const hex = _accentToHex(accentValue);
  if (!hex) return; // Unrecognised — leave whatever applyAppearance set.
  const meta = document.getElementById('theme-color-meta');
  if (meta) meta.content = hex;
}

/** Apply an appearance change and update the DOM + theme-color meta */
let _lastAppliedAppearance = null;
export function applyAppearance(value) {
  if (value === _lastAppliedAppearance) {
    appearance.set(value);
    return;
  }
  _lastAppliedAppearance = value;
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = value === 'dark' || (value === 'system' && prefersDark);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  // Re-apply the accent-tinted browser-chrome color; falling back to
  // the bg-based colour only when no accent is loaded yet (very early
  // boot). Without this, changing appearance would stomp the accent
  // tint until the user touched the accent picker again.
  const accentHex = _accentToHex(_lastAppliedAccent);
  const meta = document.getElementById('theme-color-meta');
  if (meta) meta.content = accentHex || (dark ? '#0A0B0F' : '#F5F7FA');
  appearance.set(value);
}

// Navigation & app settings (not already declared above)
export const navStyle          = createSettingStore('navStyle',          'both');
export const sidebarPersistent = createSettingStore('sidebarPersistent', false);
export const startPage         = createSettingStore('startPage',         '/');
export const disableAnimations  = createSettingStore('disableAnimations',  false);
export const goalCelebrations   = createSettingStore('goalCelebrations',   true);

// Date / time display format
export const dateFormat = regionalStore('dateFormat', 'US');   // 'ISO' | 'US' | 'EU' | 'natural'
export const timeFormat = regionalStore('timeFormat', '12h');  // '12h' | '24h'
export const timezone   = createSettingStore('timezone',   '');     // IANA timezone (e.g. 'America/New_York'), empty = auto-detect
// First Day of Week (#232): 'auto' (the device's locale), 'monday', 'sunday'
// or 'saturday'. weekStartDay is the day it comes to (0 Sunday, 1 Monday ...).
// It only orders weeks; what's stored by weekday keeps its real weekdays.
export const firstDayOfWeek = createSettingStore('firstDayOfWeek', FIRST_DAY_DEFAULT);
export const weekStartDay   = derived(firstDayOfWeek, s => resolveFirstDay(s));

// Statistics chart settings
export const statsChartType = createSettingStore('statsChartType', 'bar');
export const statsYZero     = createSettingStore('statsYZero',     true);
export const statsAvgLine   = createSettingStore('statsAvgLine',   true);
export const statsGoalLine  = createSettingStore('statsGoalLine',  true);
export const statsTrendLine = createSettingStore('statsTrendLine', true);
export const statsIncludeToday = createSettingStore('statsIncludeToday', false);
// Show every date in the chart's range, even days with no logged value.
// Default ON: an empty day is more honest than a hidden one — gaps in logging
// are visible and the chart can't accidentally make a sparse week look full.
export const statsShowEmptyDays = createSettingStore('statsShowEmptyDays', true);
// Ordered list of metric ids for the Statistics page (nutrients, body stats,
// water, wellness). Empty = default order. Values missing from the array
// append at the end so newly-introduced metrics still show up.
export const statsMetricOrder = createSettingStore('statsMetricOrder', []);
// Metric ids the user has hidden on the Statistics page. Layers on top of
// existing per-source visibility filters (visibleNutriments, hiddenBodyStats,
// wellnessMetrics) — a metric hidden anywhere upstream doesn't render either.
export const statsHiddenMetrics = createSettingStore('statsHiddenMetrics', []);

// Units
export const weightUnit = createSettingStore('weightUnit', 'lb');
export const heightUnit = createSettingStore('heightUnit', 'ft');
export const lengthUnit = createSettingStore('lengthUnit', 'in');
export const distUnit   = createSettingStore('distUnit',   'mi');
export const tempUnit   = createSettingStore('tempUnit',   'F');  // 'F' | 'C'

// Water
export const waterGoalMl      = createSettingStore('waterGoalMl',      2000);
export const waterUnit         = createSettingStore('waterUnit',         'ml');
export const waterContainers   = createSettingStore('waterContainers',   [
  { id: '1', name: 'Small Bottle',    volumeMl: 250 },
  { id: '2', name: 'Standard Bottle', volumeMl: 500 },
]);
export const waterShowInStats  = createSettingStore('waterShowInStats',  true);
export const waterShowInDiary  = createSettingStore('waterShowInDiary',  true);

// USDA / OFF API keys
export const usdaApiKey  = createSettingStore('usdaApiKey',  '');
export const usdaEnabled = createSettingStore('usdaEnabled', false);
export const offUsername = createSettingStore('offUsername', '');
export const offPassword = createSettingStore('offPassword', '');

// ── Category label helpers ─────────────────────────────────────────────────
// foodCategories items can be a plain string (legacy) or { name, label? }
export const catName    = c => typeof c === 'string' ? c : (c?.name    || '');
export const catLabel   = c => typeof c === 'string' ? '' : (c?.label  || '');
export const catDisplay = c => { const l = catLabel(c); return l ? `${l} ${catName(c)}` : catName(c); };

// Page banners — three styles:
//   'animated' = tall header with the page's illustrated SVG (original behavior)
//   'gradient' = compact header filled with the active accent gradient (default)
//   'off'      = compact header, no decoration
// `pageBanners` is kept as a derived alias so existing call sites (route
// has-banner class, padding maths) continue to mean "show the tall illustrated
// header layout" — true ONLY for 'animated'. Mirrors LiftTrace abae691 +
// cea4c15 + e7eda55.
function _migrateBannerStyle() {
  // Saved bannerStyle always wins — covers returning users who already chose.
  const saved = DB.getSetting('bannerStyle', null);
  if (saved != null) return saved;
  // Legacy pageBanners=false → 'off' (respect explicit opt-out).
  // Anything else → 'animated' (preserve the existing-user experience).
  // New users completing onboarding get 'gradient' written into their
  // settings batch by Wizard.svelte's finish() / skip() paths — that's
  // a 100%-reliable "this is a new install" signal that doesn't require
  // scraping localStorage. Mirrors LiftTrace d24bed5.
  if (DB.getSetting('pageBanners', true) === false) return 'off';
  return 'animated';
}
export const bannerStyle          = createSettingStore('bannerStyle',          _migrateBannerStyle());
// pageBanners is now a legacy derived alias. The illustrated SVG banners
// were retired (mirrors LiftTrace's banner rebuild). Kept around for any
// downstream code still importing it as `bannerStyle !== 'off'`.
export const pageBanners          = derived(bannerStyle, $s => $s !== 'off');
// bannerAnimation picks which CSS animation applies when bannerStyle is
// 'animated'. Four styles: 'shimmer' (default), 'drift', 'pulse', 'aurora'.
export const bannerAnimation      = createSettingStore('bannerAnimation', 'shimmer');

// Wellness (Activity Tracking)
export const wellnessEnabled    = createSettingStore('wellnessEnabled',    false);
export const fitbitEnabled      = createSettingStore('fitbitEnabled',      false);
export const googleHealthEnabled = createSettingStore('googleHealthEnabled', false);
export const healthConnectEnabled = createSettingStore('healthConnectEnabled', false);
export const wellnessMetrics    = createSettingStore('wellnessMetrics',    null); // null = all visible
export const workoutsEnabled   = createSettingStore('workoutsEnabled',   false); // show workout history + GPS maps in Movement tab
// #200: opt-in mirror from Wellness → Body Stats. When true, any weight
// reading that lands in wellness_data (Fitbit / Withings / Health Connect
// / API v1 body-measurements) also populates that day's diary
// body_stats.weight IF empty. Manual Body Stats entries always win.
// Off by default so the historical two-store split stays intact unless
// the user asks for the merge.
export const mirrorWellnessWeight = createSettingStore('mirrorWellnessWeight', false);
// Federation: when ON, a LiftTrace-imported workout for a given date is
// counted toward TDEE only if no wearable (Fitbit / Garmin / Google Health /
// Health Connect) has a daily calories_burned row for the same date.
// Off = LiftTrace's per-workout estimate always counts (use this if your
// wearable is unreliable or you don't wear it during lifts). See
// SettingsWellness for the user-facing description. Server-side, the
// /api/v1/workouts handler reads this and sets metadata.suppressed_by
// on the LT wellness_data row so the TDEE consumer can skip it.
export const lifttraceOverlapFill = createSettingStore('lifttraceOverlapFill', true);
// Legacy shared sync settings (kept for backward compat — new code uses per-device below)
// wellnessSyncRange remains as the shared "how many days back" setting
// across all wellness sources. Per-source sync mode/interval moved to
// fitbitSync*/withingsSync*/garminSync*/healthConnectSync* in v0.30+.
export const wellnessSyncRange    = createSettingStore('wellnessSyncRange',    7);

// Per-device sync settings:
//   mode: 'auto' | 'scheduled' | 'manual'
//   interval: minutes between syncs (30, 60, 120, 180, 360, 720, 1440)
//   windowStart / windowEnd: 'HH:MM' — active sync window (null = all day)
// null values = fall back to legacy wellnessSync* (migration path for existing users)
export const fitbitSyncMode         = createSettingStore('fitbitSyncMode',         null);
export const fitbitSyncInterval     = createSettingStore('fitbitSyncInterval',     null); // minutes
export const fitbitSyncWindowStart  = createSettingStore('fitbitSyncWindowStart',  null); // 'HH:MM' or null
export const fitbitSyncWindowEnd    = createSettingStore('fitbitSyncWindowEnd',    null);

export const withingsEnabled      = createSettingStore('withingsEnabled',      false);
export const withingsSyncRange    = createSettingStore('withingsSyncRange',    7);
export const withingsSyncMode         = createSettingStore('withingsSyncMode',         null);
export const withingsSyncInterval     = createSettingStore('withingsSyncInterval',     null);
export const withingsSyncWindowStart  = createSettingStore('withingsSyncWindowStart',  null);
export const withingsSyncWindowEnd    = createSettingStore('withingsSyncWindowEnd',    null);

export const garminEnabled   = createSettingStore('garminEnabled',   false);
export const garminSyncRange = createSettingStore('garminSyncRange', 7);
export const garminSyncMode         = createSettingStore('garminSyncMode',         null);
export const garminSyncInterval     = createSettingStore('garminSyncInterval',     null);
export const garminSyncWindowStart  = createSettingStore('garminSyncWindowStart',  null);
export const garminSyncWindowEnd    = createSettingStore('garminSyncWindowEnd',    null);

// ── Wellness-source aggregate predicates ─────────────────────────────────
//
// Every wellness consumer that gates a fetch, a UI element, or a feature
// availability check on "is there ANY source connected" needs to consider
// the WHOLE family of sources, not just the original Fitbit/Garmin pair.
// Forgetting one source caused a recurring class of bug (issues #57 Goals,
// #62 Sidebar, #65 Statistics, plus several Wellness-page omissions).
// Importing these derived stores instead of writing the predicate inline
// stops the next added source from re-introducing the same gap.
//
// fitbitFamilyEnabled — Fitbit + Google Health + Health Connect. These
// three all flow through the SAME server-side /api/wellness/fitbit/data
// endpoint (which returns merged source IN ('fitbit', 'health_connect')
// rows; Google Health writes its rows tagged source='fitbit'). Use this
// to gate either the UI surface or the data fetch.
//
// anyWellnessSourceEnabled — full union including Garmin + Withings.
// Use for "is any wellness source connected at all" questions (Wellness
// link visibility, "has wearable" gates that drive feature toggles, etc.).
export const fitbitFamilyEnabled = derived(
  [fitbitEnabled, googleHealthEnabled, healthConnectEnabled],
  ([$fitbit, $gh, $hc]) => $fitbit || $gh || $hc
);
export const anyWellnessSourceEnabled = derived(
  [fitbitEnabled, garminEnabled, withingsEnabled, googleHealthEnabled, healthConnectEnabled],
  ([$fitbit, $garmin, $withings, $gh, $hc]) => $fitbit || $garmin || $withings || $gh || $hc
);

export const healthConnectSyncMode         = createSettingStore('healthConnectSyncMode',         null);
export const healthConnectSyncInterval     = createSettingStore('healthConnectSyncInterval',     null);
export const healthConnectSyncWindowStart  = createSettingStore('healthConnectSyncWindowStart',  null);
export const healthConnectSyncWindowEnd    = createSettingStore('healthConnectSyncWindowEnd',    null);

// Sharing
// #183 — per-user default visibility applied to newly-created foods,
// meals, and recipes. Server enforces it in POST /api/foods,
// /api/meals, and the sync-push new-insert path when the client omits
// an explicit visibility. Values: 'private' | 'group'. 'specific'
// deferred (would need a user-list picker paired with this setting).
// Always overridden to 'private' server-side when the admin's global
// sharing_enabled toggle is false.
export const defaultShareVisibility = createSettingStore('defaultShareVisibility', 'private');

// AI Assistant (Trace)
export const aiEnabled       = createSettingStore('aiEnabled',       false);
export const aiProvider      = createSettingStore('aiProvider',      'claude');
export const aiApiKey        = createSettingStore('aiApiKey',        '');
export const aiModel         = createSettingStore('aiModel',         '');
// Base URL for the OpenAI-compatible (custom) provider — Ollama, LM Studio,
// LocalAI, vLLM, llama.cpp's server, DeepSeek, Groq, Together AI, Mistral La
// Plateforme, etc. Stored as a setting so users can point at any
// /v1/chat/completions-compatible endpoint without rebuilding the app.
export const aiBaseUrl       = createSettingStore('aiBaseUrl',       '');
export const aiAssistantName = createSettingStore('aiAssistantName', 'Trace');
// Whether the AI key + provider combo has been successfully test-called.
// Set true by SettingsTrace's save-and-test flow. Read by the Trace FAB
// (in src/components/ai/Trace.svelte) to decide whether to render — a
// half-configured AI shouldn't put a non-working chat button on every
// page. Cleared automatically when any auth field (provider, model,
// key, baseUrl) changes, so the user has to re-verify.
export const aiKeyVerified   = createSettingStore('aiKeyVerified',   false);
// Smart Log voice input language. 'auto' (default) means use the device
// locale via navigator.language. Anything else is a BCP-47 tag passed
// straight to the Web Speech API + Capacitor SpeechRecognition plugin.
// Needed because device locale is the wrong signal for users who set
// their device to English but speak another language — common in non-
// English-speaking countries (Italy, Germany, Poland, Korea, etc.).
// Without this override, the speech engine transcribes their native
// speech as English phonetics and the food match silently fails
// (issue #47 from @jonskywalkersith).
export const smartLogVoiceLang = createSettingStore('smartLogVoiceLang', 'auto');

// Local-mode scheduled backup. Same shape as the server-side admin
// config (schedule/time/retention) but stored per-device in localStorage
// since there's no server to write to in local mode. Tick runs JS-side
// while the app is open (App.svelte starts/stops the timer); fires
// exportLocalBackup() when due, then prunes ZIPs in
// Documents/nutritrace-backups/ that match the auto-backup naming
// pattern past the retention limit. Off by default.
export const localBackupSchedule  = createSettingStore('localBackupSchedule',  'off');     // off|daily|weekly|monthly
export const localBackupTime      = createSettingStore('localBackupTime',      '03:00');   // HH:MM (device local)
export const localBackupRetention = createSettingStore('localBackupRetention', 7);
export const localBackupLastRun   = createSettingStore('localBackupLastRun',   null);      // ISO timestamp
export const localBackupLastError = createSettingStore('localBackupLastError', null);      // string
// When the schedule or its time was last set: its first run comes at that time (TraceApps/notetrace#44).
export const localBackupSetAt     = createSettingStore('localBackupSetAt',     null);

// One-time migration: existing installs that never customized the assistant
// name end up with 'FitBot' (the old default). Bump those to 'Trace' so the
// rename is visible without manual action. Users who picked their own name
// (anything other than literal 'FitBot') are left alone.
try {
  if (DB.getSetting('aiAssistantName', null) === 'FitBot') {
    DB.setSetting('aiAssistantName', 'Trace');
  }
} catch {}
// Quick Log — natural-language food entry powered by the assistant's AI provider.
// Off by default. Only usable when aiEnabled is true.
export const quickLogEnabled  = createSettingStore('quickLogEnabled',  false);
export const aiGoalInsights   = createSettingStore('aiGoalInsights',   false);

// Notifications
export const notifLocalEnabled     = createSettingStore('notifLocalEnabled',     true);
export const notifPushService     = createSettingStore('notifPushService',     'none'); // 'none' | 'gotify' | 'ntfy' | 'apprise'
export const notifWaterReminders  = createSettingStore('notifWaterReminders',  false);
export const notifWaterInterval   = createSettingStore('notifWaterInterval',   120); // minutes
export const notifMealReminders   = createSettingStore('notifMealReminders',   false);
export const notifMealTimes       = createSettingStore('notifMealTimes',       ['08:00','12:00','18:00']); // HH:MM
export const notifGoalCelebrations = createSettingStore('notifGoalCelebrations', false);
export const notifStepGoal        = createSettingStore('notifStepGoal',        false);
export const notifWeighIn         = createSettingStore('notifWeighIn',         false);
export const notifWeighInTime     = createSettingStore('notifWeighInTime',     '07:00');
export const notifBedtime         = createSettingStore('notifBedtime',         false);
export const notifBedtimeTime     = createSettingStore('notifBedtimeTime',     '22:30');
export const notifBedtimeWindDown    = createSettingStore('notifBedtimeWindDown',    false);
export const notifBedtimeWindDownMin = createSettingStore('notifBedtimeWindDownMin', 30); // minutes before bedtime
export const notifBedtimeSmart    = createSettingStore('notifBedtimeSmart',    true);  // use last night's sleep to tailor message
export const notifWeeklySummary   = createSettingStore('notifWeeklySummary',   false);
export const weeklySummaryDay     = createSettingStore('weeklySummaryDay',     0);      // 0=Sun … 6=Sat
export const weeklySummaryTime    = createSettingStore('weeklySummaryTime',    '09:00');
export const notifWellnessAlerts  = createSettingStore('notifWellnessAlerts',  false);
export const notifWorkoutSummary  = createSettingStore('notifWorkoutSummary',  false);
export const notifSyncFailures    = createSettingStore('notifSyncFailures',    false);
export const appriseUrl           = createSettingStore('appriseUrl',           '');
export const appriseTag           = createSettingStore('appriseTag',           '');
export const gotifyUrl            = createSettingStore('gotifyUrl',            '');
export const gotifyToken          = createSettingStore('gotifyToken',          '');
export const ntfyUrl              = createSettingStore('ntfyUrl',              'https://ntfy.sh');
export const ntfyTopic            = createSettingStore('ntfyTopic',            '');
export const ntfyToken            = createSettingStore('ntfyToken',            '');

// Server-driven env-lock state. Populated from /api/app-config/env-locks on
// app startup (App.svelte) and refreshed when Settings or Wizard fetch the
// same endpoint. Drives "Configured via environment variables" UI banners
// AND the effective enabled state for env-controlled features. Fixes #36
// where AI_ENABLED=true in compose locked the toggle in its OFF state
// because the per-user `aiEnabled` was never flipped.
export const envLocks = writable({ smtp: false, ai: false, ai_enabled: false, off_local: false, off_local_only: false, oidc_provider_ids: [], lifttrace_connected: false });
// Derived: AI Assistant is effectively enabled when either the per-user
// toggle is on, OR an operator set AI_ENABLED=true in env and env-locked it.
// Use this instead of $aiEnabled wherever the FAB / chat / Smart Log
// gates need the real effective state.
export const aiEffectivelyEnabled = derived(
  [aiEnabled, envLocks],
  ([$aiEnabled, $envLocks]) => !!$aiEnabled || (!!$envLocks.ai && !!$envLocks.ai_enabled)
);
