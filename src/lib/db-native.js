/**
 * db-native.js — SQLite database layer for the Capacitor native app.
 *
 * Uses @capacitor-community/sqlite to provide a local SQLite database that
 * mirrors the NutriTrace server schema. All data in standalone mode lives here.
 *
 * The local user_id is always 1 (single-user standalone mode).
 */

import { CapacitorSQLite, SQLiteConnection } from '@capacitor-community/sqlite';
import { scrubDatabaseValues } from './server-media.js';
import { hydrateWithoutFoods } from './diary-hydration.js';
import { parseAltUnits } from './units.js';
import { itemSourceRef, relinkItems, relinkIngredients, itemFoodMatches, relinkedAt } from './item-source.js';
import { baseOf, statsBase, changesOf, statsChanges } from './sync-base.js';
import { editRevives, instantMs } from './field-sync.js';
import { relinkStamp } from './relink-stamp.js';
import { missingTags } from './body-stats-unit.js';
import { storedCategories } from './categories.js';
import { GOAL_HISTORY_FIELD_OF_SETTING, GOAL_HISTORY_KEYS, goalSnapshot, isGoalHistoryDate } from './goal-snapshot.js';

const LOCAL_USER_ID = 1;
const DB_NAME = 'nutritrace_local';
const DB_VERSION = 1;

const sqlite = new SQLiteConnection(CapacitorSQLite);
let _db = null;
let _initPromise = null;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS foods (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id       INTEGER,
    user_id         INTEGER DEFAULT 1,
    name            TEXT NOT NULL,
    brand           TEXT,
    nutrition       TEXT DEFAULT '{}',
    portion         REAL DEFAULT 100,
    unit            TEXT DEFAULT 'g',
    img_url         TEXT,
    notes           TEXT,
    category        TEXT,
    barcode         TEXT,
    visibility      TEXT NOT NULL DEFAULT 'private',
    source_id       INTEGER,
    favorite        INTEGER NOT NULL DEFAULT 0,
    usage_count     INTEGER NOT NULL DEFAULT 0,
    last_used_at    TEXT DEFAULT NULL,
    -- Issues #69 + #70: OFF unit metadata. All three nullable; old rows
    -- without these fields fall through to existing scaler behavior.
    nutrition_basis TEXT DEFAULT NULL,
    alt_units       TEXT DEFAULT NULL,
    categories      TEXT DEFAULT NULL,
    density_g_ml    REAL DEFAULT NULL,
    -- Federation source columns for the CT pantry bulk-import.
    source_app          TEXT DEFAULT NULL,
    source_external_id  TEXT DEFAULT NULL,
    source_url          TEXT DEFAULT NULL,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now')),
    deleted_at      TEXT DEFAULT NULL,
    sync_status     TEXT DEFAULT 'synced'
  );

  CREATE TABLE IF NOT EXISTS meals (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id          INTEGER,
    user_id            INTEGER DEFAULT 1,
    name               TEXT NOT NULL,
    nutrition          TEXT DEFAULT '{}',
    items              TEXT DEFAULT '[]',
    img_url            TEXT,
    notes              TEXT,
    is_recipe          INTEGER DEFAULT 0,
    portion            REAL DEFAULT 100,
    unit               TEXT DEFAULT 'g',
    servings           INTEGER DEFAULT 1,
    categories         TEXT DEFAULT NULL,
    visibility         TEXT NOT NULL DEFAULT 'private',
    source_id          INTEGER,
    favorite           INTEGER NOT NULL DEFAULT 0,
    usage_count        INTEGER NOT NULL DEFAULT 0,
    last_used_at       TEXT DEFAULT NULL,
    source_app         TEXT DEFAULT NULL,
    source_external_id TEXT DEFAULT NULL,
    source_url         TEXT DEFAULT NULL,
    import_warnings    TEXT DEFAULT NULL,
    created_at         TEXT DEFAULT (datetime('now')),
    updated_at         TEXT DEFAULT (datetime('now')),
    deleted_at         TEXT DEFAULT NULL,
    sync_status        TEXT DEFAULT 'synced'
  );

  CREATE TABLE IF NOT EXISTS diary (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id   INTEGER,
    user_id     INTEGER DEFAULT 1,
    date        TEXT NOT NULL,
    items       TEXT DEFAULT '[]',
    body_stats  TEXT DEFAULT '{}',
    water       TEXT DEFAULT '[]',
    notes           TEXT DEFAULT NULL,
    notes_updated_at TEXT DEFAULT NULL,
    notes_dirty     INTEGER DEFAULT 0,
    completed_at    TEXT DEFAULT NULL,
    completed_meals TEXT DEFAULT NULL,
    updated_at      TEXT DEFAULT (datetime('now')),
    deleted_at   TEXT DEFAULT NULL,
    sync_status  TEXT DEFAULT 'synced'
    , UNIQUE(date, user_id)
  );

  -- Local mirror of the server's diary_tombstones. Populated from
  -- pull responses so items deleted on another device get dropped
  -- from the local diary view; also serves as a "do not resurrect"
  -- marker if a stale local write tries to re-add the same uuid.
  CREATE TABLE IF NOT EXISTS diary_tombstones (
    user_id     INTEGER DEFAULT 1,
    date        TEXT NOT NULL,
    kind        TEXT NOT NULL,
    uuid        TEXT NOT NULL,
    deleted_at  TEXT NOT NULL DEFAULT (datetime('now')),
    sync_status TEXT DEFAULT 'synced',
    PRIMARY KEY (user_id, date, kind, uuid)
  );
  CREATE INDEX IF NOT EXISTS idx_diary_tombstones_user_date
    ON diary_tombstones(user_id, date);

  -- Day and meal completion marks set or cleared here that the server
  -- hasn't heard yet. The diary push never carries the marks (the server
  -- keeps its own when a push leaves them out, so a stale phone can't undo
  -- another device's mark), so these replay through the same calls the
  -- app makes online. slot NULL is the whole day.
  CREATE TABLE IF NOT EXISTS diary_completion_ops (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER DEFAULT 1,
    date       TEXT NOT NULL,
    slot       INTEGER,
    completed  INTEGER NOT NULL,
    at         TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS wellness_data (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER DEFAULT 1,
    date        TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'health_connect',
    metric_type TEXT NOT NULL,
    value       REAL,
    metadata    TEXT DEFAULT '{}',
    synced_at   TEXT DEFAULT (datetime('now')),
    sync_status TEXT DEFAULT 'pending',
    UNIQUE(user_id, date, source, metric_type)
  );

  CREATE TABLE IF NOT EXISTS workouts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id       INTEGER,
    user_id         INTEGER DEFAULT 1,
    source          TEXT NOT NULL DEFAULT 'fitbit',
    source_id       TEXT NOT NULL,
    date            TEXT NOT NULL,
    activity_type   TEXT,
    activity_name   TEXT,
    start_time      TEXT,
    duration_ms     INTEGER,
    distance_km     REAL,
    calories        INTEGER,
    avg_hr          INTEGER,
    max_hr          INTEGER,
    steps           INTEGER,
    has_gps         INTEGER DEFAULT 0,
    gps_data        TEXT,
    synced_at       TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, source, source_id)
  );

  CREATE INDEX IF NOT EXISTS idx_workouts_user_date ON workouts(user_id, date);

  CREATE TABLE IF NOT EXISTS user_settings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER DEFAULT 1,
    key         TEXT NOT NULL,
    value       TEXT,
    updated_at  TEXT DEFAULT (datetime('now')),
    deleted_at  TEXT DEFAULT NULL,
    sync_status TEXT DEFAULT 'synced',
    UNIQUE(user_id, key)
  );

  -- The goals in effect on each local calendar day, as the server keeps
  -- them (server/db.js). Filled when a goal setting changes here, so a day
  -- changed with no connection goes up with its own targets, and by a pull
  -- so this copy stays whole. Not read by any screen. field_times is part of
  -- the first version of the table; an install that created it without the
  -- column is not supported.
  CREATE TABLE IF NOT EXISTS goal_history (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id        INTEGER DEFAULT 1,
    effective_date TEXT NOT NULL,
    snapshot       TEXT NOT NULL,
    changed_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    source         TEXT DEFAULT NULL,
    sync_status    TEXT DEFAULT 'synced',
    -- The fields changed here and not sent yet, each with when ({ field:
    -- time }). The push sends them so the server merges the day field by
    -- field, as it merges settings (server/routes/sync.js).
    field_times    TEXT DEFAULT NULL,
    UNIQUE(user_id, effective_date)
  );
  CREATE INDEX IF NOT EXISTS idx_goal_history_user_date
    ON goal_history(user_id, effective_date);

  CREATE TABLE IF NOT EXISTS sync_meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS sync_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    synced_at   TEXT DEFAULT (datetime('now')),
    direction   TEXT NOT NULL,
    table_name  TEXT NOT NULL,
    record_id   INTEGER,
    status      TEXT NOT NULL DEFAULT 'ok',
    error       TEXT
  );

  CREATE TABLE IF NOT EXISTS activity_log (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id    INTEGER,
    user_id      INTEGER DEFAULT 1,
    date         TEXT NOT NULL,
    name         TEXT NOT NULL,
    kcal         INTEGER NOT NULL,
    duration_min INTEGER,
    distance     TEXT,
    source       TEXT NOT NULL DEFAULT 'manual_form',
    met          REAL DEFAULT NULL,
    is_template  INTEGER DEFAULT 0,
    created_at   TEXT DEFAULT (datetime('now')),
    updated_at   TEXT DEFAULT (datetime('now')),
    deleted_at   TEXT DEFAULT NULL,
    sync_status  TEXT DEFAULT 'synced'
  );

  CREATE INDEX IF NOT EXISTS idx_activity_user_date ON activity_log(user_id, date);
  CREATE INDEX IF NOT EXISTS idx_activity_sync      ON activity_log(sync_status);

  -- Intermittent-fasting tracker. Mirrors the server schema; sync_status
  -- 'pending' rows queue for diff-sync push when connected to a server.
  CREATE TABLE IF NOT EXISTS fasts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id    INTEGER,
    user_id      INTEGER DEFAULT 1,
    start_at     TEXT NOT NULL,
    end_at       TEXT,
    goal_hours   REAL NOT NULL DEFAULT 16,
    notes        TEXT,
    created_at   TEXT DEFAULT (datetime('now')),
    updated_at   TEXT DEFAULT (datetime('now')),
    deleted_at   TEXT DEFAULT NULL,
    sync_status  TEXT DEFAULT 'synced'
  );
  CREATE INDEX IF NOT EXISTS idx_fasts_user_start ON fasts(user_id, start_at);
  CREATE INDEX IF NOT EXISTS idx_fasts_active     ON fasts(user_id, end_at);
  CREATE INDEX IF NOT EXISTS idx_fasts_sync       ON fasts(sync_status);
  CREATE INDEX IF NOT EXISTS idx_fasts_server     ON fasts(server_id);

  -- Coaching (server mode): the conversations this account can read, kept
  -- for a dead zone. A message written here waits with sync_status
  -- 'pending' and its own uuid (the server stores a uuid once); a delete
  -- waits as 'pending_delete'. image_local holds a photo not sent yet.
  CREATE TABLE IF NOT EXISTS coach_messages (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id         INTEGER,
    uuid              TEXT NOT NULL UNIQUE,
    pairing_id        INTEGER NOT NULL,
    sender_id         INTEGER,
    body              TEXT,
    image             TEXT,
    image_local       TEXT,
    post_path         TEXT,
    recommendation_id INTEGER,
    read_at           TEXT,
    created_at        TEXT,
    updated_at        TEXT,
    deleted_at        TEXT,
    error             TEXT,
    sync_status       TEXT DEFAULT 'synced'
  );
  CREATE INDEX IF NOT EXISTS idx_coach_messages_pairing ON coach_messages(pairing_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_coach_messages_sync    ON coach_messages(sync_status);

  -- Coach recommendations (from 1.5's targets and day plans), same shape.
  CREATE TABLE IF NOT EXISTS coach_recommendations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id     INTEGER,
    pairing_id    INTEGER,
    kind          TEXT,
    date          TEXT,
    payload       TEXT,
    note          TEXT,
    status        TEXT,
    response_note TEXT,
    created_at    TEXT,
    responded_at  TEXT,
    updated_at    TEXT,
    deleted_at    TEXT,
    sync_status   TEXT DEFAULT 'synced'
  );

  CREATE INDEX IF NOT EXISTS idx_foods_user ON foods(user_id);
  CREATE INDEX IF NOT EXISTS idx_foods_server ON foods(server_id);
  CREATE INDEX IF NOT EXISTS idx_meals_user ON meals(user_id);
  CREATE INDEX IF NOT EXISTS idx_meals_server ON meals(server_id);
  CREATE INDEX IF NOT EXISTS idx_diary_user_date ON diary(user_id, date);
  CREATE INDEX IF NOT EXISTS idx_diary_server ON diary(server_id);
  CREATE INDEX IF NOT EXISTS idx_wellness_user_date ON wellness_data(user_id, date);
  CREATE INDEX IF NOT EXISTS idx_foods_sync ON foods(sync_status);
  CREATE INDEX IF NOT EXISTS idx_meals_sync ON meals(sync_status);
  CREATE INDEX IF NOT EXISTS idx_diary_sync ON diary(sync_status);
`;

// ── DB encryption (disabled in v0.39.23+) ─────────────────────────────────
//
// Native SQLite encryption via @capacitor-community/sqlite v8 had brittle
// secret-store semantics — calling setEncryptionSecret on subsequent launches
// produced "state not correct" / SQLITE_NOTADB failures that broke sync.
// Reverted to plain SQLite for now. Modern Android still encrypts the app
// data directory at the OS level, so the local DB is not in cleartext on a
// locked device. SQLCipher integration deferred to v1.1 with a different
// approach (likely Android Keystore + per-page encryption). See FUTURE.md.

async function _applySchema(db) {
  await db.execute(SCHEMA);
  // Migrations: add columns that may be missing from existing installs
  try {
    const info = await db.query(`PRAGMA table_info(diary)`);
    const cols = (info?.values || []).map(r => r.name);
    if (!cols.includes('notes')) {
      await db.execute(`ALTER TABLE diary ADD COLUMN notes TEXT DEFAULT NULL`);
    }
    // #207: per-day completion mark.
    if (!cols.includes('completed_at')) {
      await db.execute(`ALTER TABLE diary ADD COLUMN completed_at TEXT DEFAULT NULL`);
    }
    // #207 (per-meal companion): JSON array of slot indexes.
    if (!cols.includes('completed_meals')) {
      await db.execute(`ALTER TABLE diary ADD COLUMN completed_meals TEXT DEFAULT NULL`);
    }
    // When the day's note was last edited (the newer note wins), and
    // whether it was edited here since the server last had it. Only an
    // edit made here goes up with its time: a time pulled from the server
    // is already on the server's clock.
    if (!cols.includes('notes_updated_at')) {
      await db.execute(`ALTER TABLE diary ADD COLUMN notes_updated_at TEXT DEFAULT NULL`);
    }
    if (!cols.includes('notes_dirty')) {
      await db.execute(`ALTER TABLE diary ADD COLUMN notes_dirty INTEGER DEFAULT 0`);
      // Updating from an app that didn't track this: a day still waiting
      // to go up may hold a note edited here; it goes up with the day's
      // edit time (newer wins on the server) instead of being lost.
      await db.run(
        `UPDATE diary SET notes_dirty = 1, notes_updated_at = COALESCE(notes_updated_at, updated_at)
          WHERE sync_status = 'pending' AND notes IS NOT NULL AND notes != ''`,
        []
      );
    }
    const ops = await db.query(`PRAGMA table_info(diary_completion_ops)`);
    if (!(ops?.values || []).some(r => r.name === 'at')) {
      await db.execute(`ALTER TABLE diary_completion_ops ADD COLUMN at TEXT`);
    }
  } catch (e) {
    console.debug('[db-native] diary.notes/completed_at migration skipped:', e?.message);
  }

  // Favorites + usage tracking — mirror of the server-side migration.
  // Ensures the native cache has the same shape so synced rows from the
  // server don't get rejected when we INSERT/UPDATE here.
  for (const tbl of ['foods', 'meals']) {
    try {
      const info = await db.query(`PRAGMA table_info(${tbl})`);
      const cols = (info?.values || []).map(r => r.name);
      if (!cols.includes('favorite')) {
        await db.execute(`ALTER TABLE ${tbl} ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0`);
      }
      if (!cols.includes('usage_count')) {
        await db.execute(`ALTER TABLE ${tbl} ADD COLUMN usage_count INTEGER NOT NULL DEFAULT 0`);
      }
      if (!cols.includes('last_used_at')) {
        await db.execute(`ALTER TABLE ${tbl} ADD COLUMN last_used_at TEXT DEFAULT NULL`);
      }
      if (tbl === 'meals' && !cols.includes('servings')) {
        // Migrated rows stay NULL so the editor can show a blank field for
        // legacy recipes (which still behave as 1 in math). New saves write
        // an explicit number via dbCreateMeal/dbUpdateMeal.
        await db.execute(`ALTER TABLE meals ADD COLUMN servings INTEGER`);
      }
      // Federation source columns (CookTrace pull flow). Nullable; only
      // populated when the meal was imported from another TraceApps
      // sibling and the user saved it into the NT catalog.
      if (tbl === 'meals' && !cols.includes('source_app')) {
        await db.execute(`ALTER TABLE meals ADD COLUMN source_app TEXT DEFAULT NULL`);
      }
      if (tbl === 'meals' && !cols.includes('source_external_id')) {
        await db.execute(`ALTER TABLE meals ADD COLUMN source_external_id TEXT DEFAULT NULL`);
      }
      if (tbl === 'meals' && !cols.includes('source_url')) {
        await db.execute(`ALTER TABLE meals ADD COLUMN source_url TEXT DEFAULT NULL`);
      }
      if (tbl === 'meals' && !cols.includes('import_warnings')) {
        await db.execute(`ALTER TABLE meals ADD COLUMN import_warnings TEXT DEFAULT NULL`);
      }
    } catch (e) {
      console.debug(`[db-native] ${tbl} favorites/usage migration skipped:`, e?.message);
    }
  }

  // foods.nutrition_basis + alt_units + density_g_ml — issues #69 + #70.
  // All nullable; old rows fall through to existing scaler behavior.
  try {
    const info = await db.query(`PRAGMA table_info(foods)`);
    const cols = (info?.values || []).map(r => r.name);
    if (!cols.includes('nutrition_basis')) {
      await db.execute(`ALTER TABLE foods ADD COLUMN nutrition_basis TEXT DEFAULT NULL`);
    }
    if (!cols.includes('alt_units')) {
      await db.execute(`ALTER TABLE foods ADD COLUMN alt_units TEXT DEFAULT NULL`);
    }
    if (!cols.includes('density_g_ml')) {
      await db.execute(`ALTER TABLE foods ADD COLUMN density_g_ml REAL DEFAULT NULL`);
    }
    // CT pantry pull federation columns.
    if (!cols.includes('source_app')) {
      await db.execute(`ALTER TABLE foods ADD COLUMN source_app TEXT DEFAULT NULL`);
    }
    if (!cols.includes('source_external_id')) {
      await db.execute(`ALTER TABLE foods ADD COLUMN source_external_id TEXT DEFAULT NULL`);
    }
    if (!cols.includes('source_url')) {
      await db.execute(`ALTER TABLE foods ADD COLUMN source_url TEXT DEFAULT NULL`);
    }
  } catch (e) {
    console.debug('[db-native] foods OFF-units migration skipped:', e?.message);
  }
  // Categories as a list (#332): a food's single category becomes its list;
  // meals and recipes had nowhere to keep theirs.
  for (const tbl of ['foods', 'meals']) {
    try {
      const info = await db.query(`PRAGMA table_info(${tbl})`);
      if (!(info?.values || []).some(r => r.name === 'categories')) {
        await db.execute(`ALTER TABLE ${tbl} ADD COLUMN categories TEXT DEFAULT NULL`);
        if (tbl === 'foods') await db.execute(`UPDATE foods SET categories = json_array(trim(category)) WHERE category IS NOT NULL AND trim(category) != ''`);
      }
    } catch (e) {
      console.debug(`[db-native] ${tbl}.categories migration skipped:`, e?.message);
    }
  }

  // activity_log.met + is_template — issue #77 (2024 Compendium picker).
  // met stores MET when the entry came from the compendium; NULL otherwise
  // (freeform / AI-estimated). is_template pins reusable entries at the
  // top of the AddActivitySheet typeahead. Both nullable/default-0 so
  // existing rows keep working as-is.
  try {
    const info = await db.query(`PRAGMA table_info(activity_log)`);
    const cols = (info?.values || []).map(r => r.name);
    if (!cols.includes('met')) {
      await db.execute(`ALTER TABLE activity_log ADD COLUMN met REAL DEFAULT NULL`);
    }
    if (!cols.includes('is_template')) {
      await db.execute(`ALTER TABLE activity_log ADD COLUMN is_template INTEGER DEFAULT 0`);
    }
  } catch (e) {
    console.debug('[db-native] activity_log MET/template migration skipped:', e?.message);
  }

  // The copy the server has of each synced row (src/lib/sync-base.js), so a
  // push can say which fields this phone changed. Rows from before have
  // none and go up whole, as they always did, until the server's copy
  // comes down or their next push lands.
  // And when each field was last changed here and not sent yet
  // (edit_times), so a field changed before a later change of another one
  // keeps its own time.
  for (const tbl of ['foods', 'meals', 'activity_log', 'fasts', 'diary']) {
    try {
      const info = await db.query(`PRAGMA table_info(${tbl})`);
      if (!(info?.values || []).some(r => r.name === 'server_base')) {
        await db.execute(`ALTER TABLE ${tbl} ADD COLUMN server_base TEXT DEFAULT NULL`);
      }
      if (!(info?.values || []).some(r => r.name === 'edit_times')) {
        await db.execute(`ALTER TABLE ${tbl} ADD COLUMN edit_times TEXT DEFAULT NULL`);
      }
    } catch (e) {
      console.debug(`[db-native] ${tbl}.server_base migration skipped:`, e?.message);
    }
  }

  // wellness_data.sync_status: tracks which Health Connect rows need to be
  // pushed up to the server. Pre-existing rows default to 'pending' so the
  // first sync after this migration backfills any Health Connect data the
  // user already had locally up to the server.
  try {
    const info = await db.query(`PRAGMA table_info(wellness_data)`);
    const cols = (info?.values || []).map(r => r.name);
    if (!cols.includes('sync_status')) {
      await db.execute(`ALTER TABLE wellness_data ADD COLUMN sync_status TEXT DEFAULT 'pending'`);
      await db.run(`UPDATE wellness_data SET sync_status = 'pending' WHERE sync_status IS NULL`);
    }
  } catch (e) {
    console.debug('[db-native] wellness_data.sync_status migration skipped:', e?.message);
  }

  // One-shot heal: prune Health Connect body-composition rows that were
  // saved as literal 0 by pre-#206 code. The old readers did
  // `latest.mass?.inKilograms || 0` on records the plugin returned as
  // Kotlin toString() strings, so real measurements landed as 0 in
  // wellness_data and rendered as "0.0 kg" in the Wellness cards.
  // Cleaning them here is safe: none of these metrics have a legitimate
  // zero reading (0 kg lean mass or 0 kcal BMR is nonsense), and the
  // next sync from Health Connect will re-write the correct value now
  // that the parsers handle the string form. Runs once per launch; a
  // no-op after the first run since the write path now omits the key.
  try {
    const badMetrics = ['bone_mass_kg', 'lean_mass_kg', 'basal_metabolic_rate',
                        'body_fat_pct', 'body_temperature', 'vo2_max',
                        'respiratory_rate', 'spo2_avg'];
    const placeholders = badMetrics.map(() => '?').join(',');
    await db.execute(
      `DELETE FROM wellness_data
        WHERE source = 'health_connect'
          AND value = 0
          AND metric_type IN (${placeholders})`,
      badMetrics
    );
  } catch (e) {
    console.debug('[db-native] wellness_data zero-value prune skipped:', e?.message);
  }

  // A heal used to run here on every launch: it set every food and meal
  // with a server_id back to 'synced', for rows a pre-ee1e7b8 (rc.35) usage
  // bump had left pending. It also caught real offline edits, so an edit
  // made offline was gone after an app restart. Every install has run
  // it since, and bumps no longer mark rows pending, so it's gone.

  // Cleanup for the removed food_server_id diary heal: if the heal flag
  // is set ('done'), an earlier build of this app marked diary rows
  // sync_status='pending' with stale items[] when backfilling
  // food_server_id. Those rows would push back to the server on the
  // next sync and clobber any newer additions made on PWA / other
  // clients. Clear the pending state on synced diary rows ONCE.
  // Subsequent boots skip this so genuine offline diary edits still
  // push normally. Local-only rows (no server_id) are left pending so
  // they still push on first sync.
  try {
    const healFlag = await db.query(`SELECT value FROM sync_meta WHERE key = 'diary_food_server_id_v1'`);
    const healDone = (healFlag?.values || [])[0]?.value === 'done';
    const cleanupFlag = await db.query(`SELECT value FROM sync_meta WHERE key = 'diary_pending_cleanup_v1'`);
    const cleanupDone = (cleanupFlag?.values || [])[0]?.value === 'done';
    if (healDone && !cleanupDone) {
      const before = await db.query(`SELECT COUNT(*) AS n FROM diary WHERE sync_status = 'pending' AND server_id IS NOT NULL`);
      await db.run(`UPDATE diary SET sync_status = 'synced' WHERE sync_status = 'pending' AND server_id IS NOT NULL`);
      const dc = (before?.values || [])[0]?.n ?? 0;
      console.log(`[db-native] diary pending cleanup: cleared ${dc} rows left over from removed food_server_id heal`);
    }
    await db.run(
      `INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('diary_pending_cleanup_v1', 'done')`
    );
  } catch (e) {
    console.warn('[db-native] diary pending cleanup failed:', e?.message);
  }

  // Sodium ↔ salt backfill: server-side backfill doesn't bump updated_at, so
  // differential sync never propagates the corrected nutrition to local cache.
  // Run the same idempotent pass against local rows so existing foods/meals
  // get the missing field filled via the regulatory factor.
  try {
    const f = await _backfillSodiumSalt(db, 'foods');
    const m = await _backfillSodiumSalt(db, 'meals');
    if (f + m > 0) console.log(`[db-native] backfilled sodium/salt on ${f} foods + ${m} meals`);
  } catch (e) {
    console.debug('[db-native] sodium/salt backfill skipped:', e?.message);
  }

  // Diary items shrink (issue #125): trim historical diary rows that stored
  // the full source food/recipe on every item. New writes use the reference
  // shape via _toReferenceShape in stores/diary.js; this one-shot pass
  // shrinks pre-existing rows so they don't push a bloated payload on the
  // next sync. Does NOT bump updated_at — the write is a local cleanup, not
  // a semantic edit, and bumping would cause dbMarkSynced predicates and
  // server-side timestamp comparisons to churn every diary row.
  try {
    const flag = await db.query(`SELECT value FROM sync_meta WHERE key = 'diary_items_shrunk_v1'`);
    const done = (flag?.values || [])[0]?.value === 'done';
    if (!done) {
      const n = await _shrinkDiaryItems(db);
      if (n > 0) console.log(`[db-native] shrunk diary items on ${n} rows`);
      await db.run(
        `INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('diary_items_shrunk_v1', 'done')`
      );
    }
  } catch (e) {
    console.debug('[db-native] diary items shrink skipped:', e?.message);
  }

  // One row per recommendation on this phone: a refresh and a sync running
  // together could otherwise write the same one twice. Duplicates from
  // before go first (the newest local row stays).
  try {
    await db.run(`DELETE FROM coach_recommendations WHERE server_id IS NOT NULL AND id NOT IN (SELECT MAX(id) FROM coach_recommendations WHERE server_id IS NOT NULL GROUP BY server_id)`, []);
    await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_coach_recs_server ON coach_recommendations(server_id)`);
  } catch (e) {
    console.debug('[db-native] coach_recommendations index skipped:', e?.message);
  }

  // The server's clock offset learned before (see _editNow).
  try {
    const v = (await db.query(`SELECT value FROM sync_meta WHERE key = 'clock_offset_ms'`))?.values?.[0]?.value;
    if (v != null && Number.isFinite(Number(v))) _clockOffsetMs = Number(v);
  } catch { /* none yet */ }
}

// Mirror of server/db.js diary items shrink migration. See stores/diary.js
// _KEEP_FIELDS for the canonical list — must stay in sync.
const _DIARY_KEEP = new Set([
  'meal', 'addedAt', 'type',
  'id', 'food_server_id', 'is_recipe',
  'name', 'brand', 'portion', 'unit', 'quantity',
  'nutrition', 'notes', 'imgUrl',
  'source', 'source_meal_id',
]);
function _shrinkDiaryItem(it) {
  if (!it || typeof it !== 'object') return it;
  const out = {};
  for (const k of Object.keys(it)) {
    if (_DIARY_KEEP.has(k)) out[k] = it[k];
  }
  if (Array.isArray(it._splitItems)) out._splitItems = it._splitItems.map(_shrinkDiaryItem);
  return out;
}
async function _shrinkDiaryItems(db) {
  let changed = 0;
  const r = await db.query(`SELECT id, items FROM diary WHERE items IS NOT NULL AND items != '[]' AND deleted_at IS NULL`);
  const rows = r?.values || [];
  for (const row of rows) {
    let parsed;
    try { parsed = JSON.parse(row.items || '[]'); } catch { continue; }
    if (!Array.isArray(parsed) || !parsed.length) continue;
    const shrunk = parsed.map(_shrinkDiaryItem);
    const before = row.items.length;
    const after = JSON.stringify(shrunk);
    if (after.length < before) {
      await db.run(`UPDATE diary SET items = ? WHERE id = ?`, [after, row.id]);
      changed++;
    }
  }
  return changed;
}

// Mirror of server/db.js _backfillSodiumSalt. Fills the missing field via
// sodium_mg = salt_g × 400; salt_g = sodium_mg / 400, and sets _derived so the
// food editor renders the calculator icon. Skips rows that have both, neither,
// or are already marked derived. Does NOT bump updated_at — we don't want
// these locally-corrected rows to push back as edits during the next sync.
async function _backfillSodiumSalt(db, table) {
  let changed = 0;
  const r = await db.query(`SELECT id, nutrition FROM ${table} WHERE nutrition IS NOT NULL AND nutrition != '{}' AND deleted_at IS NULL`);
  const rows = r?.values || [];
  for (const row of rows) {
    let nutrition;
    try { nutrition = JSON.parse(row.nutrition || '{}'); } catch { continue; }
    if (!nutrition || typeof nutrition !== 'object') continue;
    if (nutrition._derived && (nutrition._derived.sodium || nutrition._derived.salt)) continue;
    const hasSodium = nutrition.sodium != null && Number(nutrition.sodium) > 0;
    const hasSalt   = nutrition.salt   != null && Number(nutrition.salt)   > 0;
    if (hasSodium === hasSalt) continue;
    if (hasSodium && !hasSalt) {
      nutrition.salt = Math.round((Number(nutrition.sodium) / 400) * 1000) / 1000;
      nutrition._derived = { ...(nutrition._derived || {}), salt: true };
    } else {
      nutrition.sodium = Math.round(Number(nutrition.salt) * 400 * 10) / 10;
      nutrition._derived = { ...(nutrition._derived || {}), sodium: true };
    }
    await db.run(`UPDATE ${table} SET nutrition = ? WHERE id = ?`, [JSON.stringify(nutrition), row.id]);
    changed++;
  }
  return changed;
}

async function _closeAny() {
  await sqlite.checkConnectionsConsistency().catch(() => {});
  try { await sqlite.closeConnection(DB_NAME, true);  } catch {}
  try { await sqlite.closeConnection(DB_NAME, false); } catch {}
}

async function _openUnencrypted() {
  await _closeAny();
  const db = await sqlite.createConnection(DB_NAME, false, 'no-encryption', DB_VERSION, false);
  await db.open();
  // What's kept is the server's address, never the app's own media path
  // (lib/server-media.js).
  scrubDatabaseValues(db);
  await _applySchema(db);
  return db;
}

async function _open() {
  console.log('[db-native] Opening SQLite database...');
  try {
    // Always clear any leftover encryption state from prior installs (v0.39.20–22)
    // — these are no-ops on devices that never ran those versions.
    try { await CapacitorSQLite.clearEncryptionSecret(); } catch {}
    localStorage.removeItem('nt:db_encrypted');
    localStorage.removeItem('nt:db_secret');
    localStorage.removeItem('nt:db_encryption_pending');

    // Try to open the existing DB. If it succeeds, we're done. If it fails
    // (most commonly SQLITE_NOTADB from a leftover encrypted file we can't
    // decrypt without the prior plugin's secret), wipe the file and recreate.
    try {
      const db = await _openUnencrypted();
      console.log('[db-native] SQLite ready');
      return db;
    } catch (firstErr) {
      console.warn('[db-native] First open failed — wiping and retrying:', firstErr?.message);
      await _closeAny();
      try { await sqlite.deleteDatabase(DB_NAME); } catch (e) {
        console.warn('[db-native] sqlite.deleteDatabase failed:', e?.message);
      }
      // Belt-and-suspenders: also try Capacitor Filesystem to hard-delete the
      // file in case the plugin's deleteDatabase silently no-op'd.
      try {
        const { Filesystem, Directory } = await import('@capacitor/filesystem');
        await Filesystem.deleteFile({
          path: `databases/${DB_NAME}SQLite.db`,
          directory: Directory.Data,
        });
      } catch {}
      const db = await _openUnencrypted();
      console.log('[db-native] SQLite ready (after wipe — server sync will repopulate)');
      return db;
    }
  } catch (e) {
    console.error('[db-native] Failed to open SQLite database:', e);
    throw e;
  }
}

export async function getDb() {
  if (_db) return _db;
  if (!_initPromise) _initPromise = _open().then(db => { _db = db; return db; });
  return _initPromise;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _row(result) {
  return result?.values?.[0] ?? null;
}

function _rows(result) {
  return result?.values ?? [];
}

function _now() {
  return new Date().toISOString();
}

// ── Edit times on the server's clock ──────────────────────────────────────
// The server's clock against this phone's, in ms, learned from each sync
// reply (dbSetClockOffset). Edits are stamped with this phone's clock set
// right by it, ending in "+00:00" instead of "Z" so the server knows the
// time is already on its clock (server/lib/sync-clock.js) and doesn't add
// the push-time offset again. A clock put right between an edit and its
// push no longer matters. Before any reply, edits are stamped as before.
let _clockOffsetMs = null;
function _editNow() {
  if (_clockOffsetMs == null) return _now();
  return new Date(Date.now() + _clockOffsetMs).toISOString().replace(/Z$/, '+00:00');
}
export async function dbSetClockOffset(ms) {
  if (!Number.isFinite(ms)) return;
  _clockOffsetMs = Math.round(ms);
  const db = await getDb();
  await db.run(`INSERT INTO sync_meta (key, value) VALUES ('clock_offset_ms', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(_clockOffsetMs)]);
}
export function dbClockOffset() { return _clockOffsetMs; }
// An edit time here, in ms on the server's clock: one stamped on it
// (_editNow, "+00:00") as it is, one on this phone's clock ("Z") set right
// by the offset last learned, as the server sets it right on the push.
function _serverClockMs(ts) {
  const ms = instantMs(ts);
  if (!Number.isFinite(ms) || (typeof ts === 'string' && /\+00:00$/.test(ts.trim()))) return ms;
  return ms + (_clockOffsetMs ?? 0);
}

// A row deleted elsewhere that this phone changed and hasn't sent yet (a
// change made while a sync was out, between its push and its pull): the
// change stays when it was made after the delete, and the next push brings
// the row back on the server; one made before the delete, or in the same
// second, goes with it (field-sync.js editRevives). The server rules on
// that push the same way, and when it keeps the delete after all (the
// change changed nothing) it sends the row back and this phone takes it
// (dbApplyServerWinner). `record`: the server's row, with deleted_at and,
// from a server that sends it, delete_time, when the delete was made (one
// made offline on another phone is made before it arrives).
function _changeOutlivesDelete(local, record) {
  if (!local || local.sync_status !== 'pending' || local.deleted_at) return false;
  const at = _serverClockMs(local.updated_at);
  if (!Number.isFinite(at)) return false;
  return editRevives({ at, deletedAt: record.deleted_at, times: { deleted_at: record.delete_time } });
}
// The rows `where` names, deleted for the server's `record`, except one
// whose change here outlives it. A row with nothing waiting goes in one
// statement, as before (Clear all data brings thousands); `unique`: `where`
// names one row at most, so a row gone that way leaves none to judge.
async function _applyServerDelete(db, table, where, args, record, unique = true) {
  const waiting = `COALESCE(sync_status, '') = 'pending' AND deleted_at IS NULL`;
  const r = await db.run(`DELETE FROM ${table} WHERE (${where}) AND NOT (${waiting})`, args);
  if (unique && r?.changes?.changes > 0) return;
  const rows = _rows(await db.query(`SELECT id, sync_status, updated_at, deleted_at FROM ${table} WHERE (${where}) AND ${waiting}`, args));
  for (const row of rows) {
    if (!_changeOutlivesDelete(row, record)) await db.run(`DELETE FROM ${table} WHERE id = ?`, [row.id]);
  }
}

// ── Foods ─────────────────────────────────────────────────────────────────

export async function dbGetFoods() {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM foods WHERE user_id = ? AND visibility = 'private' AND deleted_at IS NULL ORDER BY created_at DESC`,
    [LOCAL_USER_ID]
  );
  return _rows(r).map(_parseFoodRow);
}

export async function dbGetFood(id) {
  const db = await getDb();
  const r = await db.query(`SELECT * FROM foods WHERE id = ? AND user_id = ?`, [id, LOCAL_USER_ID]);
  const row = _row(r);
  return row ? _parseFoodRow(row) : null;
}

// Issues #69 + #70: helper to normalize alt_units into JSON-stringified
// form for SQL writes. Accepts: null / [] / [{abbr, grams}, ...]. Filters
// out malformed entries so a junk row from sync can't break the column.
function _serializeAltUnits(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v; // already serialized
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

// A food's categories as stored here: its first, and the list as JSON
// (#332). From the app's form (a list), a server row (a list, or the first
// alone from an older server) or an older form (`category`).
function _foodCats(data) {
  const list = storedCategories(data);
  return [list[0] ?? null, list.length ? JSON.stringify(list) : null];
}
// A meal's categories as stored here: the list as JSON, or null.
function _listJson(v) {
  const list = storedCategories({ categories: v });
  return list.length ? JSON.stringify(list) : null;
}

export async function dbCreateFood(data) {
  const db = await getDb();
  const r = await db.run(
    `INSERT INTO foods (user_id, name, brand, nutrition, portion, unit, img_url, notes, category, categories, barcode, nutrition_basis, alt_units, density_g_ml, source_app, source_external_id, source_url, updated_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [
      LOCAL_USER_ID,
      data.name,
      data.brand || null,
      JSON.stringify(data.nutrition || {}),
      data.portion ?? 100,
      data.unit || 'g',
      data.img_url || data.imgUrl || null,
      data.notes || null,
      ..._foodCats(data),
      data.barcode || null,
      data.nutrition_basis || null,
      _serializeAltUnits(data.alt_units),
      data.density_g_ml != null && Number.isFinite(Number(data.density_g_ml))
        ? Number(data.density_g_ml)
        : null,
      // Where it came from (a coach's food copied from a day plan).
      data.source_app || null,
      data.source_external_id || null,
      data.source_url || null,
      _editNow(),
    ]
  );
  return dbGetFood(r.changes?.lastId);
}

export async function dbUpdateFood(id, data) {
  const db = await getDb();
  const before = await _beforeEdit(db, 'foods', id);
  await db.run(
    `UPDATE foods SET name=?, brand=?, nutrition=?, portion=?, unit=?, img_url=?, notes=?, category=?, categories=?, barcode=?, nutrition_basis=?, alt_units=?, density_g_ml=?, updated_at=?, sync_status='pending'
     WHERE id=? AND user_id=?`,
    [
      data.name,
      data.brand || null,
      JSON.stringify(data.nutrition || {}),
      data.portion ?? 100,
      data.unit || 'g',
      data.img_url || data.imgUrl || null,
      data.notes || null,
      ..._foodCats(data),
      data.barcode || null,
      data.nutrition_basis || null,
      _serializeAltUnits(data.alt_units),
      data.density_g_ml != null && Number.isFinite(Number(data.density_g_ml))
        ? Number(data.density_g_ml)
        : null,
      _editNow(),
      id,
      LOCAL_USER_ID,
    ]
  );
  // What this change changed, for a save sent straight to the server.
  const changed = await _afterEdit(db, 'foods', id, before);
  const row = await dbGetFood(id);
  return row && changed ? { ...row, _changed: changed } : row;
}

export async function dbDeleteFood(id) {
  const db = await getDb();
  await db.run(`UPDATE foods SET deleted_at = datetime('now'), updated_at = ?, sync_status = 'pending' WHERE id = ? AND user_id = ?`, [_editNow(), id, LOCAL_USER_ID]);
}

// Bump usage counter on a food and lift last_used_at to the supplied date
// (or today if missing). Uses MAX so out-of-order syncs don't roll back the
// most-recent-use date. Mirror of server's POST /:id/used logic.
//
// IMPORTANT: does NOT touch updated_at or sync_status. The counter is a
// derived field; pushing the full row through differential sync would
// clobber server-authoritative columns (img_url, name, etc.) with whatever
// the local cache happened to have. The HTTP /:id/used endpoint handles
// the server-side bump independently. If the device is offline, the bump
// is local-only — acceptable trade-off for derived counter data.
export async function dbBumpFoodUsage(id, date) {
  const d = (date && /^\d{4}-\d{2}-\d{2}$/.test(date))
    ? date
    : new Date().toISOString().slice(0, 10);
  const db = await getDb();
  await db.run(
    `UPDATE foods SET usage_count = usage_count + 1, last_used_at = MAX(COALESCE(last_used_at, ''), ?) WHERE id = ?`,
    [d, id]
  );
}

export async function dbCopyFood(id) {
  const original = await dbGetFood(id);
  if (!original) throw new Error('Food not found');
  const { id: _id, created_at: _ca, ...rest } = original;
  return dbCreateFood({ ...rest, name: original.name + ' (copy)' });
}

function _parseFoodRow(row) {
  return {
    ...row,
    nutrition: _parseJson(row.nutrition, {}),
    imgUrl: row.img_url || '',
    categories: storedCategories(row),
    // Issues #69 + #70: parse alt_units JSON; basis + density pass through.
    // Defaults to [] so consumers can iterate without null-checking.
    alt_units: _parseJson(row.alt_units, []),
  };
}

// ── Meals ─────────────────────────────────────────────────────────────────

export async function dbGetMeals(recipesOnly = false) {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM meals WHERE user_id = ? AND is_recipe = ? AND deleted_at IS NULL ORDER BY created_at DESC`,
    [LOCAL_USER_ID, recipesOnly ? 1 : 0]
  );
  return _rows(r).map(_parseMealRow);
}

export async function dbGetMeal(id) {
  const db = await getDb();
  const r = await db.query(`SELECT * FROM meals WHERE id = ? AND user_id = ?`, [id, LOCAL_USER_ID]);
  const row = _row(r);
  return row ? _parseMealRow(row) : null;
}

export async function dbCreateMeal(data) {
  const db = await getDb();
  // Imported again from the same source (a CookTrace recipe): that copy is
  // updated and keeps its categories, as on the server (lib/meal-save.js).
  if (data.source_app && data.source_external_id) {
    const had = _row(await db.query(
      `SELECT id FROM meals WHERE user_id = ? AND source_app = ? AND source_external_id = ? AND deleted_at IS NULL`,
      [LOCAL_USER_ID, data.source_app, data.source_external_id]));
    if (had) {
      const { categories } = await dbGetMeal(had.id);
      const { _changed, ...row } = await dbUpdateMeal(had.id, { ...data, categories });
      return row;
    }
  }
  const r = await db.run(
    `INSERT INTO meals (user_id, name, nutrition, items, img_url, notes, categories, is_recipe, portion, unit, servings, source_app, source_external_id, source_url, updated_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [
      LOCAL_USER_ID,
      data.name,
      JSON.stringify(data.nutrition || {}),
      JSON.stringify(data.items || []),
      data.img_url || data.imgUrl || null,
      data.notes || null,
      _listJson(data.categories),
      data.is_recipe ? 1 : 0,
      data.portion ?? 100,
      data.unit || 'g',
      data.servings != null ? Math.max(1, parseInt(data.servings) || 1) : null,
      // Where it came from (a CookTrace recipe).
      data.source_app || null,
      data.source_external_id || null,
      data.source_url || null,
      _editNow(),
    ]
  );
  return dbGetMeal(r.changes?.lastId);
}

export async function dbUpdateMeal(id, data) {
  const db = await getDb();
  const before = await _beforeEdit(db, 'meals', id);
  await db.run(
    `UPDATE meals SET name=?, nutrition=?, items=?, img_url=?, notes=?, categories=?, is_recipe=?, portion=?, unit=?, servings=?, updated_at=?, sync_status='pending'
     WHERE id=? AND user_id=?`,
    [
      data.name,
      JSON.stringify(data.nutrition || {}),
      JSON.stringify(data.items || []),
      data.img_url || data.imgUrl || null,
      data.notes || null,
      _listJson(data.categories),
      data.is_recipe ? 1 : 0,
      data.portion ?? 100,
      data.unit || 'g',
      data.servings != null ? Math.max(1, parseInt(data.servings) || 1) : null,
      _editNow(),
      id,
      LOCAL_USER_ID,
    ]
  );
  const changed = await _afterEdit(db, 'meals', id, before);
  const row = await dbGetMeal(id);
  return row && changed ? { ...row, _changed: changed } : row;
}

export async function dbDeleteMeal(id) {
  const db = await getDb();
  await db.run(`UPDATE meals SET deleted_at = datetime('now'), updated_at = ?, sync_status = 'pending' WHERE id = ? AND user_id = ?`, [_editNow(), id, LOCAL_USER_ID]);
}

// Mirror of dbBumpFoodUsage but on the meals table. Same rule:
// no updated_at / sync_status changes — keep this strictly local so the
// next differential push doesn't clobber server-authoritative columns.
export async function dbBumpMealUsage(id, date) {
  const d = (date && /^\d{4}-\d{2}-\d{2}$/.test(date))
    ? date
    : new Date().toISOString().slice(0, 10);
  const db = await getDb();
  await db.run(
    `UPDATE meals SET usage_count = usage_count + 1, last_used_at = MAX(COALESCE(last_used_at, ''), ?) WHERE id = ?`,
    [d, id]
  );
}

export async function dbCopyMeal(id) {
  const original = await dbGetMeal(id);
  if (!original) throw new Error('Meal not found');
  // A copy is its own recipe, not the source's.
  const { id: _id, created_at: _ca, source_app: _sa, source_external_id: _se, source_url: _su, ...rest } = original;
  return dbCreateMeal({ ...rest, name: original.name + ' (copy)' });
}

function _parseMealRow(row) {
  return {
    ...row,
    nutrition: _parseJson(row.nutrition, {}),
    items:     _parseJson(row.items, []),
    imgUrl: row.img_url || '',
    categories: storedCategories(row),
  };
}

// ── Diary ─────────────────────────────────────────────────────────────────

// Mirror of server-side hydrateItems (server/lib/diary-helpers.js). Re-attaches
// each diary item's source-food render-time fields (nutrition_basis, alt_units,
// density_g_ml, category, barcode) at read time, so the stored snapshot can
// stay minimal. Wide-history fields (name/brand/nutrition/portion/unit/
// quantity/notes) are NOT hydrated — they stay from the snapshot, preserving
// "edit the source food later, keep the diary log the same" semantics.
// Recipe items (is_recipe truthy) skip hydration — splitRecipeItem fetches
// the meal on demand for ingredient data.
const _HYDRATE_FIELDS = ['nutrition_basis', 'alt_units', 'density_g_ml', 'category', 'barcode'];
// Which local food a diary item came from (lib/item-source.js).
// food_server_id is the server's id, so it's matched against server_id,
// never this phone's own ids (it used to be, and an item showed another
// food's units and barcode). null there means the item was logged before
// its food reached the server: its id is a phone's own, and only a food
// still waiting to go up on that same phone can be it. Items from before
// food_server_id existed keep the old match.
function _foodRef(it) {
  const ref = itemSourceRef(it, { native: true });
  if (!ref) return null;
  if (ref.serverId != null) return { server: ref.serverId };
  return ref.unsent ? { unsent: ref.localId } : { local: ref.localId };
}
async function _hydrateItems(items) {
  if (!Array.isArray(items) || !items.length) return items;
  try {
    const serverIds = new Set(), localIds = new Set();
    for (const it of items) {
      if (it && !it.is_recipe) {
        const ref = _foodRef(it);
        if (ref?.server != null) serverIds.add(ref.server);
        else if (ref) localIds.add(ref.unsent ?? ref.local);
      }
    }
    if (!serverIds.size && !localIds.size) return hydrateWithoutFoods(items, _hydrateSplitChildren);
    const db = await getDb();
    const conds = [], params = [];
    if (serverIds.size) { conds.push(`server_id IN (${Array.from(serverIds).map(() => '?').join(',')})`); params.push(...serverIds); }
    if (localIds.size) { conds.push(`id IN (${Array.from(localIds).map(() => '?').join(',')})`); params.push(...localIds); }
    const r = await db.query(
      `SELECT id, server_id, name, created_at, nutrition_basis, alt_units, density_g_ml, category, barcode
       FROM foods WHERE (${conds.join(' OR ')}) AND deleted_at IS NULL`,
      params
    );
    const mine = localIds.size ? await dbOwnInstallIds() : null;
    const byServer = new Map(), byLocal = new Map();
    for (const row of _rows(r)) {
      if (row.server_id != null) byServer.set(row.server_id, row);
      byLocal.set(row.id, row);
    }
    const sourceOf = it => {
      const ref = _foodRef(it);
      if (!ref) return null;
      // By an id that may be out of date: only a food that is the item's
      // (itemFoodMatches; the server does the same).
      const match = row => (row && itemFoodMatches(row, it) ? row : null);
      if (ref.server != null) return match(byServer.get(ref.server));
      // An unsent item's phone id only counts for a food still waiting to
      // go up: on this phone (food_device), or for untagged items, with the
      // same name, since ids renumber when the app is reinstalled.
      if (ref.unsent != null) {
        if (it.food_device && !mine.has(it.food_device)) return null;
        const row = byLocal.get(ref.unsent);
        if (!row || row.server_id != null) return null;
        return it.food_device || _norm(row.name) === _norm(it.name) ? row : null;
      }
      return match(byLocal.get(ref.local));
    };
    return Promise.all(items.map(async it => {
      if (!it || it.is_recipe) return await _hydrateSplitChildren(it);
      const src = sourceOf(it);
      if (!src) return await _hydrateSplitChildren(it);
      const out = { ...it };
      for (const k of _HYDRATE_FIELDS) {
        if (src[k] == null || it[k] != null) continue;
        // #237: the column is a JSON string; hand back the array the rest
        // of the app reads, same as the server's hydrateItems.
        const v = k === 'alt_units' ? parseAltUnits(src[k]) : src[k];
        if (v != null) out[k] = v;
      }
      return await _hydrateSplitChildren(out);
    }));
  } catch {
    return items;
  }
}
async function _hydrateSplitChildren(item) {
  if (!item || !Array.isArray(item._splitItems) || !item._splitItems.length) return item;
  return { ...item, _splitItems: await _hydrateItems(item._splitItems) };
}

// Mirror of server-side freshenItemImages (server/lib/diary-helpers.js).
//
// IMPORTANT: this LIVE-RESOLVES every diary item's imgUrl from the local
// foods + meals tables on every diary read — it does NOT trust the
// snapshot stored on the diary item. See server/lib/diary-helpers.js for
// the full reasoning. Do not revert.
//
// Routing: items with is_recipe truthy resolve against meals only,
// everything else resolves against foods only. Within each pool, lookup
// order is id+name → name+brand (foods only) → name only → ''.
//
// Which row an item came from, the same way _hydrateItems finds it
// (_foodRef): food_server_id is the server's id and is matched against
// server_id, an id the phone gave is matched against its own id, and the
// two are kept apart, so neither can pick another row whose other id
// happens to be the same number (#277). An item whose name no longer
// matches its row falls to the name tiers, as on the server.
//
// Performance (2026-08-12): the fetch is scoped to only the foods and
// meals that MATCH the day's items, by server id, by the phone's own id,
// or by name. Prior implementation full-scanned the images-having
// foods + meals tables on every diary read, which through the Capacitor
// SQLite bridge added multi-hundred-ms latency to every day-swipe. The
// lookup tiers are preserved because we fetch every row that ANY tier
// could match against.
const _norm = s => String(s || '').trim().toLowerCase();
// What String.prototype.trim removes, for SQLite's TRIM(name, chars): the
// name tiers compare trimmed names (_norm), on the server too, so a food
// saved as "Slim Milk " has to come back for an item named "Slim Milk".
const _TRIM_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
async function _freshenItemImages(items) {
  if (!Array.isArray(items) || !items.length) return items;
  try {
    // Split items by pool + collect the keys we actually need to look up.
    // Names are matched trimmed and case-insensitively, in SQL (TRIM +
    // COLLATE NOCASE) and again in JS (_norm), so only the matching rows
    // cross the bridge.
    const pool = () => ({ serverIds: new Set(), localIds: new Set(), names: new Set() });
    const pools = { foods: pool(), meals: pool() };
    let unsentTagged = false;
    for (const it of items) {
      if (!it) continue;
      const p = it.is_recipe ? pools.meals : pools.foods;
      const ref = _foodRef(it);
      if (ref?.server != null) p.serverIds.add(ref.server);
      else if (ref) {
        p.localIds.add(ref.unsent ?? ref.local);
        if (ref.unsent != null && it.food_device) unsentTagged = true;
      }
      const nameKey = String(it.name || '').trim();
      if (nameKey) p.names.add(nameKey);
    }

    const empty = p => !p.serverIds.size && !p.localIds.size && !p.names.size;
    // Fast path: nothing to look up. Return items with empty imgUrl so
    // the downstream image-cache falls back to placeholder rendering.
    if (empty(pools.foods) && empty(pools.meals)) {
      return items.map(it => ({ ...it, imgUrl: '' }));
    }

    const db = await getDb();

    async function _lookupPool(table, p, extraCols) {
      if (empty(p)) return [];
      const conds = [];
      const params = [];
      const list = n => Array.from({ length: n }, () => '?').join(',');
      if (p.serverIds.size) {
        conds.push(`server_id IN (${list(p.serverIds.size)})`);
        params.push(...p.serverIds);
      }
      if (p.localIds.size) {
        conds.push(`id IN (${list(p.localIds.size)})`);
        params.push(...p.localIds);
      }
      if (p.names.size) {
        // COLLATE NOCASE folds ASCII case only; _norm below decides.
        conds.push(`TRIM(name, ?) COLLATE NOCASE IN (${list(p.names.size)})`);
        params.push(_TRIM_CHARS, ...p.names);
      }
      const cols = ['id', 'server_id', 'name', ...extraCols, 'img_url'].join(', ');
      const r = await db.query(
        `SELECT ${cols} FROM ${table}
         WHERE deleted_at IS NULL
           AND img_url IS NOT NULL
           AND img_url != ''
           AND (${conds.join(' OR ')})
         ORDER BY server_id IS NULL DESC, server_id DESC, id DESC`,
        params
      );
      return _rows(r);
    }

    const [foods, meals, mine] = await Promise.all([
      _lookupPool('foods', pools.foods, ['brand']),
      _lookupPool('meals', pools.meals, []),
      unsentTagged ? dbOwnInstallIds() : null,
    ]);
    // Id tier, per pool: server ids and the phone's own ids in separate
    // maps, each keyed by id + name.
    const idMaps = rows => {
      const byServer = new Map(), byLocal = new Map();
      for (const r of rows) {
        if (r.server_id != null) byServer.set(`${r.server_id}|${_norm(r.name)}`, r.img_url);
        byLocal.set(`${r.id}|${_norm(r.name)}`, r);
      }
      return { byServer, byLocal };
    };
    const foodIds = idMaps(foods), mealIds = idMaps(meals);
    const byId = (it, name, { byServer, byLocal }) => {
      const ref = _foodRef(it);
      if (!ref) return '';
      if (ref.server != null) return byServer.get(`${ref.server}|${name}`) || '';
      const row = byLocal.get(`${ref.unsent ?? ref.local}|${name}`);
      if (!row) return '';
      // An item logged before its row reached the server: only a row
      // still waiting to go up, made on this phone (or untagged), is it.
      if (ref.unsent != null) {
        if (row.server_id != null) return '';
        if (it.food_device && !mine?.has(it.food_device)) return '';
      }
      return row.img_url;
    };
    const foodByNameBrand = new Map();
    const foodByName = new Map();
    // Of several rows of one name, the newest wins, as on the server
    // (#277): the rows come newest first, by server id, and one not on the
    // server yet is newer still. The phone's own ids don't say: a reinstall
    // or a pull numbers them in another order.
    for (const r of foods) {
      const nb = `${_norm(r.name)}|${_norm(r.brand)}`;
      if (!foodByNameBrand.has(nb)) foodByNameBrand.set(nb, r.img_url);
      if (!foodByName.has(_norm(r.name))) foodByName.set(_norm(r.name), r.img_url);
    }
    const mealByName = new Map();
    for (const r of meals) {
      if (!mealByName.has(_norm(r.name))) mealByName.set(_norm(r.name), r.img_url);
    }
    return items.map(it => {
      if (!it) return it;
      const name = _norm(it.name);
      const brand = _norm(it.brand);
      let live;
      if (it.is_recipe) {
        live = byId(it, name, mealIds) || mealByName.get(name) || '';
      } else {
        live = byId(it, name, foodIds)
          || foodByNameBrand.get(`${name}|${brand}`)
          || foodByName.get(name)
          || '';
      }
      return { ...it, imgUrl: live };
    });
  } catch {
    return items;
  }
}

export async function dbGetDiaryDate(date) {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM diary WHERE date = ? AND user_id = ?`,
    [date, LOCAL_USER_ID]
  );
  const row = _row(r);
  if (!row) return null;
  const items = await _freshenItemImages(await _hydrateItems(_parseJson(row.items, [])));
  return {
    ...row,
    items,
    body_stats:      _parseJson(row.body_stats, {}),
    water:           _parseJson(row.water, []),
    notes:           row.notes || '',
    completed_meals: _parseSlotArrayLocal(row.completed_meals),
  };
}

export async function dbSaveDiaryDate(date, data) {
  const db = await getDb();
  const before = await _beforeDayEdit(db, date);
  const items      = JSON.stringify(data.items || []);
  // A save that says which measurements it changed (the diary store) changes
  // only those here too: the others stay as this phone has them, which may
  // be newer than the copy the screen held (a pull since).
  let stats = data.body_stats || {};
  if (Array.isArray(data.body_stats_changed) && before) {
    const had = _parseJson(before.body_stats, {}) || {};
    stats = { ...had };
    for (const k of data.body_stats_changed) {
      if (data.body_stats && k in data.body_stats && data.body_stats[k] != null) stats[k] = data.body_stats[k];
      else delete stats[k];
    }
  }
  const body_stats = JSON.stringify(stats);
  const water      = JSON.stringify(data.water || []);
  const notes      = (typeof data.notes === 'string' && data.notes.trim()) ? data.notes : null;
  // #207: preserve completed_at and completed_meals if the caller
  // doesn't send them (same shape as the server's preserve-if-null
  // pattern). An in-app save that doesn't touch the completion state
  // shouldn't clear it. Per-meal set union-merges when the caller
  // sends an explicit array so the two devices' marks don't collide.
  const existing = _row(await db.query(
    `SELECT completed_at, completed_meals, notes, notes_updated_at, notes_dirty FROM diary WHERE date = ? AND user_id = ?`,
    [date, LOCAL_USER_ID]
  ));
  // The note's own edit time, for the newer-note-wins rule on the server.
  // Only an actual change to the note moves it; a new day without one has
  // none, so it can't clear a note written elsewhere.
  const notesChanged = (existing?.notes ?? null) !== notes;
  const notesAt = notesChanged ? _editNow() : (existing?.notes_updated_at || null);
  const notesDirty = notesChanged ? 1 : (existing?.notes_dirty ? 1 : 0);
  const incomingCompleted = (typeof data.completed_at === 'string' && data.completed_at) ? data.completed_at : null;
  const completedAt = incomingCompleted || (existing?.completed_at || null);
  const existingMeals = _parseSlotArrayLocal(existing?.completed_meals);
  // A backup keeps the marks as stored here (JSON text), an export as a list.
  const incomingMeals = Array.isArray(data.completed_meals)
    ? data.completed_meals.filter(n => Number.isInteger(n) && n >= 0 && n <= 31)
    : (typeof data.completed_meals === 'string' ? _parseSlotArrayLocal(data.completed_meals) : []);
  const mergedMeals = Array.from(new Set([...existingMeals, ...incomingMeals])).sort((a, b) => a - b);
  const completedMealsJson = mergedMeals.length ? JSON.stringify(mergedMeals) : null;
  await db.run(
    `INSERT INTO diary (user_id, date, items, body_stats, water, notes, notes_updated_at, notes_dirty, completed_at, completed_meals, updated_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
     ON CONFLICT(date, user_id) DO UPDATE SET
       items=excluded.items, body_stats=excluded.body_stats, water=excluded.water,
       notes=excluded.notes, notes_updated_at=excluded.notes_updated_at, notes_dirty=excluded.notes_dirty,
       completed_at=excluded.completed_at, completed_meals=excluded.completed_meals,
       updated_at=excluded.updated_at, sync_status='pending'`,
    [LOCAL_USER_ID, date, items, body_stats, water, notes, notesAt, notesDirty, completedAt, completedMealsJson, _now()]
  );
  // Option C: persist per-uuid deletions locally as pending tombstones so
  // an offline delete survives an app restart and gets pushed on the next
  // sync. Without this, sync-push serialises the diary row (items minus
  // the deleted one) but not the deletion intent — server-side merge
  // would then PRESERVE the deleted item and it would reappear on pull.
  const pd = data.deleted_uuids;
  if (pd) {
    const insert = `INSERT OR IGNORE INTO diary_tombstones
      (user_id, date, kind, uuid, deleted_at, sync_status)
      VALUES (?, ?, ?, ?, ?, 'pending')`;
    const nowTs = _now();
    for (const uuid of (Array.isArray(pd.items) ? pd.items : [])) {
      if (typeof uuid === 'string' && uuid) {
        await db.run(insert, [LOCAL_USER_ID, date, 'item', uuid, nowTs]);
      }
    }
    for (const uuid of (Array.isArray(pd.water) ? pd.water : [])) {
      if (typeof uuid === 'string' && uuid) {
        await db.run(insert, [LOCAL_USER_ID, date, 'water', uuid, nowTs]);
      }
    }
  }
  const changed = await _afterEdit(db, 'diary', before?.id, before);
  const day = await dbGetDiaryDate(date);
  return day && changed ? { ...day, _stats_changed: changed } : day;
}

/**
 * The app with no server: tag days saved without a unit with the units the
 * app shows them in (server/lib/body-stats-tag.js does the same on a
 * server). Nothing is sent anywhere, so updated_at stays. Returns how many
 * days changed.
 */
export async function dbTagUntaggedBodyStats(weightUnit, lengthUnit) {
  if (!['kg', 'lb'].includes(weightUnit) || !['cm', 'in'].includes(lengthUnit)) return 0; // Local mode: both are this device's
  const db = await getDb();
  const r = await db.query(`SELECT id, body_stats FROM diary WHERE body_stats IS NOT NULL AND body_stats != '{}'`);
  let changed = 0;
  for (const row of r?.values || []) {
    let stats;
    try { stats = JSON.parse(row.body_stats); } catch { continue; }
    const miss = missingTags(stats);
    if (!miss.weight && !miss.lengths) continue;
    if (miss.weight) stats.weight_unit = weightUnit;
    if (miss.lengths) stats.lengths_unit = lengthUnit;
    await db.run(`UPDATE diary SET body_stats = ? WHERE id = ?`, [JSON.stringify(stats), row.id]);
    changed++;
  }
  return changed;
}

/**
 * #207: set or clear the per-day completion mark locally, mark the row
 * sync_status='pending' so the next push carries the change to the
 * server. Creates a bare diary row if none exists (a user can close an
 * intentionally empty day, e.g. a fast). Returns the resulting
 * completed_at value (ISO string when set, null when cleared).
 */
export async function dbSetDiaryCompletion(date, completed) {
  const db = await getDb();
  const nowTs = _now();
  const completedAt = completed ? nowTs : null;
  const existing = _row(await db.query(
    `SELECT id, completed_at FROM diary WHERE date = ? AND user_id = ?`,
    [date, LOCAL_USER_ID]
  ));
  if (existing) {
    // Preserve first-mark timestamp so repeated PUT-true does not shift it.
    const nextCompletedAt = completed
      ? (existing.completed_at || completedAt)
      : null;
    await _beforeEdit(db, 'diary', existing.id);
    await db.run(
      `UPDATE diary SET completed_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      [nextCompletedAt, nowTs, existing.id]
    );
    return nextCompletedAt;
  }
  await db.run(
    `INSERT INTO diary (user_id, date, items, body_stats, water, notes, completed_at, updated_at, sync_status)
     VALUES (?, ?, '[]', '{}', '[]', NULL, ?, ?, 'pending')`,
    [LOCAL_USER_ID, date, completedAt, nowTs]
  );
  return completedAt;
}

/**
 * #207 (per-meal companion): local-first meal-slot completion toggle.
 * Reads the current JSON array from diary.completed_meals, adds or
 * removes the slot idempotently, writes back, marks the row pending
 * so the sync engine carries it up on the next push. Creates a bare
 * row when the day has no other data (matches the day-level behavior).
 */
export async function dbSetMealCompletion(date, slot, completed) {
  const db = await getDb();
  const nowTs = _now();
  const existing = _row(await db.query(
    `SELECT id, completed_meals FROM diary WHERE date = ? AND user_id = ?`,
    [date, LOCAL_USER_ID]
  ));
  const arr = _parseSlotArrayLocal(existing?.completed_meals);
  const set = new Set(arr);
  if (completed) set.add(Number(slot)); else set.delete(Number(slot));
  const next = Array.from(set).sort((a, b) => a - b);
  const nextJson = next.length ? JSON.stringify(next) : null;
  if (existing) {
    await _beforeEdit(db, 'diary', existing.id);
    await db.run(
      `UPDATE diary SET completed_meals = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      [nextJson, nowTs, existing.id]
    );
  } else {
    await db.run(
      `INSERT INTO diary (user_id, date, items, body_stats, water, notes, completed_meals, updated_at, sync_status)
       VALUES (?, ?, '[]', '{}', '[]', NULL, ?, ?, 'pending')`,
      [LOCAL_USER_ID, date, nextJson, nowTs]
    );
  }
  return next;
}

function _parseSlotArrayLocal(raw) {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter(n => Number.isInteger(n) && n >= 0 && n <= 31);
  } catch { return []; }
}

/**
 * Return pending tombstones (sync_status='pending') grouped by date and
 * kind, in the shape sync-push expects: { [date]: { items: [uuid...],
 * water: [uuid...] } }. Used by sync.js when it assembles the diary
 * push payload so client-side deletions actually reach the server-side
 * merge as explicit deleted_uuids (otherwise the merge would preserve
 * the "missing" entries and the delete would silently fail to sync).
 */
export async function dbGetPendingDiaryTombstones() {
  const db = await getDb();
  const r = await db.query(
    `SELECT date, kind, uuid FROM diary_tombstones
     WHERE user_id = ? AND sync_status = 'pending' ORDER BY date`,
    [LOCAL_USER_ID]
  );
  const out = {};
  for (const row of _rows(r)) {
    (out[row.date] = out[row.date] || { items: [], water: [] });
    if (row.kind === 'item')  out[row.date].items.push(row.uuid);
    if (row.kind === 'water') out[row.date].water.push(row.uuid);
  }
  return out;
}

/**
 * Mark tombstones for a set of (date, kind, uuid) triples as synced.
 * Called after a successful sync-push so the same tombstones aren't
 * resent on the next push cycle. Wraps in a single tx for atomicity.
 */
// `live()` (here and in the other batch writers below): false once the
// account changed while a sync was writing; the batch stops before its
// next write (sync.js).
export async function dbMarkTombstonesSynced(triples, live = () => true) {
  if (!Array.isArray(triples) || !triples.length) return;
  const db = await getDb();
  const stmt = `UPDATE diary_tombstones SET sync_status = 'synced'
                WHERE user_id = ? AND date = ? AND kind = ? AND uuid = ?`;
  for (const t of triples) {
    if (!live()) return;
    await db.run(stmt, [LOCAL_USER_ID, t.date, t.kind, t.uuid]);
  }
}

/**
 * Apply tombstones received from the server on a sync-pull. Each entry
 * is upserted with sync_status='synced' (nothing to push back). Also
 * drops any matching item/water entries from the local diary row's
 * items/water JSON, so a delete performed on another device shows up
 * immediately in the local UI without waiting for a subsequent write.
 */
export async function dbApplyServerTombstones(tombstones, live = () => true) {
  if (!Array.isArray(tombstones) || !tombstones.length) return;
  const db = await getDb();
  const upsert = `INSERT INTO diary_tombstones
                  (user_id, date, kind, uuid, deleted_at, sync_status)
                  VALUES (?, ?, ?, ?, ?, 'synced')
                  ON CONFLICT(user_id, date, kind, uuid) DO UPDATE SET
                    deleted_at = excluded.deleted_at, sync_status = 'synced'`;
  const byDate = new Map();
  for (const t of tombstones) {
    if (!live()) return;
    if (!t || typeof t !== 'object') continue;
    await db.run(upsert, [LOCAL_USER_ID, t.date, t.kind, t.uuid, t.deleted_at || _now()]);
    const g = byDate.get(t.date) || { items: new Set(), water: new Set() };
    if (t.kind === 'item')  g.items.add(t.uuid);
    if (t.kind === 'water') g.water.add(t.uuid);
    byDate.set(t.date, g);
  }
  // Filter matching entries out of the local diary rows so the UI reflects
  // the deletion right away.
  for (const [date, sets] of byDate) {
    if (!live()) return;
    const row = _row(await db.query(
      `SELECT items, water FROM diary WHERE user_id = ? AND date = ?`,
      [LOCAL_USER_ID, date]
    ));
    if (!row) continue;
    const items = _parseJson(row.items, []).filter(it => !sets.items.has(it?.uuid));
    const water = _parseJson(row.water, []).filter(w  => !sets.water.has(w?.uuid));
    await db.run(
      `UPDATE diary SET items = ?, water = ? WHERE user_id = ? AND date = ?`,
      [JSON.stringify(items), JSON.stringify(water), LOCAL_USER_ID, date]
    );
  }
}

export async function dbGetAllDiary() {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM diary WHERE user_id = ? ORDER BY date DESC`,
    [LOCAL_USER_ID]
  );
  const rawRows = _rows(r);
  // Freshen item images per-row in parallel. Each call is a single SELECT
  // against the local foods table; in practice the rows for a typical user
  // (≤90 days) finish in a few ms.
  return Promise.all(rawRows.map(async row => ({
    ...row,
    items:      await _freshenItemImages(await _hydrateItems(_parseJson(row.items, []))),
    body_stats: _parseJson(row.body_stats, {}),
    water:      _parseJson(row.water, []),
    notes:      row.notes || '',
  })));
}

// ── Wellness data ─────────────────────────────────────────────────────────

export async function dbGetWellness(startDate, endDate, source = null) {
  const db = await getDb();
  let sql = `SELECT * FROM wellness_data WHERE user_id = ? AND date >= ? AND date <= ?`;
  const params = [LOCAL_USER_ID, startDate, endDate];
  if (source) { sql += ` AND source = ?`; params.push(source); }
  const r = await db.query(sql, params);
  return _rows(r).map(row => ({ ...row, metadata: _parseJson(row.metadata, {}) }));
}

export async function dbUpsertWellness(date, source, metric_type, value, metadata = {}) {
  const db = await getDb();
  // CRITICAL: ON CONFLICT must reset sync_status to 'pending' so updated
  // values get re-pushed to the server. Without this, a re-read from Health
  // Connect (e.g. steps went 500 -> 1382 later in the day) would update the
  // local value but leave sync_status='synced' from the prior push, so
  // dbGetPendingChanges would skip the row and the server stays stale.
  // Only a value that changed: Health Connect is read every sync, and
  // marking the same steps pending each time made every 30s sync a push,
  // a pull of the same rows back, and the pictures pass.
  await db.run(
    `INSERT INTO wellness_data (user_id, date, source, metric_type, value, metadata)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, date, source, metric_type) DO UPDATE SET
       value=excluded.value, metadata=excluded.metadata,
       synced_at=datetime('now'), sync_status='pending'
     WHERE wellness_data.value IS NOT excluded.value
        OR wellness_data.metadata IS NOT excluded.metadata`,
    [LOCAL_USER_ID, date, source, metric_type, value, JSON.stringify(metadata)]
  );
}

// ── Sync helpers ─────────────────────────────────────────────────────────

export async function dbGetPendingChanges() {
  const db = await getDb();
  const [foods, meals, diary, activity, fasts, wellness] = await Promise.all([
    db.query(`SELECT * FROM foods WHERE sync_status = 'pending' AND user_id = ?`, [LOCAL_USER_ID]),
    db.query(`SELECT * FROM meals WHERE sync_status = 'pending' AND user_id = ?`, [LOCAL_USER_ID]),
    db.query(`SELECT * FROM diary WHERE sync_status = 'pending' AND user_id = ?`, [LOCAL_USER_ID]),
    db.query(`SELECT * FROM activity_log WHERE sync_status = 'pending' AND user_id = ?`, [LOCAL_USER_ID]),
    db.query(`SELECT * FROM fasts WHERE sync_status = 'pending' AND user_id = ?`, [LOCAL_USER_ID]),
    // Health Connect (and any other native-only wellness source) needs to be
    // pushed up to the server so the web app + other clients can render it.
    // Server-sourced rows (Fitbit/Garmin/Withings) come back from pull with
    // sync_status='synced' and are excluded here.
    db.query(`SELECT * FROM wellness_data WHERE sync_status = 'pending' AND user_id = ?`, [LOCAL_USER_ID]),
  ]);
  return {
    foods: _rows(foods).map(_parseFoodRow),
    meals: _rows(meals).map(_parseMealRow),
    diary: _rows(diary).map(row => ({
      ...row,
      items:      _parseJson(row.items, []),
      body_stats: _parseJson(row.body_stats, {}),
      water:      _parseJson(row.water, []),
      notes:      row.notes || '',
    })),
    activity: _rows(activity),
    fasts: _rows(fasts),
    wellness: _rows(wellness).map(row => ({
      ...row,
      metadata: _parseJson(row.metadata, {}),
    })),
  };
}

/**
 * Mark rows as synced AFTER a successful push. Only flips sync_status to
 * 'synced' when the row's updated_at still matches the snapshot value that
 * was actually sent to the server. Closes a mid-flight write race:
 *
 *   T0: user edits row A (sync_status='pending', updated_at=T0)
 *   T1: pushChanges snapshots A, sends to server
 *   T1.5: user edits row A again locally (updated_at=T1.5, still pending)
 *   T2: push response arrives. Old dbMarkSynced(['A']) blanket-flips A to
 *       'synced' even though the T1.5 edit was never pushed.
 *   T3: pullChanges fetches A back from server (server only has T0 version),
 *       sees local sync_status='synced', overwrites local with stale T0.
 *       The T1.5 edit silently vanishes.
 *
 * With the updated_at predicate, if the row was edited mid-flight the WHERE
 * clause won't match, the row stays 'pending', and the next sync re-pushes
 * the fresh value. Server upserts are idempotent so no data corruption
 * either way.
 *
 * `rows` is an array of `{id, updated_at}` taken from the push snapshot
 * (i.e. dbGetPendingChanges return value).
 */
export async function dbMarkSynced(table, rows, live = () => true) {
  if (!rows || !rows.length) return;
  const db = await getDb();
  // A diary day's note went up with it.
  const also = table === 'diary' ? ', notes_dirty = 0' : '';
  for (const r of rows) {
    if (!live()) return;
    await db.run(
      `UPDATE ${table} SET sync_status = 'synced'${also} WHERE id = ? AND updated_at = ?`,
      [r.id, r.updated_at]
    );
  }
}

/**
 * Rows a push made on the server and that are done (marked synced) take the
 * server's time for the push as their updated_at, which is what a pull would
 * give them: the time they were made there. Their own time is from before
 * (the phone's, when the row was made here), and the server counts an edit
 * from before its row existed as made when it arrives, so a link filled in
 * on such a row later would go up as a change made then (relink-stamp.js).
 * A row changed meanwhile (pending) keeps its own time.
 * `at`: ms on the server's clock.
 */
export async function dbStampMade(table, ids, at, live = () => true) {
  if (!ids || !ids.length || !Number.isFinite(at)) return;
  const db = await getDb();
  const stamp = new Date(at).toISOString().replace(/Z$/, '+00:00');
  for (const id of ids) {
    if (!live()) return;
    await db.run(`UPDATE ${table} SET updated_at = ? WHERE id = ? AND sync_status = 'synced'`, [stamp, id]);
  }
}

/**
 * The copy the server now has of rows a push sent ([{ id, base }]): what
 * went up, whether or not the row was changed here again meanwhile (that
 * change is still to go, and is now told apart from what went up). The
 * server's answer, when it kept something else, comes after
 * (dbApplyServerWinner) and replaces it.
 */
export async function dbSetServerBase(table, rows, live = () => true) {
  if (!rows || !rows.length) return;
  const db = await getDb();
  for (const r of rows) {
    if (!live()) return;
    if (r?.id == null || r.base == null) continue;
    // The edit times that went up (`sent`) are done; one changed again
    // meanwhile stays for the next push.
    let times = null;
    if (r.sent && typeof r.sent === 'object') {
      const cur = _row(await db.query(`SELECT edit_times FROM ${table} WHERE id = ?`, [r.id]));
      const t = _parseJson(cur?.edit_times, {}) || {};
      for (const [k, v] of Object.entries(r.sent)) if (t[k] === v) delete t[k];
      times = Object.keys(t).length ? JSON.stringify(t) : null;
      await db.run(`UPDATE ${table} SET server_base = ?, edit_times = ? WHERE id = ?`, [r.base, times, r.id]);
    } else {
      await db.run(`UPDATE ${table} SET server_base = ? WHERE id = ?`, [r.base, r.id]);
    }
  }
}

// A row about to be changed here (`before`, returned): kept as the server's
// copy (server_base) if it has none yet and nothing changed it here since it
// came from the server (a row from before the app kept one), so its next
// push says what this change changed instead of going up whole.
async function _beforeEdit(db, table, id) {
  if (id == null) return null;
  try {
    const r = _row(await db.query(`SELECT * FROM ${table} WHERE id = ?`, [id]));
    if (r && r.server_id != null && r.server_base == null && r.sync_status === 'synced' && !r.deleted_at) {
      await db.run(`UPDATE ${table} SET server_base = ? WHERE id = ?`, [table === 'diary' ? statsBase(r.body_stats) : baseOf(table, r), id]);
    }
    return r;
  } catch (e) { console.debug(`[db-native] ${table} ${id} before an edit:`, e?.message); return null; }
}
async function _beforeDayEdit(db, date) {
  const r = _row(await db.query(`SELECT id FROM diary WHERE date = ? AND user_id = ?`, [date, LOCAL_USER_ID]));
  return r ? _beforeEdit(db, 'diary', r.id) : null;
}
// The fields a change here changed, each with when (edit_times: the row's
// updated_at as the change wrote it), for the push to send as that field's
// own time. A day's measurements as body_stats.<key>. Rows the server
// hasn't had yet go up whole. Returns what this change changed (a day: the
// measurement keys), or null when it can't say.
async function _afterEdit(db, table, id, before, stampOf = null) {
  if (!before || before.server_id == null || id == null) return null;
  try {
    const after = _row(await db.query(`SELECT * FROM ${table} WHERE id = ?`, [id]));
    if (!after || !after.updated_at) return null;
    const changed = table === 'diary'
      ? (statsChanges(after.body_stats, statsBase(before.body_stats)) || [])
      : (changesOf(table, after, baseOf(table, before)) || []);
    const t = _parseJson(after.edit_times, {}) || {};
    // Changed here before the update and not sent yet (waiting, no copy of
    // the server's kept): that change goes up whole, as before, but at its
    // own time (_rest: every field this phone has no time of its own for),
    // not this later change's.
    const rest = before.sync_status === 'pending' && before.server_base == null && !t._rest && before.updated_at ? before.updated_at : null;
    if (!changed.length && !rest) return changed;
    if (rest) t._rest = rest;
    // A recipe's first change since it was last as the server has it: the
    // time it had then (_server). A link filled in later into ingredients
    // not changed here since takes that time, not this change's
    // (dbLinkDiaryItems), so it loses to an edit of them made elsewhere.
    if (table === 'meals' && before.sync_status === 'synced' && typeof before.updated_at === 'string') t._server = before.updated_at;
    // `stampOf(field, time it had)`: a change that isn't an edit made now (a link filled in) says its own time.
    for (const f of changed) {
      const k = table === 'diary' ? `body_stats.${f}` : f;
      t[k] = stampOf ? stampOf(f, t[k]) : after.updated_at;
    }
    await db.run(`UPDATE ${table} SET edit_times = ? WHERE id = ?`, [JSON.stringify(t), id]);
    return changed;
  } catch (e) { console.debug(`[db-native] ${table} ${id} edit times:`, e?.message); return null; }
}

/**
 * Mark wellness_data rows synced by id alone.
 *
 * wellness_data is not a user-edit table — the only writers are the
 * Health Connect sync worker (Kotlin) + `syncHealthConnect` (JS), both
 * out-of-band from the push loop. There's no mid-flight-edit race to
 * guard against, so the updated_at gate that dbMarkSynced uses would
 * be dead weight. It's also actively harmful here: wellness_data
 * has no updated_at column at all, so calling dbMarkSynced against it
 * throws SQLITE_ERROR: no such column, which aborts pushChanges before
 * pullChanges runs. The bug shipped in rc.50 (commit b364c24, whose
 * body explicitly noted 'only user-edit tables' — the intent was to
 * exclude wellness but the code included it). Reported as #89 by
 * duplaja on 2026-07-07: browser → phone sync broken because push
 * was throwing on every cycle that had pending Health Connect rows.
 */
export async function dbMarkWellnessSynced(ids, live = () => true) {
  if (!ids || !ids.length || !live()) return;
  const db = await getDb();
  const placeholders = ids.map(() => '?').join(',');
  await db.run(
    `UPDATE wellness_data SET sync_status = 'synced' WHERE id IN (${placeholders})`,
    ids
  );
}

// ── Sync meta ─────────────────────────────────────────────────────────────

export async function dbGetSyncMeta(key) {
  const db = await getDb();
  const r = await db.query(`SELECT value FROM sync_meta WHERE key = ?`, [key]);
  const row = _row(r);
  return row?.value || null;
}

export async function dbSetSyncMeta(key, value) {
  const db = await getDb();
  await db.run(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value]
  );
}

// Update server_id after push
export async function dbSetServerId(table, localId, serverId) {
  const db = await getDb();
  await db.run(`UPDATE ${table} SET server_id = ? WHERE id = ?`, [serverId, localId]);
}

// This install's own id. Create keys (sync.js, migrate.js) start with it,
// and diary items logged from a food that hasn't synced yet carry it
// (food_device), so their phone ids are only ever read by the phone that
// made them.
//
// It's kept in the database, and Android's Auto Backup and device transfer
// copy the database (and its id counters) to another phone, where the same
// id would make the same keys for different rows, and the server would
// take them for one. So the same id is also kept in a small file the
// backup skips (res/xml/backup_rules.xml, data_extraction_rules.xml): a
// database whose id the file doesn't hold is a copy, or from before the
// file, and gets a new id. A new id is always safe, keys only need to be
// unique; the one cost is that a create sent just before, whose answer
// never came back, can be made twice. The ids it had before stay this
// database's own (dbOwnInstallIds) for the items they tagged.
const _ID_FILE = 'install-id';
let _installId = null;
export function dbInstallId() {
  return (_installId ||= _loadInstallId().catch(e => { _installId = null; throw e; }));
}
async function _idFile(write) {
  try {
    const { Filesystem, Directory } = await import('@capacitor/filesystem');
    if (write) { await Filesystem.writeFile({ path: _ID_FILE, directory: Directory.Data, data: write, encoding: 'utf8' }); return write; }
    return String((await Filesystem.readFile({ path: _ID_FILE, directory: Directory.Data, encoding: 'utf8' })).data || '').trim() || null;
  } catch (e) {
    if (write) console.warn('[db-native] could not keep the install id file:', e?.message || e);
    return null;
  }
}
async function _loadInstallId() {
  const db = await getDb();
  const kept = _row(await db.query(`SELECT value FROM sync_meta WHERE key = 'install_id'`, []))?.value || null;
  if (kept && (await _idFile()) === kept) return kept;
  const id = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  if (kept) {
    const former = await _formerInstallIds(db);
    if (!former.includes(kept)) former.push(kept);
    await db.run(`INSERT INTO sync_meta (key, value) VALUES ('install_ids_before', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [JSON.stringify(former)]);
  }
  await db.run(`INSERT INTO sync_meta (key, value) VALUES ('install_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [id]);
  await _idFile(id);
  return id;
}
async function _formerInstallIds(db) {
  try { const v = JSON.parse(_row(await db.query(`SELECT value FROM sync_meta WHERE key = 'install_ids_before'`, []))?.value || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
/** The key a row the server hasn't seen yet goes up with (sync.js,
 *  migrate.js), the same every time: this install, the table, the row's id
 *  here and, where the row has it, when it was made here. That time is a
 *  second guard, should two phones ever share an install id and id
 *  counters. The server matches keys as they are, the older form too. */
export function createKeyOf(install, table, row) {
  if (!install || !row || row.id == null) return undefined;
  return row.created_at ? `${install}:${table}:${row.id}:${row.created_at}` : `${install}:${table}:${row.id}`;
}

/** This database's install ids: the current one and the ones it had before. */
export async function dbOwnInstallIds() {
  const me = await dbInstallId();
  return new Set([me, ...(await _formerInstallIds(await getDb()))]);
}

// Diary items logged here before their food or meal reached the server
// sit as food_server_id null with this phone's own id. Once that row has a
// server id, fill it in, so the server and other devices see the right
// food. Runs after every push, so an item missed once is linked the next
// time. Items tagged with this install (food_device) link by id alone, a
// rename doesn't matter; items of another phone are never touched. Items
// from before the tag existed link only to a row created in this push
// (`created`, from the push answer) with the same name.
// Changed days go up on the next push. Returns how many days changed.
// A link filled in is not a change anyone made, so it is never stamped as
// one made now: the row keeps the time it had, a millisecond on
// (relink-stamp.js), and a push of it can't bring back a row deleted
// elsewhere, nor undo a newer edit made there. It does leave the row
// pending, so the link goes up with the next push.
// `skipMeals`: ids here of meals not to link (deleted on the server).
// `serverAt`: ms, the server's clock at the push these `created` rows came
// back from. A row made in that push is no older than that to the server.
export async function dbLinkDiaryItems(created = [], live = () => true, skipMeals = null, serverAt = NaN) {
  const db = await getDb();
  const r = await db.query(
    `SELECT id, items, updated_at FROM diary WHERE user_id = ? AND deleted_at IS NULL AND items LIKE '%"food_server_id":null%'`,
    [LOCAL_USER_ID]
  );
  const rows = _rows(r);
  // Saved meals' and recipes' ingredients the same way (#277): an
  // ingredient keeps the phone's id with server_id null until its food
  // goes up.
  const meals = _rows(await db.query(
    `SELECT id, items, updated_at FROM meals WHERE user_id = ? AND deleted_at IS NULL AND (items LIKE '%"server_id":null%' OR items LIKE '%"food_server_id":null%')`,
    [LOCAL_USER_ID]
  ));
  if (!rows.length && !meals.length) return 0;
  const mine = await dbOwnInstallIds();
  const serverIdOf = { foods: new Map(), meals: new Map() }, nameOf = { foods: new Map(), meals: new Map() };
  for (const t of ['foods', 'meals']) {
    for (const x of _rows(await db.query(`SELECT id, server_id, name FROM ${t} WHERE server_id IS NOT NULL AND user_id = ?`, [LOCAL_USER_ID]))) {
      serverIdOf[t].set(x.id, x.server_id);
      nameOf[t].set(x.id, x.name);
    }
  }
  const legacy = new Map();
  for (const c of created || []) {
    if (!c || !c.localId || !c.serverId) continue;
    const t = c.table === 'meals' ? 'meals' : 'foods';
    const src = _row(await db.query(`SELECT name FROM ${t} WHERE id = ?`, [c.localId]));
    if (src) legacy.set(`${t}:${c.localId}`, { serverId: c.serverId, name: _norm(src.name) });
  }
  const fix = (items, top = true) => {
    let hit = false;
    const out = items.map(it => {
      if (!it || typeof it !== 'object') return it;
      let next = it;
      if (it.food_server_id === null && typeof it.id === 'number') {
        const t = it.is_recipe ? 'meals' : 'foods';
        const sid = linkedId(t, it);
        if (sid != null) {
          const { food_device: _d, ...rest } = it;
          next = { ...rest, food_server_id: sid };
          // Renamed before it went up: the food's name (itemFoodMatches).
          const fname = nameOf[t].get(it.id);
          if (fname && _norm(fname) !== _norm(it.name)) next.food_name = fname;
          hit = true;
        }
      }
      if (Array.isArray(next._splitItems)) {
        const kids = fix(next._splitItems, false);
        if (kids.hit) { next = { ...next, _splitItems: kids.out }; hit = true; }
      }
      // A change the server's merge keeps over an older copy (relinkedAt).
      if (top && next !== it) next = { ...next, updatedAt: relinkedAt(it) };
      return next;
    });
    return { out, hit };
  };
  // The server id for the phone's own id of an ingredient's or item's row,
  // by the same rules: this phone's tag, or an untagged one of the same
  // name created in this push.
  const linkedId = (t, it) => {
    if (mine.has(it.food_device)) return serverIdOf[t].get(it.id) ?? null;
    if (it.food_device) return null;
    const l = legacy.get(`${t}:${it.id}`);
    return l && _norm(it.name) === l.name ? l.serverId : null;
  };
  const fixIngredients = items => {
    let hit = false;
    const out = items.map(ing => {
      if (!ing || typeof ing !== 'object' || typeof ing.id !== 'number') return ing;
      const unsent = ('server_id' in ing && ing.server_id == null) || ing.food_server_id === null;
      if (!unsent) return ing;
      const sid = linkedId(ing.is_recipe ? 'meals' : 'foods', ing);
      if (sid == null) return ing;
      const { food_device: _d, ...rest } = ing;
      hit = true;
      return { ...rest, server_id: sid, ...('food_server_id' in ing ? { food_server_id: sid } : {}) };
    });
    return { out, hit };
  };
  let changed = 0;
  for (const row of rows) {
    const items = _parseJson(row.items, []);
    if (!Array.isArray(items)) continue;
    const { out, hit } = fix(items);
    if (!hit) continue;
    if (!live()) return changed;
    const before = await _beforeEdit(db, 'diary', row.id);
    await db.run(`UPDATE diary SET items = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      [JSON.stringify(out), relinkStamp(before?.updated_at ?? row.updated_at, { offsetMs: _clockOffsetMs ?? 0 }), row.id]);
    changed++;
  }
  // Meals and recipes made in the push these `created` came back from.
  const madeNow = new Set((created || []).filter(c => c?.table === 'meals' && c.localId != null).map(c => c.localId));
  for (const meal of meals) {
    if (skipMeals?.has(meal.id)) continue;
    const items = _parseJson(meal.items, []);
    if (!Array.isArray(items)) continue;
    const { out, hit } = fixIngredients(items);
    if (!hit) continue;
    if (!live()) return changed;
    const before = await _beforeEdit(db, 'meals', meal.id);
    // The server counts an edit from before its row existed as made now, so
    // a row made in that push is linked at the push's time at the earliest.
    const opts = { offsetMs: _clockOffsetMs ?? 0, notBefore: madeNow.has(meal.id) ? serverAt : NaN };
    const at = relinkStamp(before?.updated_at ?? meal.updated_at, opts);
    await db.run(`UPDATE meals SET items = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      [JSON.stringify(out), at, meal.id]);
    // The ingredients' edit time keeps the time the items last changed here,
    // a millisecond on, when it has one (a later edit of another field, say
    // the name, doesn't make the items newer).
    // Items with no time of their own here (not changed since the server's
    // copy, which a later rename doesn't change) take that copy's time.
    const had = _parseJson(before?.edit_times, {})?._server;
    await _afterEdit(db, 'meals', meal.id, before, (f, was) => {
      if (f !== 'items' || Number.isFinite(opts.notBefore)) return at;
      if (typeof was === 'string') return relinkStamp(was, opts);
      return typeof had === 'string' ? relinkStamp(had, opts) : at;
    });
  }
  return changed;
}

// #277: the phone's foods, meals and recipes are about to go up to a
// server as new rows (Connect > Upload or Merge, Push all from this
// device), and the server ids they have now stop naming them. Every diary
// item that names one of them by that server id, or by this phone's own,
// follows it (item-source.js relinkItems): to its new server id where
// `newIds` has it ({ foods, meals }: [[id here, server id]]), else to its
// id here until it has gone up (dbLinkDiaryItems). Run before the server
// ids are cleared. Changed days go up with the next push. Returns how
// many days changed.
export async function dbRelinkDiaryForNewServer(newIds = {}) {
  const db = await getDb();
  const rows = {};
  for (const t of ['foods', 'meals']) {
    rows[t] = _rows(await db.query(`SELECT id, server_id, name FROM ${t} WHERE user_id = ? AND deleted_at IS NULL`, [LOCAL_USER_ID]));
  }
  const days = _rows(await db.query(`SELECT id, items FROM diary WHERE user_id = ? AND deleted_at IS NULL`, [LOCAL_USER_ID]));
  const opts = { rows, newIds, install: await dbInstallId(), mine: await dbOwnInstallIds() };
  let changed = 0;
  // Saved meals' and recipes' ingredients follow too (relinkIngredients):
  // logging the meal or splitting the recipe later names its foods by them.
  for (const meal of _rows(await db.query(`SELECT id, items FROM meals WHERE user_id = ? AND deleted_at IS NULL`, [LOCAL_USER_ID]))) {
    const r = relinkIngredients(_parseJson(meal.items, []), opts);
    if (!r.changed) continue;
    await db.run(`UPDATE meals SET items = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      [JSON.stringify(r.items), _now(), meal.id]);
  }
  for (const day of days) {
    const items = _parseJson(day.items, []);
    const r = relinkItems(items, opts);
    if (!r.changed) continue;
    await db.run(`UPDATE diary SET items = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`,
      [JSON.stringify(r.items), _now(), day.id]);
    changed++;
  }
  return changed;
}

// Rows the server removed outright (see sync_deletions on the server):
// workouts by server id, wellness by day, source and metric. A Health
// Connect value still waiting to go up stays; it's newer than the delete.
// Grouped, a few hundred keys per statement: Clear all data on a long
// history is tens of thousands of keys, and each statement is a trip
// across the native bridge.
const _DEL_CHUNK = 400;
export async function dbApplyServerDeletions(deletions, live = () => true) {
  if (!deletions || typeof deletions !== 'object') return;
  const db = await getDb();
  const ids = (Array.isArray(deletions.workouts) ? deletions.workouts : []).map(Number).filter(Number.isFinite);
  for (let i = 0; i < ids.length; i += _DEL_CHUNK) {
    const part = ids.slice(i, i + _DEL_CHUNK);
    if (!live()) return;
    await db.run(`DELETE FROM workouts WHERE user_id = ? AND server_id IN (${part.map(() => '?').join(',')})`, [LOCAL_USER_ID, ...part]);
  }
  const byMetric = new Map();
  for (const w of Array.isArray(deletions.wellness) ? deletions.wellness : []) {
    if (!w || !w.date || !w.source || !w.metric_type) continue;
    const k = `${w.source}\u0000${w.metric_type}`;
    if (!byMetric.has(k)) byMetric.set(k, { source: w.source, metric: w.metric_type, dates: [] });
    byMetric.get(k).dates.push(w.date);
  }
  for (const { source, metric, dates } of byMetric.values()) {
    for (let i = 0; i < dates.length; i += _DEL_CHUNK) {
      const part = dates.slice(i, i + _DEL_CHUNK);
      if (!live()) return;
      await db.run(
        `DELETE FROM wellness_data WHERE user_id = ? AND source = ? AND metric_type = ?
           AND COALESCE(sync_status, 'synced') != 'pending' AND date IN (${part.map(() => '?').join(',')})`,
        [LOCAL_USER_ID, source, metric, ...part]
      );
    }
  }
}

// The server's copy of a row whose pushed edit lost (an older edit than
// the server's): this phone takes it, unless the row was edited again here
// while the push was out (that edit goes up next).
export async function dbApplyServerWinner(table, row) {
  if (!row || row.id == null) return;
  const db = await getDb();
  const local = _row(await db.query(`SELECT sync_status${table === 'meals' ? ', items' : ''} FROM ${table} WHERE server_id = ? AND user_id = ?`, [row.id, LOCAL_USER_ID]));
  if (local?.sync_status === 'pending') return;
  if (table === 'meals') {
    // This phone's links to its ingredients' foods that the server's copy
    // (a newer edit made elsewhere that its push lost to) doesn't have:
    // kept on the copy it takes, and sent with the next push.
    const links = _ingredientLinks(_parseJson(local?.items, []));
    await dbUpsertFromServer(table, row);
    if (links.size) await _keepIngredientLinks(db, row.id, links);
    return;
  }
  if (table === 'foods') return dbUpsertFromServer(table, row);
  if (table === 'activity_log') return dbUpsertActivityFromServer(row);
  if (table === 'fasts') return dbUpsertFastFromServer(row);
}

// A recipe's ingredient made here before its food went up names the food by
// this phone's id with a server id of null; once the food has gone up the
// phone fills the server id in (dbLinkDiaryItems).
const _unsentIngredient = ing => !!ing && typeof ing === 'object' && typeof ing.id === 'number'
  && (('server_id' in ing && ing.server_id == null) || ing.food_server_id === null);
const _ingredientKey = ing => `${ing.id}\u0000${_norm(ing.name)}`;
// The links this phone has made among `items`: its id and name for the
// server id of each.
function _ingredientLinks(items) {
  const out = new Map();
  if (!Array.isArray(items)) return out;
  for (const ing of items) {
    if (!ing || typeof ing !== 'object' || typeof ing.id !== 'number') continue;
    const sid = typeof ing.server_id === 'number' ? ing.server_id : (typeof ing.food_server_id === 'number' ? ing.food_server_id : null);
    if (sid != null) out.set(_ingredientKey(ing), sid);
  }
  return out;
}
// The recipe the server sent back (by its server id) gets `links` filled in
// wherever it still names the same ingredient by this phone's id alone. Not a
// change made now (relink-stamp.js): it goes up as the time the copy had.
async function _keepIngredientLinks(db, serverId, links) {
  const row = _row(await db.query(`SELECT id, items FROM meals WHERE server_id = ? AND user_id = ?`, [serverId, LOCAL_USER_ID]));
  if (!row) return;
  const items = _parseJson(row.items, []);
  if (!Array.isArray(items)) return;
  const mine = await dbOwnInstallIds();
  let hit = false;
  const out = items.map(ing => {
    if (!_unsentIngredient(ing)) return ing;
    // Another phone's own id means nothing here (as in dbLinkDiaryItems).
    if (ing.food_device && !mine.has(ing.food_device)) return ing;
    const sid = links.get(_ingredientKey(ing));
    if (sid == null) return ing;
    hit = true;
    const { food_device: _d, ...rest } = ing;
    return { ...rest, server_id: sid, ...('food_server_id' in ing ? { food_server_id: sid } : {}) };
  });
  if (!hit) return;
  const before = await _beforeEdit(db, 'meals', row.id);
  const opts = { offsetMs: _clockOffsetMs ?? 0 };
  const at = relinkStamp(before?.updated_at, opts);
  await db.run(`UPDATE meals SET items = ?, updated_at = ?, sync_status = 'pending' WHERE id = ?`, [JSON.stringify(out), at, row.id]);
  await _afterEdit(db, 'meals', row.id, before, (f, was) => (f === 'items' && typeof was === 'string' ? relinkStamp(was, opts) : at));
}

// This phone's id for a row it knows by its server id, or null.
export async function dbFindLocalId(table, serverId) {
  if (typeof serverId !== 'number') return null;
  const db = await getDb();
  const t = table === 'meals' ? 'meals' : 'foods';
  return _row(await db.query(`SELECT id FROM ${t} WHERE server_id = ? AND user_id = ? AND deleted_at IS NULL`, [serverId, LOCAL_USER_ID]))?.id ?? null;
}

// ── Completion marks waiting for the server (see diary_completion_ops) ────
export async function dbQueueCompletionOp(date, slot, completed) {
  const db = await getDb();
  const r = await db.run(
    `INSERT INTO diary_completion_ops (user_id, date, slot, completed, at) VALUES (?, ?, ?, ?, ?)`,
    [LOCAL_USER_ID, date, slot == null ? null : Number(slot), completed ? 1 : 0, _editNow()]
  );
  return r?.changes?.lastId ?? null;
}
export async function dbGetCompletionOps() {
  const db = await getDb();
  return _rows(await db.query(`SELECT id, date, slot, completed, at FROM diary_completion_ops WHERE user_id = ? ORDER BY id`, [LOCAL_USER_ID]));
}
export async function dbDeleteCompletionOp(id) {
  if (id == null) return;
  const db = await getDb();
  await db.run(`DELETE FROM diary_completion_ops WHERE id = ?`, [id]);
}

// ── Whose data this is (server mode) ──────────────────────────────────────
// What the account that used this phone last made here and never sent:
// foods, meals, recipes, diary days and deletions, activities, fasts,
// completion marks, settings, goal history. The account signing in writes
// its own settings here only once this check is done (stores/settings.js),
// so they never count as the last account's. Not counted: Health Connect
// values and workouts (read from Health Connect for whoever is signed in;
// the background reader sends them with the current session).
export async function dbCountUnsynced() {
  const db = await getDb();
  const n = async sql => Number(_row(await db.query(sql, []))?.n || 0);
  const supportsGoalHistory = await _goalHistorySupported(db);
  return (await n(`SELECT COUNT(*) AS n FROM foods WHERE sync_status = 'pending'`))
    + (await n(`SELECT COUNT(*) AS n FROM meals WHERE sync_status = 'pending'`))
    + (await n(`SELECT COUNT(*) AS n FROM diary WHERE sync_status = 'pending'`))
    + (await n(`SELECT COUNT(*) AS n FROM activity_log WHERE sync_status = 'pending'`))
    + (await n(`SELECT COUNT(*) AS n FROM fasts WHERE sync_status = 'pending'`))
    + (await n(`SELECT COUNT(*) AS n FROM diary_tombstones WHERE sync_status = 'pending'`))
    + (await n(`SELECT COUNT(*) AS n FROM diary_completion_ops`))
    + (await n(`SELECT COUNT(*) AS n FROM coach_messages WHERE sync_status IN ('pending', 'pending_delete')`))
    + (await n(`SELECT COUNT(*) AS n FROM coach_recommendations WHERE sync_status = 'pending'`))
    + (supportsGoalHistory ? await n(`SELECT COUNT(*) AS n FROM goal_history WHERE sync_status = 'pending'`) : 0)
    + (await n(`SELECT COUNT(*) AS n FROM user_settings WHERE sync_status = 'pending' AND user_id = ${LOCAL_USER_ID}`));
}

// Drop every account row the phone mirrors, and the pull cursor, so the
// next sync fills it from the account now signed in. One-time markers in
// sync_meta (migrations) stay.
// One statement per call: the plugin's execute() splits a script on ";\n"
// only, and Android runs just the first statement of each piece, so
// several statements on one line silently did one (_runEach).
const _CLEAR_TABLES = ['foods', 'meals', 'diary', 'diary_tombstones', 'diary_completion_ops',
  'wellness_data', 'workouts', 'user_settings', 'goal_history', 'activity_log', 'fasts', 'sync_log',
  'coach_messages', 'coach_recommendations'];
async function _runEach(db, statements) {
  for (const sql of statements) await db.run(sql, []);
}
export async function dbClearUserData() {
  const db = await getDb();
  await _runEach(db, [
    ..._CLEAR_TABLES.map(t => `DELETE FROM ${t}`),
    `DELETE FROM sync_meta WHERE key IN ('last_sync_at', 'goal_history_support')`,
  ]);
  // Nothing of the account before may be left (checked, not assumed).
  for (const t of _CLEAR_TABLES) {
    const left = Number(_row(await db.query(`SELECT COUNT(*) AS n FROM ${t}`, []))?.n || 0);
    if (left) throw new Error(`clearing ${t} left ${left} rows`);
  }
}

// Connecting to a server after an upload from Settings (lib/migrate.js):
// rows that went up whole are dropped here (the next pull brings them back
// with the server's ids); everything else is kept and goes up with the
// next sync, as new rows: any server id it has is another server's, or
// one this account doesn't have. Nothing that didn't go up is dropped.
// The pull starts over. Diary items kept here follow their food, meal or
// recipe first (dbRelinkDiaryForNewServer), to the server id the upload
// gave it (uploaded.serverIds, from lib/migrate.js) or, for one still
// to go up, to its id here, before those server ids go.
const _UPLOAD_TABLES = ['foods', 'meals', 'diary', 'activity_log', 'fasts', 'wellness_data', 'workouts'];
export async function dbKeepForNewServer(uploaded = {}) {
  const db = await getDb();
  // A day left unlinked is no reason to keep the rows as another server's.
  try { await dbRelinkDiaryForNewServer(uploaded.serverIds || {}); }
  catch (e) { console.warn('[db-native] diary items not relinked for the new server:', e?.message || e); }
  for (const t of _UPLOAD_TABLES) {
    const ids = (Array.isArray(uploaded[t]) ? uploaded[t] : []).map(Number).filter(Number.isFinite);
    for (let i = 0; i < ids.length; i += _DEL_CHUNK) {
      const part = ids.slice(i, i + _DEL_CHUNK);
      await db.run(`DELETE FROM ${t} WHERE user_id = ? AND id IN (${part.map(() => '?').join(',')})`, [LOCAL_USER_ID, ...part]);
    }
  }
  await _runEach(db, [
    ...['foods', 'meals', 'diary', 'activity_log', 'fasts'].map(t => `UPDATE ${t} SET server_id = NULL, server_base = NULL, edit_times = NULL, sync_status = 'pending' WHERE deleted_at IS NULL`),
    ...['foods', 'meals', 'diary', 'activity_log', 'fasts'].map(t => `DELETE FROM ${t} WHERE deleted_at IS NOT NULL`),
    `UPDATE wellness_data SET sync_status = 'pending'`,
    `UPDATE workouts SET server_id = NULL`,
    `DELETE FROM sync_meta WHERE key IN ('last_sync_at', 'goal_history_support')`,
  ]);
}

// Foods and meals the server has too, their picture a file on some phone
// (lib/phone-pictures.js) and nothing waiting to go up.
export async function dbPhoneFilePictures(table) {
  const db = await getDb();
  return (await db.query(`SELECT server_id, img_url FROM ${table} WHERE user_id = ? AND server_id IS NOT NULL AND deleted_at IS NULL AND sync_status = 'synced' AND img_url LIKE 'file:%'`, [LOCAL_USER_ID])).values || [];
}

// Hard-delete soft-deleted records that have been confirmed pushed to server
export async function dbPurgeSoftDeleted(table) {
  const db = await getDb();
  await db.run(`DELETE FROM ${table} WHERE deleted_at IS NOT NULL AND sync_status = 'synced'`);
}

// Upsert a record from server pull (by server_id)
export async function dbUpsertFromServer(table, serverRecord) {
  const db = await getDb();
  const { id: serverId, deleted_at, ...data } = serverRecord;

  if (deleted_at) {
    // Server soft-deleted: gone here too, unless changed here since.
    await _applyServerDelete(db, table, 'server_id = ?', [serverId], serverRecord);
    return;
  }

  // Check if we have this server record locally
  const existing = await db.query(`SELECT id, sync_status FROM ${table} WHERE server_id = ?`, [serverId]);
  const local = _row(existing);

  if (local) {
    // Don't overwrite local pending changes (client wins during active editing)
    if (local.sync_status === 'pending') return;

    // usage_count + last_used_at use MAX semantics to mirror the server's
    // /api/sync/push merge. Without this, server-side bumps never propagate
    // into local sort keys, and "Most Used" / "Recently Used" on Android
    // rank by stale local-only counters.
    if (table === 'foods') {
      // Federation source columns carry the CT-pantry provenance across
      // cross-device pulls, mirroring the meals path below.
      await db.run(
        `UPDATE foods SET name=?, brand=?, nutrition=?, portion=?, unit=?, img_url=?, notes=?, category=?, categories=?, barcode=?, favorite=?, usage_count=MAX(usage_count, ?), last_used_at=MAX(COALESCE(last_used_at, ''), COALESCE(?, '')), nutrition_basis=?, alt_units=?, density_g_ml=?, source_app=?, source_external_id=?, source_url=?, updated_at=?, server_base=?, edit_times=NULL, sync_status='synced' WHERE server_id=?`,
        [data.name, data.brand, typeof data.nutrition === 'string' ? data.nutrition : JSON.stringify(data.nutrition || {}),
         data.portion ?? 100, data.unit || 'g', data.img_url, data.notes, ..._foodCats(data), data.barcode,
         data.favorite ? 1 : 0, data.usage_count || 0, data.last_used_at || null,
         data.nutrition_basis || null,
         _serializeAltUnits(data.alt_units),
         data.density_g_ml != null && Number.isFinite(Number(data.density_g_ml))
           ? Number(data.density_g_ml)
           : null,
         data.source_app || null, data.source_external_id || null, data.source_url || null,
         data.updated_at, baseOf('foods', data), serverId]
      );
    } else if (table === 'meals') {
      // Federation source columns preserve the "From CookTrace" badge
      // and the deep-link on cross-device pull. Null-safe defaults so
      // pre-federation rows continue to sync cleanly.
      const importWarnings = data.import_warnings;
      const importWarningsJson = Array.isArray(importWarnings)
        ? JSON.stringify(importWarnings)
        : (typeof importWarnings === 'string' && importWarnings ? importWarnings : null);
      await db.run(
        `UPDATE meals SET name=?, nutrition=?, items=?, img_url=?, notes=?, categories=?, is_recipe=?, portion=?, unit=?, servings=?, favorite=?, usage_count=MAX(usage_count, ?), last_used_at=MAX(COALESCE(last_used_at, ''), COALESCE(?, '')), source_app=?, source_external_id=?, source_url=?, import_warnings=?, updated_at=?, server_base=?, edit_times=NULL, sync_status='synced' WHERE server_id=?`,
        [data.name, typeof data.nutrition === 'string' ? data.nutrition : JSON.stringify(data.nutrition || {}),
         typeof data.items === 'string' ? data.items : JSON.stringify(data.items || []),
         data.img_url, data.notes, _listJson(data.categories), data.is_recipe ? 1 : 0, data.portion ?? 100, data.unit || 'g',
         data.servings != null ? Math.max(1, parseInt(data.servings) || 1) : null,
         data.favorite ? 1 : 0, data.usage_count || 0, data.last_used_at || null,
         data.source_app || null, data.source_external_id || null, data.source_url || null, importWarningsJson,
         data.updated_at, baseOf('meals', data), serverId]
      );
    }
  } else {
    // New from server, insert locally.
    if (table === 'foods') {
      await db.run(
        // created_at: when the server made it, not when it came down, so
        // an item logged before then still takes its units after a rename
        // (item-source.js itemFoodMatches). Only on insert: a row's own
        // created_at stays as it was (create keys use it).
        `INSERT INTO foods (server_id, user_id, name, brand, nutrition, portion, unit, img_url, notes, category, categories, barcode, favorite, usage_count, last_used_at, nutrition_basis, alt_units, density_g_ml, source_app, source_external_id, source_url, updated_at, created_at, server_base, sync_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?, 'synced')`,
        [serverId, LOCAL_USER_ID, data.name, data.brand, typeof data.nutrition === 'string' ? data.nutrition : JSON.stringify(data.nutrition || {}),
         data.portion ?? 100, data.unit || 'g', data.img_url, data.notes, ..._foodCats(data), data.barcode,
         data.favorite ? 1 : 0, data.usage_count || 0, data.last_used_at || null,
         data.nutrition_basis || null,
         _serializeAltUnits(data.alt_units),
         data.density_g_ml != null && Number.isFinite(Number(data.density_g_ml))
           ? Number(data.density_g_ml)
           : null,
         data.source_app || null, data.source_external_id || null, data.source_url || null,
         data.updated_at, data.created_at || null, baseOf('foods', data)]
      );
    } else if (table === 'meals') {
      const importWarnings = data.import_warnings;
      const importWarningsJson = Array.isArray(importWarnings)
        ? JSON.stringify(importWarnings)
        : (typeof importWarnings === 'string' && importWarnings ? importWarnings : null);
      await db.run(
        `INSERT INTO meals (server_id, user_id, name, nutrition, items, img_url, notes, categories, is_recipe, portion, unit, servings, favorite, usage_count, last_used_at, source_app, source_external_id, source_url, import_warnings, updated_at, server_base, sync_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced')`,
        [serverId, LOCAL_USER_ID, data.name, typeof data.nutrition === 'string' ? data.nutrition : JSON.stringify(data.nutrition || {}),
         typeof data.items === 'string' ? data.items : JSON.stringify(data.items || []),
         data.img_url, data.notes, _listJson(data.categories), data.is_recipe ? 1 : 0, data.portion ?? 100, data.unit || 'g',
         data.servings != null ? Math.max(1, parseInt(data.servings) || 1) : null,
         data.favorite ? 1 : 0, data.usage_count || 0, data.last_used_at || null,
         data.source_app || null, data.source_external_id || null, data.source_url || null, importWarningsJson,
         data.updated_at, baseOf('meals', data)]
      );
    }
  }
}

// Upsert diary from server pull (keyed by date)
export async function dbUpsertDiaryFromServer(serverRecord) {
  const db = await getDb();
  const {
    id: serverId, deleted_at, date, items, body_stats, water, notes, updated_at,
    completed_at, completed_meals, notes_updated_at,
  } = serverRecord;

  if (deleted_at) {
    await _applyServerDelete(db, 'diary', 'server_id = ? OR date = ?', [serverId, date], serverRecord, false);
    return;
  }

  const existing = await db.query(`SELECT id, sync_status FROM diary WHERE date = ? AND user_id = ?`, [date, LOCAL_USER_ID]);
  const local = _row(existing);

  // If local has pending changes AND is newer than server, skip (local wins).
  // Otherwise server wins, update local.
  if (local && local.sync_status === 'pending') {
    const localRow = await db.query(`SELECT updated_at FROM diary WHERE id = ?`, [local.id]);
    const localUpdated = _row(localRow)?.updated_at || '';
    const serverUpdated = (updated_at || '').replace('T', ' ').replace('Z', '').replace(/\.\d+$/, '');
    if (localUpdated > serverUpdated) return; // local is newer, keep it
  }

  // #207: normalize completed_meals to JSON string on disk.
  let completedMealsJson = Array.isArray(completed_meals)
    ? (completed_meals.length ? JSON.stringify(completed_meals) : null)
    : (typeof completed_meals === 'string' && completed_meals ? completed_meals : null);
  // Marks made here and still queued for the server (diary_completion_ops,
  // an app tap or the bedtime notification's Close Today) stay on top of
  // the server's copy until they are sent, oldest first.
  let completedAt = completed_at || null;
  const ops = _rows(await db.query(
    `SELECT slot, completed, at FROM diary_completion_ops WHERE user_id = ? AND date = ? ORDER BY id`,
    [LOCAL_USER_ID, date]));
  if (ops.length) {
    const mine = local ? _row(await db.query(`SELECT completed_at FROM diary WHERE id = ?`, [local.id]))?.completed_at : null;
    const meals = new Set(_parseSlotArrayLocal(completedMealsJson));
    for (const op of ops) {
      if (op.slot == null) completedAt = op.completed ? (completedAt || mine || op.at || _now()) : null;
      else if (op.completed) meals.add(Number(op.slot)); else meals.delete(Number(op.slot));
    }
    const next = [...meals].sort((a, b) => a - b);
    completedMealsJson = next.length ? JSON.stringify(next) : null;
  }

  await db.run(
    `INSERT INTO diary (server_id, user_id, date, items, body_stats, water, notes, notes_updated_at, completed_at, completed_meals, updated_at, server_base, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced')
     ON CONFLICT(date, user_id) DO UPDATE SET
       server_id=excluded.server_id, items=excluded.items, body_stats=excluded.body_stats,
       water=excluded.water, notes=excluded.notes, notes_updated_at=excluded.notes_updated_at, notes_dirty=0,
       completed_at=excluded.completed_at, completed_meals=excluded.completed_meals,
       updated_at=excluded.updated_at, server_base=excluded.server_base, edit_times=NULL, sync_status='synced'`,
    [serverId, LOCAL_USER_ID, date,
     typeof items === 'string' ? items : JSON.stringify(items || []),
     typeof body_stats === 'string' ? body_stats : JSON.stringify(body_stats || {}),
     typeof water === 'string' ? water : JSON.stringify(water || []),
     (typeof notes === 'string' && notes.trim()) ? notes : null,
     notes_updated_at || null,
     completedAt,
     completedMealsJson,
     updated_at, statsBase(body_stats)]
  );
}

// Upsert wellness data from server pull
export async function dbUpsertWellnessFromServer(record) {
  const db = await getDb();
  // sync_status='synced' on server-sourced rows is critical: without it the
  // pull writes a 'pending' row that gets pushed back to the server on the
  // next cycle, causing an infinite push-pull loop.
  await db.run(
    `INSERT INTO wellness_data (user_id, date, source, metric_type, value, metadata, synced_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'synced')
     ON CONFLICT(user_id, date, source, metric_type) DO UPDATE SET
       value=excluded.value, metadata=excluded.metadata, synced_at=excluded.synced_at, sync_status='synced'`,
    [LOCAL_USER_ID, record.date, record.source, record.metric_type, record.value,
     typeof record.metadata === 'string' ? record.metadata : JSON.stringify(record.metadata || {}),
     record.synced_at]
  );
}

// ── Workouts ─────────────────────────────────────────────────────────

export async function dbGetWorkouts(from, to) {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM workouts WHERE user_id = ? AND date >= ? AND date <= ? ORDER BY date DESC, start_time DESC`,
    [LOCAL_USER_ID, from, to]
  );
  return _rows(r).map(row => ({ ...row, gps_data: _parseJson(row.gps_data, null), has_gps: !!row.has_gps }));
}

export async function dbGetWorkout(id) {
  const db = await getDb();
  const r = await db.query(`SELECT * FROM workouts WHERE id = ? AND user_id = ?`, [id, LOCAL_USER_ID]);
  const row = _row(r);
  if (!row) return null;
  return { ...row, gps_data: _parseJson(row.gps_data, null), has_gps: !!row.has_gps };
}

export async function dbUpsertWorkoutFromServer(record) {
  const db = await getDb();
  const { id: serverId, deleted_at, gps_data, ...data } = record;

  if (deleted_at) {
    await db.run(`DELETE FROM workouts WHERE server_id = ?`, [serverId]);
    return;
  }

  await db.run(
    `INSERT INTO workouts (server_id, user_id, source, source_id, date, activity_type, activity_name, start_time, duration_ms, distance_km, calories, avg_hr, max_hr, steps, has_gps, gps_data, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, source, source_id) DO UPDATE SET
       server_id=excluded.server_id, activity_type=excluded.activity_type, activity_name=excluded.activity_name,
       start_time=excluded.start_time, duration_ms=excluded.duration_ms, distance_km=excluded.distance_km,
       calories=excluded.calories, avg_hr=excluded.avg_hr, max_hr=excluded.max_hr, steps=excluded.steps,
       has_gps=excluded.has_gps, gps_data=COALESCE(excluded.gps_data, workouts.gps_data), updated_at=excluded.updated_at`,
    [serverId, LOCAL_USER_ID, data.source, data.source_id, data.date, data.activity_type, data.activity_name,
     data.start_time, data.duration_ms, data.distance_km, data.calories, data.avg_hr, data.max_hr, data.steps,
     data.has_gps ? 1 : 0, gps_data ? (typeof gps_data === 'string' ? gps_data : JSON.stringify(gps_data)) : null,
     data.updated_at]
  );
}

/**
 * Upsert a locally-authored workout (Health Connect ExerciseSession).
 * No server_id — that gets set later when the sync push confirms the row.
 * Keyed by (source, source_id) so re-reading the same HC session twice
 * doesn't produce duplicates.
 *
 * server_id stays NULL until the next sync push completes. dbGetPendingWorkouts
 * uses `server_id IS NULL` as the pending gate.
 */
export async function dbUpsertWorkoutLocal(record) {
  const db = await getDb();
  const {
    source, source_id, date, activity_type, activity_name, start_time,
    duration_ms, distance_km, calories, avg_hr, max_hr, steps, has_gps,
  } = record;
  await db.run(
    `INSERT INTO workouts (user_id, source, source_id, date, activity_type, activity_name, start_time, duration_ms, distance_km, calories, avg_hr, max_hr, steps, has_gps, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(user_id, source, source_id) DO UPDATE SET
       date=excluded.date, activity_type=excluded.activity_type, activity_name=excluded.activity_name,
       start_time=excluded.start_time, duration_ms=excluded.duration_ms, distance_km=excluded.distance_km,
       calories=excluded.calories, avg_hr=excluded.avg_hr, max_hr=excluded.max_hr, steps=excluded.steps,
       has_gps=excluded.has_gps, updated_at=datetime('now')`,
    [LOCAL_USER_ID, source, String(source_id), date, activity_type || null, activity_name || null,
     start_time || null, duration_ms ?? null, distance_km ?? null, calories ?? null,
     avg_hr ?? null, max_hr ?? null, steps ?? null, has_gps ? 1 : 0]
  );
}

/**
 * Return every locally-authored workout that hasn't been confirmed to the
 * server yet. Simple rule: server_id IS NULL means we haven't heard back
 * about it. Consumed by the sync push builder.
 */
export async function dbGetPendingWorkouts() {
  const db = await getDb();
  const r = await db.query(
    `SELECT id, source, source_id, date, activity_type, activity_name, start_time,
            duration_ms, distance_km, calories, avg_hr, max_hr, steps, has_gps
       FROM workouts
      WHERE user_id = ? AND server_id IS NULL
      ORDER BY id`,
    [LOCAL_USER_ID]
  );
  return r?.values || [];
}

/**
 * Set server_id on a locally-authored workout after the push confirms it.
 * Keyed by (source, source_id) since the client uses that as its stable id
 * before the server-side row exists.
 */
export async function dbSetWorkoutServerId(source, source_id, serverId) {
  const db = await getDb();
  await db.run(
    `UPDATE workouts SET server_id = ? WHERE user_id = ? AND source = ? AND source_id = ?`,
    [serverId, LOCAL_USER_ID, source, String(source_id)]
  );
}

/**
 * Get wellness data grouped by date, matching server API shape:
 * { [date]: { [metric_type]: value } }
 * @param {string} from - start date (YYYY-MM-DD)
 * @param {string} to - end date (YYYY-MM-DD)
 * @param {string|null} source - filter by source (e.g. 'fitbit', 'garmin', 'health_connect'), null = all
 */
export async function dbGetWellnessGrouped(from, to, source = null) {
  const db = await getDb();
  let sql = `SELECT date, metric_type, value FROM wellness_data WHERE user_id = ? AND date >= ? AND date <= ?`;
  const params = [LOCAL_USER_ID, from, to];
  if (source) { sql += ` AND source = ?`; params.push(source); }
  sql += ` ORDER BY date`;
  const r = await db.query(sql, params);
  const byDate = {};
  for (const row of _rows(r)) {
    byDate[row.date] ??= {};
    byDate[row.date][row.metric_type] = row.value;
  }
  return byDate;
}

/**
 * Get wellness data for a single date, matching server API shape:
 * { [date]: { [metric_type]: value } }
 */
export async function dbGetWellnessByDate(date, source = null) {
  return dbGetWellnessGrouped(date, date, source);
}

// ── Settings sync ────────────────────────────────────────────────────

export async function dbGetPendingSettings() {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM user_settings WHERE sync_status = 'pending' AND user_id = ?`,
    [LOCAL_USER_ID]
  );
  return _rows(r);
}

/**
 * Read the current updated_at for a single user_settings row. Used by the
 * direct-push debounce in stores/settings.js to snapshot updated_at right
 * before the fetch, so dbMarkSettingsSynced afterward can detect if the
 * user re-edited the same setting during the push round-trip and leave
 * the row pending for the next sync.
 */
export async function dbGetSettingUpdatedAt(key) {
  const db = await getDb();
  const r = await db.query(
    `SELECT updated_at FROM user_settings WHERE key = ? AND user_id = ?`,
    [key, LOCAL_USER_ID]
  );
  return _row(r)?.updated_at || null;
}

/**
 * Mark settings as synced AFTER a successful push, gated on updated_at
 * matching the snapshot. Same mid-flight write race as dbMarkSynced —
 * if the user flipped a toggle again between push start and push response,
 * the row's updated_at moved forward and the WHERE clause won't match, so
 * the row stays 'pending' and the next sync re-pushes the fresh value.
 *
 * `rows` is an array of `{key, updated_at}` from the push snapshot.
 */
export async function dbMarkSettingsSynced(rows, live = () => true) {
  if (!rows || !rows.length) return;
  const db = await getDb();
  for (const r of rows) {
    if (!live()) return;
    await db.run(
      `UPDATE user_settings SET sync_status = 'synced' WHERE key = ? AND user_id = ? AND updated_at = ?`,
      [r.key, LOCAL_USER_ID, r.updated_at]
    );
  }
}

/**
 * Upsert a user setting and return the updated_at timestamp written. The
 * caller needs that timestamp to pass to dbMarkSettingsSynced after a
 * successful server push, so the mark-synced step can detect mid-flight
 * re-edits (see the race description on dbMarkSettingsSynced).
 */
export async function dbUpsertSetting(key, value, at) {
  const db = await getDb();
  // The edit's own moment when the caller captured one: the queued row and
  // its push name the same time, not when the write reached SQLite.
  const updatedAt = at || _now();
  await db.run(
    `INSERT INTO user_settings (user_id, key, value, updated_at, sync_status)
     VALUES (?, ?, ?, ?, 'pending')
     ON CONFLICT(user_id, key) DO UPDATE SET
       value=excluded.value, updated_at=excluded.updated_at, sync_status='pending'`,
    [LOCAL_USER_ID, key, JSON.stringify(value), updatedAt]
  );
  return updatedAt;
}

// The server's value of a setting, written into the phone's copy as sent
// (stores/settings.js, settings coming down). A setting changed here and
// not sent yet is the newer one: it stays, and goes up with the next push.
// One statement, so a change made meanwhile is never written over.
export async function dbMirrorSetting(key, value) {
  const db = await getDb();
  await db.run(
    `INSERT INTO user_settings (user_id, key, value, updated_at, sync_status)
     VALUES (?, ?, ?, ?, 'synced')
     ON CONFLICT(user_id, key) DO UPDATE SET
       value=excluded.value, updated_at=excluded.updated_at, sync_status='synced'
     WHERE user_settings.sync_status != 'pending'`,
    [LOCAL_USER_ID, key, JSON.stringify(value), _now()]
  );
}

export async function dbUpsertSettingFromServer(record) {
  const db = await getDb();
  const { key, value, updated_at, deleted_at } = record;

  // Reset on the server (Clear All Settings). True when the phone had a
  // copy, so the screen goes back to the default too (lib/sync.js); one set
  // here before it ever synced is left as it is.
  if (deleted_at) {
    const had = _row(await db.query(`SELECT 1 AS had FROM user_settings WHERE key = ? AND user_id = ?`, [key, LOCAL_USER_ID]));
    await db.run(
      `DELETE FROM user_settings WHERE key = ? AND user_id = ?`,
      [key, LOCAL_USER_ID]
    );
    return !!had;
  }

  // Don't overwrite pending local changes
  const existing = await db.query(
    `SELECT sync_status FROM user_settings WHERE key = ? AND user_id = ?`,
    [key, LOCAL_USER_ID]
  );
  const local = _row(existing);
  if (local && local.sync_status === 'pending') return;

  await db.run(
    `INSERT INTO user_settings (user_id, key, value, updated_at, sync_status)
     VALUES (?, ?, ?, ?, 'synced')
     ON CONFLICT(user_id, key) DO UPDATE SET
       value=excluded.value, updated_at=excluded.updated_at, sync_status='synced'`,
    [LOCAL_USER_ID, key, typeof value === 'string' ? value : JSON.stringify(value), updated_at]
  );
}

// ── Goal history (the targets in effect on each day) ─────────────────
//
// The server keeps one complete snapshot of the goal settings per local
// calendar day. This copy exists so a change made here with no connection
// carries the day it was made (the settings push alone would date it by the
// reconnect) and so a pull keeps the phone's copy whole. Nothing on screen
// reads it.

/**
 * Save the goal settings as they stand now, effective from `effectiveDate`
 * (this phone's local date, YYYY-MM-DD). Several changes in a day replace
 * that day's snapshot, so a day ends up with its final complete
 * configuration.
 *
 * `changedKeys` names the goal settings this edit actually changed: only
 * those fields are claimed, each with `changedAt`. Passing them explicitly
 * (from the setting write) is what keeps a pull that updated the local copy
 * from looking like a change of ours: a field this phone only carries is
 * left to the day's history on the server, not announced with the time we
 * happened to edit something else. Without `changedKeys`, the whole
 * configuration is claimed at `changedAt` (a caller that knows nothing more).
 *
 * The time is this phone's clock set right by the offset it learned
 * (`_editNow`, "+00:00"), so a clock put right between the edit and its
 * push doesn't move it.
 */
export async function dbCaptureGoalHistory(effectiveDate, { changedKeys = null, changedAt = null } = {}) {
  const db = await getDb();
  if (!isGoalHistoryDate(String(effectiveDate || ''))) {
    throw new Error('effectiveDate must be YYYY-MM-DD');
  }
  const r = await db.query(
    `SELECT key, value, deleted_at FROM user_settings
      WHERE user_id = ? AND key IN (${GOAL_HISTORY_KEYS.map(() => '?').join(',')})`,
    [LOCAL_USER_ID, ...GOAL_HISTORY_KEYS]
  );
  const rows = _rows(r);
  const values = new Map();
  for (const key of GOAL_HISTORY_KEYS) {
    const row = rows.find(x => x.key === key && !x.deleted_at);
    if (!row || row.value == null) continue;
    try {
      const parsed = JSON.parse(row.value);
      if (parsed != null) values.set(key, parsed);
    } catch { /* a broken value reads as its default */ }
  }
  const snapshot = goalSnapshot(values);

  const at = changedAt || _editNow();
  // The fields this change claims. The day's own claims from earlier still
  // waiting to go up are kept: every change of the day must reach the
  // server, not only the last one. Claims are never inherited from another
  // day: a new day carries only what was changed for it.
  const existing = _row(await db.query(
    `SELECT field_times FROM goal_history WHERE user_id = ? AND effective_date = ?`,
    [LOCAL_USER_ID, effectiveDate]
  ));
  const times = { ...(_parseJson(existing?.field_times, {}) || {}) };
  const keys = changedKeys == null ? GOAL_HISTORY_KEYS : changedKeys;
  let claimed = 0;
  for (const key of keys) {
    const field = GOAL_HISTORY_FIELD_OF_SETTING[key];
    if (!field) continue;
    times[field] = at;
    claimed++;
  }
  if (!claimed && existing) return { effective_date: effectiveDate, unchanged: true };

  const supported = await _goalHistorySupported(db);
  await db.run(
    `INSERT INTO goal_history
       (user_id, effective_date, snapshot, field_times, changed_at, updated_at, source, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, 'native', ?)
     ON CONFLICT(user_id, effective_date) DO UPDATE SET
       snapshot=excluded.snapshot,
       field_times=excluded.field_times,
       changed_at=excluded.changed_at,
       updated_at=excluded.updated_at,
       source='native',
       sync_status=?`,
    [LOCAL_USER_ID, effectiveDate, JSON.stringify(snapshot), JSON.stringify(times), at, at, supported ? 'pending' : 'synced', supported ? 'pending' : 'synced']
  );
  return { effective_date: effectiveDate, changed_at: at, snapshot, field_times: times, queued: supported };
}

/**
 * Every goal day this phone keeps, for a local backup. The rows carry the
 * same shape the server keeps, plus the fields changed here and not sent yet.
 */
export async function dbGetGoalHistory() {
  const db = await getDb();
  const r = await db.query(
    `SELECT effective_date, snapshot, field_times, changed_at, updated_at, source, sync_status
       FROM goal_history WHERE user_id = ? ORDER BY effective_date`,
    [LOCAL_USER_ID]
  );
  return _rows(r);
}

/** Put the goal days of a local backup back, as they were. */
export async function dbRestoreGoalHistory(rows) {
  const db = await getDb();
  let restored = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isGoalHistoryDate(String(row?.effective_date || ''))) continue;
    const snapshot = typeof row.snapshot === 'string' ? row.snapshot : JSON.stringify(row.snapshot || {});
    await db.run(
      `INSERT INTO goal_history
         (user_id, effective_date, snapshot, field_times, changed_at, updated_at, source, sync_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, effective_date) DO UPDATE SET
         snapshot=excluded.snapshot,
         field_times=excluded.field_times,
         changed_at=excluded.changed_at,
         updated_at=excluded.updated_at,
         source=excluded.source,
         sync_status=excluded.sync_status`,
      [
        LOCAL_USER_ID, row.effective_date, snapshot,
        row.field_times == null ? null : (typeof row.field_times === 'string' ? row.field_times : JSON.stringify(row.field_times)),
        row.changed_at || _now(), row.updated_at || row.changed_at || _now(),
        row.source || 'backup', row.sync_status === 'pending' ? 'pending' : 'synced',
      ]
    );
    restored++;
  }
  return restored;
}

// A server before goal history answers a pull without the field. The phone
// then keeps its days but stops queueing and counting them: they can never
// be confirmed, and waiting ones would keep the "unsent changes" prompt up.
const GOAL_HISTORY_SUPPORT = 'goal_history_support';
async function _goalHistorySupported(db) {
  try {
    const row = _row(await db.query(`SELECT value FROM sync_meta WHERE key = ?`, [GOAL_HISTORY_SUPPORT]));
    return row?.value !== '0';
  } catch { return true; }
}

/** Record what the server said about goal history (a pull without the field
 *  means a server that predates it). */
export async function dbSetGoalHistorySupport(supported) {
  const db = await getDb();
  await db.run(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [GOAL_HISTORY_SUPPORT, supported ? '1' : '0']
  );
}

/** A server that has no goal history can't confirm any day: keep them, but
 *  don't count them as waiting. */
export async function dbMarkAllGoalHistorySynced() {
  const db = await getDb();
  await db.run(
    `UPDATE goal_history SET sync_status = 'synced' WHERE user_id = ?`,
    [LOCAL_USER_ID]
  );
}

export async function dbGetPendingGoalHistory() {
  const db = await getDb();
  if (!(await _goalHistorySupported(db))) return [];
  const r = await db.query(
    `SELECT * FROM goal_history WHERE user_id = ? AND sync_status = 'pending' ORDER BY effective_date`,
    [LOCAL_USER_ID]
  );
  return _rows(r);
}

/** Mark the rows a push covered as synced, unless they changed meanwhile. */
export async function dbMarkGoalHistorySynced(rows, live = () => true) {
  if (!rows || !rows.length) return;
  const db = await getDb();
  for (const r of rows) {
    if (!live()) return;
    await db.run(
      `UPDATE goal_history SET sync_status = 'synced', field_times = NULL
        WHERE user_id = ? AND effective_date = ? AND changed_at = ?`,
      [LOCAL_USER_ID, r.effective_date, r.changed_at]
    );
  }
}

/**
 * A server row into the phone's copy. A day changed here and not sent yet
 * stays: it is newer for this phone, and goes up with the next push. The
 * server's own time is kept for a row written from it, and its per-field
 * times stay on the server (a change made here records its own).
 */
export async function dbUpsertGoalHistoryFromServer(record) {
  if (!record || !isGoalHistoryDate(String(record.effective_date || ''))) return;
  const db = await getDb();
  const existing = _row(await db.query(
    `SELECT changed_at, sync_status FROM goal_history WHERE user_id = ? AND effective_date = ?`,
    [LOCAL_USER_ID, record.effective_date]
  ));
  if (existing?.sync_status === 'pending') return;
  const snapshot = typeof record.snapshot === 'string'
    ? record.snapshot
    : JSON.stringify(record.snapshot || {});
  await db.run(
    `INSERT INTO goal_history
       (user_id, effective_date, snapshot, field_times, changed_at, updated_at, source, sync_status)
     VALUES (?, ?, ?, NULL, ?, ?, ?, 'synced')
     ON CONFLICT(user_id, effective_date) DO UPDATE SET
       snapshot=excluded.snapshot,
       field_times=NULL,
       changed_at=excluded.changed_at,
       updated_at=excluded.updated_at,
       source=excluded.source,
       sync_status='synced'`,
    [
      LOCAL_USER_ID,
      record.effective_date,
      snapshot,
      record.changed_at || _now(),
      record.updated_at || record.changed_at || _now(),
      record.source || 'server',
    ]
  );
}

// Apply a server-pushed activity_log row to the local mirror.
export async function dbUpsertActivityFromServer(record) {
  const db = await getDb();
  const { id: serverId, deleted_at } = record;
  if (deleted_at) {
    await _applyServerDelete(db, 'activity_log', 'server_id = ?', [serverId], record);
    return;
  }
  // Match by server_id; if absent (first-pull), insert new
  const existing = await db.query(`SELECT id, sync_status FROM activity_log WHERE server_id = ? AND user_id = ?`, [serverId, LOCAL_USER_ID]);
  const row = _row(existing);
  // Changed here and not sent yet: that change stays, and goes up with the
  // next push (as for foods and meals).
  if (row?.sync_status === 'pending') return;
  if (row) {
    await db.run(
      `UPDATE activity_log SET date=?, name=?, kcal=?, duration_min=?, distance=?, source=?, met=?, is_template=?, updated_at=?, server_base=?, edit_times=NULL, sync_status='synced'
        WHERE id=?`,
      [record.date, record.name, record.kcal, record.duration_min, record.distance, record.source,
       record.met ?? null, record.is_template ? 1 : 0, record.updated_at, baseOf('activity_log', record), row.id]
    );
  } else {
    await db.run(
      `INSERT INTO activity_log (server_id, user_id, date, name, kcal, duration_min, distance, source, met, is_template, created_at, updated_at, server_base, sync_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced')`,
      [serverId, LOCAL_USER_ID, record.date, record.name, record.kcal,
       record.duration_min, record.distance, record.source,
       record.met ?? null, record.is_template ? 1 : 0,
       record.created_at || record.updated_at, record.updated_at, baseOf('activity_log', record)]
    );
  }
}

// ── Activity (manual exercise calorie offset) ─────────────────────────────

export async function dbGetActivity(date) {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM activity_log
      WHERE user_id = ? AND date = ? AND deleted_at IS NULL
      ORDER BY id ASC`,
    [LOCAL_USER_ID, date]
  );
  return r?.values || [];
}

export async function dbGetActivityRange(from, to) {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM activity_log
      WHERE user_id = ? AND date BETWEEN ? AND ? AND deleted_at IS NULL
      ORDER BY date ASC, id ASC`,
    [LOCAL_USER_ID, from, to]
  );
  return r?.values || [];
}

// Read wearable active_calories from local wellness_data (Health Connect on native).
// Highest single-source value to avoid double-counting when multiple sources exist.
export async function dbWearableActiveCalories(date) {
  const db = await getDb();
  const r = await db.query(
    `SELECT MAX(value) AS v FROM wellness_data
      WHERE user_id = ? AND date = ? AND metric_type = 'active_calories'`,
    [LOCAL_USER_ID, date]
  );
  const row = _row(r);
  return row?.v != null ? Math.max(0, Math.round(row.v)) : 0;
}

export async function dbSumActivity(date) {
  const db = await getDb();
  const r = await db.query(
    `SELECT COALESCE(SUM(kcal), 0) AS s FROM activity_log
      WHERE user_id = ? AND date = ? AND deleted_at IS NULL`,
    [LOCAL_USER_ID, date]
  );
  const row = _row(r);
  return Math.max(0, Math.round(row?.s || 0));
}

export async function dbCreateActivity(data) {
  const db = await getDb();
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO activity_log (user_id, date, name, kcal, duration_min, distance, source, met, is_template, created_at, updated_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [
      LOCAL_USER_ID,
      data.date,
      String(data.name || '').slice(0, 80),
      Math.max(0, Math.round(Number(data.kcal) || 0)),
      data.duration_min != null ? Math.max(0, Math.round(Number(data.duration_min))) : null,
      data.distance != null ? String(data.distance).slice(0, 40) : null,
      data.source || 'manual_form',
      (data.met != null && Number.isFinite(Number(data.met))) ? Math.max(0, Math.min(25, Number(data.met))) : null,
      data.is_template ? 1 : 0,
      now,
      now,
    ]
  );
  const r = await db.query(`SELECT * FROM activity_log WHERE id = last_insert_rowid()`);
  return _row(r);
}

export async function dbUpdateActivity(id, data) {
  const db = await getDb();
  const before = await _beforeEdit(db, 'activity_log', id);
  const existing = await db.query(`SELECT * FROM activity_log WHERE id = ? AND user_id = ?`, [id, LOCAL_USER_ID]);
  const row = _row(existing);
  if (!row) return null;
  const merged = { ...row, ...data };
  const now = _editNow();
  await db.run(
    `UPDATE activity_log
        SET name = ?, kcal = ?, duration_min = ?, distance = ?, source = ?, met = ?, is_template = ?, updated_at = ?, sync_status = 'pending'
      WHERE id = ?`,
    [
      String(merged.name || '').slice(0, 80),
      Math.max(0, Math.round(Number(merged.kcal) || 0)),
      merged.duration_min != null ? Math.max(0, Math.round(Number(merged.duration_min))) : null,
      merged.distance != null ? String(merged.distance).slice(0, 40) : null,
      merged.source || 'manual_form',
      (merged.met != null && Number.isFinite(Number(merged.met))) ? Math.max(0, Math.min(25, Number(merged.met))) : null,
      merged.is_template ? 1 : 0,
      now,
      id,
    ]
  );
  await _afterEdit(db, 'activity_log', id, before);
  const r = await db.query(`SELECT * FROM activity_log WHERE id = ?`, [id]);
  return _row(r);
}

export async function dbDeleteActivity(id) {
  const db = await getDb();
  const now = _editNow();
  await db.run(
    `UPDATE activity_log SET deleted_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ? AND user_id = ?`,
    [now, now, id, LOCAL_USER_ID]
  );
}

export async function dbUpsertFastFromServer(record) {
  const db = await getDb();
  const { id: serverId, deleted_at } = record;
  if (deleted_at) {
    await _applyServerDelete(db, 'fasts', 'server_id = ?', [serverId], record);
    return;
  }
  const existing = await db.query(`SELECT id, sync_status FROM fasts WHERE server_id = ? AND user_id = ?`, [serverId, LOCAL_USER_ID]);
  const row = _row(existing);
  // Changed here and not sent yet: that change stays, and goes up with the
  // next push (as for foods and meals).
  if (row?.sync_status === 'pending') return;
  if (row) {
    await db.run(
      `UPDATE fasts SET start_at=?, end_at=?, goal_hours=?, notes=?, updated_at=?, server_base=?, edit_times=NULL, sync_status='synced' WHERE id=?`,
      [record.start_at, record.end_at || null, record.goal_hours, record.notes || null, record.updated_at, baseOf('fasts', record), row.id]
    );
  } else {
    await db.run(
      `INSERT INTO fasts (server_id, user_id, start_at, end_at, goal_hours, notes, created_at, updated_at, server_base, sync_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced')`,
      [serverId, LOCAL_USER_ID, record.start_at, record.end_at || null,
       record.goal_hours, record.notes || null,
       record.created_at || record.updated_at, record.updated_at, baseOf('fasts', record)]
    );
  }
}

// ── Intermittent Fasting ─────────────────────────────────────────────────

function _fastRow(r) {
  if (!r) return null;
  return {
    id: r.id, server_id: r.server_id,
    user_id: r.user_id, start_at: r.start_at, end_at: r.end_at,
    goal_hours: r.goal_hours, notes: r.notes,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

export async function dbGetActiveFast() {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM fasts WHERE user_id = ? AND end_at IS NULL AND deleted_at IS NULL ORDER BY start_at DESC LIMIT 1`,
    [LOCAL_USER_ID]
  );
  return _fastRow((r?.values || [])[0]);
}

export async function dbGetFasts(limit = 60) {
  const db = await getDb();
  const r = await db.query(
    `SELECT * FROM fasts WHERE user_id = ? AND deleted_at IS NULL ORDER BY start_at DESC LIMIT ?`,
    [LOCAL_USER_ID, limit]
  );
  return (r?.values || []).map(_fastRow);
}

/**
 * A fast from a backup or an export, as it was (start, end, goal, note).
 * dbStartFast refuses while one is running, so restoring newest first lost
 * every fast after a running one. One already here (same start) isn't
 * added twice, and a running one isn't added beside the one running here.
 * Returns true when it was added.
 */
export async function dbRestoreFast(f) {
  if (!f || !f.start_at) return false;
  const db = await getDb();
  const same = await db.query(`SELECT id, end_at FROM fasts WHERE user_id = ? AND start_at = ? AND deleted_at IS NULL`, [LOCAL_USER_ID, f.start_at]);
  const here = (same?.values || [])[0];
  if (here) {
    // Running here and finished in the backup: it ends as it did there.
    if (here.end_at || !f.end_at) return false;
    await dbUpdateFast(here.id, { end_at: f.end_at, ...(f.notes != null ? { notes: String(f.notes).slice(0, 500) } : {}) });
    return true;
  }
  if (!f.end_at && await dbGetActiveFast()) return false;
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO fasts (user_id, start_at, end_at, goal_hours, notes, created_at, updated_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [LOCAL_USER_ID, f.start_at, f.end_at || null, Number(f.goal_hours) || 16,
      f.notes != null ? String(f.notes).slice(0, 500) : null, now, now]
  );
  return true;
}

export async function dbStartFast({ goal_hours = 16, start_at = null } = {}) {
  const db = await getDb();
  // Block double-start
  const active = await dbGetActiveFast();
  if (active) throw new Error('A fast is already in progress.');
  const sa = start_at || new Date().toISOString();
  const now = new Date().toISOString();
  const r = await db.run(
    `INSERT INTO fasts (user_id, start_at, goal_hours, created_at, updated_at, sync_status)
     VALUES (?, ?, ?, ?, ?, 'pending')`,
    [LOCAL_USER_ID, sa, Number(goal_hours) || 16, now, now]
  );
  const id = r?.changes?.lastId || (await db.query(`SELECT last_insert_rowid() as id`)).values?.[0]?.id;
  const row = await db.query(`SELECT * FROM fasts WHERE id = ?`, [id]);
  return _fastRow((row?.values || [])[0]);
}

export async function dbEndFast(id) {
  const db = await getDb();
  const before = await _beforeEdit(db, 'fasts', id);
  const now = new Date().toISOString();
  await db.run(
    `UPDATE fasts SET end_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ? AND user_id = ? AND end_at IS NULL`,
    [now, _editNow(), id, LOCAL_USER_ID]
  );
  await _afterEdit(db, 'fasts', id, before);
  const r = await db.query(`SELECT * FROM fasts WHERE id = ?`, [id]);
  return _fastRow((r?.values || [])[0]);
}

export async function dbUpdateFast(id, changes = {}) {
  const db = await getDb();
  const now = new Date().toISOString();
  const fields = [];
  const values = [];
  for (const k of ['start_at', 'end_at', 'goal_hours', 'notes']) {
    if (changes[k] !== undefined) { fields.push(`${k} = ?`); values.push(changes[k]); }
  }
  if (!fields.length) {
    const r = await db.query(`SELECT * FROM fasts WHERE id = ?`, [id]);
    return _fastRow((r?.values || [])[0]);
  }
  fields.push(`updated_at = ?`); values.push(_editNow());
  fields.push(`sync_status = 'pending'`);
  values.push(id, LOCAL_USER_ID);
  const before = await _beforeEdit(db, 'fasts', id);
  await db.run(`UPDATE fasts SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`, values);
  await _afterEdit(db, 'fasts', id, before);
  const r = await db.query(`SELECT * FROM fasts WHERE id = ?`, [id]);
  return _fastRow((r?.values || [])[0]);
}

export async function dbDeleteFast(id) {
  const db = await getDb();
  const now = new Date().toISOString();
  await db.run(
    `UPDATE fasts SET deleted_at = ?, updated_at = ?, sync_status = 'pending' WHERE id = ? AND user_id = ?`,
    [now, _editNow(), id, LOCAL_USER_ID]
  );
}

// ── Utilities ─────────────────────────────────────────────────────────────

function _parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

export { LOCAL_USER_ID };

// ── Coaching messages (server mode) ───────────────────────────────────────
// The phone's copy of the conversations this account can read. Rows from
// the server are keyed by uuid, the same id a message written here went up
// with, so a message sent from here and pulled back is one row.

const _MSG_COLS = ['server_id', 'uuid', 'pairing_id', 'sender_id', 'body', 'image', 'image_local', 'post_path',
  'recommendation_id', 'read_at', 'created_at', 'updated_at', 'deleted_at', 'error', 'sync_status'];

/** One conversation, oldest first. */
export async function dbCoachMessages(pairingId) {
  const db = await getDb();
  return _rows(await db.query(`SELECT * FROM coach_messages WHERE pairing_id = ? ORDER BY created_at, id`, [Number(pairingId)]));
}

/** Messages from the server: the server's copy wins, unless this phone has a
 *  delete of its own still waiting. */
export async function dbUpsertCoachMessages(rows = []) {
  const db = await getDb();
  for (const m of rows) {
    if (!m?.uuid) continue;
    const local = _row(await db.query(`SELECT sync_status FROM coach_messages WHERE uuid = ?`, [m.uuid]));
    if (local?.sync_status === 'pending_delete' && !m.deleted_at) continue;
    await db.run(`DELETE FROM coach_messages WHERE uuid = ?`, [m.uuid]);
    await db.run(
      `INSERT INTO coach_messages (server_id, uuid, pairing_id, sender_id, body, image, recommendation_id, read_at, created_at, updated_at, deleted_at, sync_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced')`,
      [m.id ?? null, m.uuid, m.pairing_id, m.sender_id ?? null, m.body ?? null, m.image ?? null, m.recommendation_id ?? null,
        m.read_at ?? null, m.created_at ?? null, m.updated_at ?? null, m.deleted_at ?? null]
    );
  }
}

/** A message written here: waits as 'pending' until it reaches the server. */
export async function dbQueueCoachMessage(row) {
  const db = await getDb();
  const cols = _MSG_COLS.filter(c => row[c] !== undefined);
  await db.run(`INSERT OR REPLACE INTO coach_messages (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map(c => row[c]));
}

export async function dbPendingCoachMessages() {
  const db = await getDb();
  return _rows(await db.query(`SELECT * FROM coach_messages WHERE sync_status IN ('pending', 'pending_delete') ORDER BY created_at, id`, []));
}

/** Gone from this phone (a delete the server never needed: it never had it). */
export async function dbForgetCoachMessage(uuid) {
  const db = await getDb();
  await db.run(`DELETE FROM coach_messages WHERE uuid = ?`, [uuid]);
}

/** A message that could not go (the conversation closed): kept, marked. */
export async function dbFailCoachMessage(uuid, error) {
  const db = await getDb();
  await db.run(`UPDATE coach_messages SET sync_status = 'failed', error = ? WHERE uuid = ?`, [String(error || ''), uuid]);
}

/** Your own message deleted here: gone at once if it never could go (failed),
 *  else shown as deleted and the delete waits for the server. A message still
 *  being sent is deleted there too, once it arrives. */
export async function dbDeleteCoachMessage(uuid) {
  const db = await getDb();
  const r = _row(await db.query(`SELECT sync_status FROM coach_messages WHERE uuid = ?`, [uuid]));
  if (!r) return;
  if (r.sync_status === 'failed') {
    await db.run(`DELETE FROM coach_messages WHERE uuid = ?`, [uuid]);
    return;
  }
  await db.run(`UPDATE coach_messages SET body = NULL, image = NULL, image_local = NULL, deleted_at = ?, sync_status = 'pending_delete' WHERE uuid = ?`, [_now(), uuid]);
}

/** Conversations this account may no longer read (a coach whose client left)
 *  are dropped. Returns the photos they held, so their copies go too. */
export async function dbKeepCoachConversations(pairingIds = []) {
  const db = await getDb();
  const keep = (pairingIds || []).map(Number).filter(Number.isFinite);
  const where = keep.length ? `pairing_id NOT IN (${keep.map(() => '?').join(',')})` : '1 = 1';
  const photos = _rows(await db.query(`SELECT image FROM coach_messages WHERE ${where} AND image IS NOT NULL`, keep)).map(r => r.image);
  await db.run(`DELETE FROM coach_messages WHERE ${where}`, keep);
  return photos;
}

// ── Coaching recommendations (server mode) ────────────────────────────────
// The phone's copy of what was recommended to this account, keyed by the
// server's id. An answer made here (Accept works offline: the goals change
// on the phone) waits as sync_status 'pending' with the answer in status
// and response_note, and goes up with the next push.

function _parseRec(r) {
  if (!r) return null;
  return { ...r, id: r.server_id, local_id: r.id, payload: _parseJson(r.payload, {}) };
}

export async function dbCoachRecommendations() {
  const db = await getDb();
  return _rows(await db.query(`SELECT * FROM coach_recommendations WHERE deleted_at IS NULL ORDER BY created_at DESC, server_id DESC`, [])).map(_parseRec);
}

/** Rows from the server. An answer still waiting here stays, unless the
 *  server's row is no longer pending (replaced, withdrawn, answered). */
export async function dbUpsertCoachRecommendations(rows = []) {
  const db = await getDb();
  for (const r of rows) {
    if (r?.id == null) continue;
    const local = _row(await db.query(`SELECT sync_status FROM coach_recommendations WHERE server_id = ?`, [r.id]));
    if (local?.sync_status === 'pending' && r.status === 'pending') continue;
    await db.run(`DELETE FROM coach_recommendations WHERE server_id = ?`, [r.id]);
    await db.run(
      `INSERT OR REPLACE INTO coach_recommendations (server_id, pairing_id, kind, date, payload, note, status, response_note, created_at, responded_at, updated_at, deleted_at, sync_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced')`,
      [r.id, r.pairing_id, r.kind, r.date ?? null, JSON.stringify(r.payload ?? {}), r.note ?? null, r.status, r.response_note ?? null,
        r.created_at ?? null, r.responded_at ?? null, r.updated_at ?? null, r.deleted_at ?? null]
    );
  }
}

/** The server's row, taken as it is (an answer it refused, or one gone). */
export async function dbSettleCoachRecommendation(r) {
  if (r?.id == null) return;
  const db = await getDb();
  await db.run(`DELETE FROM coach_recommendations WHERE server_id = ?`, [r.id]);
  await db.run(
    `INSERT OR REPLACE INTO coach_recommendations (server_id, pairing_id, kind, date, payload, note, status, response_note, created_at, responded_at, updated_at, deleted_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced')`,
    [r.id, r.pairing_id, r.kind, r.date ?? null, JSON.stringify(r.payload ?? {}), r.note ?? null, r.status, r.response_note ?? null,
      r.created_at ?? null, r.responded_at ?? null, r.updated_at ?? null, r.deleted_at ?? null]
  );
}

/** Keep only these (the server's full list for this account). */
export async function dbKeepCoachRecommendations(ids = []) {
  const db = await getDb();
  const keep = (ids || []).map(Number).filter(Number.isFinite);
  const where = keep.length ? `server_id NOT IN (${keep.map(() => '?').join(',')})` : '1 = 1';
  await db.run(`DELETE FROM coach_recommendations WHERE ${where} AND sync_status != 'pending'`, keep);
}

/** The answer, made here: waits for the server. */
export async function dbAnswerCoachRecommendation(serverId, status, responseNote) {
  const db = await getDb();
  await db.run(`UPDATE coach_recommendations SET status = ?, response_note = ?, responded_at = ?, sync_status = 'pending' WHERE server_id = ?`,
    [status, responseNote ?? null, _now(), serverId]);
}

export async function dbPendingCoachAnswers() {
  const db = await getDb();
  return _rows(await db.query(`SELECT server_id AS id, status, response_note FROM coach_recommendations WHERE sync_status = 'pending'`, []));
}
