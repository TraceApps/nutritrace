import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { foldText } from './lib/search-text.js';
import { fillProfileFromSetup } from './lib/profile-fields.js';
import { fieldTimesSql } from './lib/field-sync.js';
import { SYNC_FIELDS } from './lib/sync-fields.js';
import { ensureGoalHistoryBaseline } from './lib/goal-history-baseline.js';
import { hydrationPct } from './lib/withings-hydration.js';
import { clearDeletedValues } from './lib/setting-merge.js';

const dbPath = process.env.DB_PATH || './nutritrace.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Accent-insensitive text search: `fold(name) LIKE '%platano%'` finds
// "Plátano". SQLite's own LIKE folds ASCII case and nothing else, so a
// food named in Spanish, Portuguese or French could not be found without
// typing the accent. Same definition the client searches with.
db.function('fold', { deterministic: true }, (s) => foldText(s));

// ── Core tables ────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    full_name     TEXT,
    nickname      TEXT,
    birthday      TEXT,
    gender        TEXT,
    avatar_url    TEXT,
    role          TEXT NOT NULL DEFAULT 'user',
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS foods (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    brand      TEXT,
    nutrition  TEXT DEFAULT '{}',
    portion    REAL DEFAULT 100,
    unit       TEXT DEFAULT 'g',
    img_url    TEXT,
    notes      TEXT,
    category   TEXT,
    barcode    TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS meals (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    nutrition  TEXT DEFAULT '{}',
    items      TEXT DEFAULT '[]',
    img_url    TEXT,
    notes      TEXT,
    is_recipe  INTEGER DEFAULT 0,
    portion    REAL DEFAULT 100,
    unit       TEXT DEFAULT 'g',
    servings   INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS diary (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
    date       TEXT NOT NULL,
    items      TEXT DEFAULT '[]',
    body_stats TEXT DEFAULT '{}',
    water      TEXT DEFAULT '[]',
    notes      TEXT DEFAULT NULL,
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(date, user_id)
  );

  -- Per-item deletion tombstones for the diary. Any client PUT that omits
  -- an item is normally treated as "preserve, client is stale". Explicit
  -- deletions land here so other clients pulling this day drop the item
  -- locally too. kind='item' | 'water'. Composite PK keeps re-adds of the
  -- same uuid idempotent (INSERT OR IGNORE).
  CREATE TABLE IF NOT EXISTS diary_tombstones (
    user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
    date        TEXT NOT NULL,
    kind        TEXT NOT NULL,
    uuid        TEXT NOT NULL,
    deleted_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, date, kind, uuid)
  );
  CREATE INDEX IF NOT EXISTS idx_diary_tombstones_user_date
    ON diary_tombstones(user_id, date);
  CREATE INDEX IF NOT EXISTS idx_diary_tombstones_deleted
    ON diary_tombstones(deleted_at);

  CREATE TABLE IF NOT EXISTS user_settings (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key        TEXT NOT NULL,
    value      TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, key)
  );

  -- The goals in effect on each local calendar day (lib/goal-history.js):
  -- one complete configuration per person per date, so a report on a past
  -- week can compare intake with the target that was in effect then. Dates
  -- before the first row are unknown on purpose; nothing is invented from
  -- today's settings. field_times is part of the first version of the table;
  -- a build that created goal_history without it is not supported.
  CREATE TABLE IF NOT EXISTS goal_history (
    user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    effective_date TEXT NOT NULL,
    snapshot       TEXT NOT NULL,
    changed_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
    source         TEXT DEFAULT NULL,
    -- When each field of the snapshot last changed ({ field: time }), so
    -- two devices changing different settings on one day merge as the
    -- settings themselves do (lib/goal-history.js captureGoalSnapshot).
    field_times    TEXT DEFAULT NULL,
    PRIMARY KEY (user_id, effective_date)
  );
  CREATE INDEX IF NOT EXISTS idx_goal_history_user_date
    ON goal_history(user_id, effective_date);

  CREATE TABLE IF NOT EXISTS app_config (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    used       INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS invite_tokens (
    token      TEXT PRIMARY KEY,
    email      TEXT,
    role       TEXT NOT NULL DEFAULT 'user',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    expires_at TEXT NOT NULL,
    used       INTEGER DEFAULT 0
  );

  -- Personal access tokens for the federation API (/api/v1/*).
  -- Token raw value is never stored; only the SHA-256 hash. See
  -- docs/federation.md for the auth contract.
  CREATE TABLE IF NOT EXISTS api_tokens (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    scopes       TEXT NOT NULL DEFAULT '[]',  -- JSON array of scope strings
    expires_at   TEXT,                         -- NULL = never expires
    last_used_at TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);

  -- Outgoing webhooks. secret_encrypted is AES-256-GCM (token-crypto.js),
  -- not hashed like api_tokens.token_hash, because the server needs the
  -- plaintext back later to compute each delivery's HMAC.
  CREATE TABLE IF NOT EXISTS webhooks (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    url                  TEXT NOT NULL,
    secret_encrypted     TEXT NOT NULL,
    events               TEXT NOT NULL DEFAULT '[]',  -- JSON array of event names
    enabled              INTEGER NOT NULL DEFAULT 1,
    last_delivery_at     TEXT,
    last_delivery_status TEXT,                        -- 'success' | 'failed' | NULL
    last_delivery_error  TEXT,
    created_at           TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_webhooks_user ON webhooks(user_id);
`);

// ── Wellness tables ────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS wellness_data (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER,
    date        TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'fitbit',
    metric_type TEXT NOT NULL,
    value       REAL,
    metadata    TEXT DEFAULT '{}',
    synced_at   TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, date, source, metric_type)
  );

  -- user_id = NULL in single-user mode; INTEGER PRIMARY KEY allows any value incl. 0
  CREATE TABLE IF NOT EXISTS fitbit_tokens (
    user_id        INTEGER PRIMARY KEY,
    access_token   TEXT NOT NULL,
    refresh_token  TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    fitbit_user_id TEXT
  );

  -- Google Health API tokens — successor to Fitbit Web API (Sept 2026 cutoff).
  -- Wider TEXT columns: Google access tokens are ~2KB (vs Fitbit's ~1KB).
  -- google_user_id stores the response from users.getIdentity for cross-ref.
  CREATE TABLE IF NOT EXISTS google_health_tokens (
    user_id        INTEGER PRIMARY KEY,
    access_token   TEXT NOT NULL,
    refresh_token  TEXT NOT NULL,
    expires_at     TEXT NOT NULL,
    google_user_id TEXT,
    fitbit_user_id TEXT  -- legacy Fitbit encodedId (from getIdentity), helps bridge old Fitbit data
  );

  CREATE TABLE IF NOT EXISTS withings_tokens (
    user_id          INTEGER PRIMARY KEY,
    access_token     TEXT NOT NULL,
    refresh_token    TEXT NOT NULL,
    expires_at       TEXT NOT NULL,
    withings_user_id TEXT
  );

  -- OAuth 1.0a tokens (no expiry — revoke by deleting)
  CREATE TABLE IF NOT EXISTS garmin_tokens (
    user_id        INTEGER PRIMARY KEY,
    access_token   TEXT NOT NULL,
    access_secret  TEXT NOT NULL,
    garmin_user_id TEXT
  );

  -- Garmin Personal API (#279): the person's own API key and the access
  -- token it buys, both encrypted (lib/token-crypto.js). One row per user
  -- (0 in single-user mode), no FK like the other wearable token tables.
  CREATE TABLE IF NOT EXISTS garmin_personal (
    user_id          INTEGER PRIMARY KEY,
    api_key          TEXT NOT NULL,
    region           TEXT NOT NULL DEFAULT 'global',
    access_token     TEXT,
    token_expires_at TEXT,
    key_expires_at   TEXT,
    state            TEXT NOT NULL DEFAULT 'ok',
    last_error       TEXT,
    last_attempt_at  TEXT,
    last_sync_at     TEXT,
    backfilled_at    TEXT,
    expiry_notice    TEXT,
    created_at       TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS ai_chat_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT NOT NULL,
    content    TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ai_chat_history_user ON ai_chat_history(user_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_foods_user ON foods(user_id);
  CREATE INDEX IF NOT EXISTS idx_meals_user ON meals(user_id);
  CREATE INDEX IF NOT EXISTS idx_diary_user_date ON diary(user_id, date);
  CREATE INDEX IF NOT EXISTS idx_wellness_user_date ON wellness_data(user_id, date);

  -- OAuth PKCE state store — persisted so server restarts during auth flow don't break it
  CREATE TABLE IF NOT EXISTS oauth_state (
    state       TEXT PRIMARY KEY,
    user_id     INTEGER,
    provider    TEXT NOT NULL,
    data        TEXT NOT NULL DEFAULT '{}',
    expires_at  TEXT NOT NULL
  );

  -- Food sharing: specific user grants (used when visibility = 'specific')
  CREATE TABLE IF NOT EXISTS food_shares (
    food_id  INTEGER NOT NULL REFERENCES foods(id) ON DELETE CASCADE,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (food_id, user_id)
  );

  -- Meal/recipe sharing: specific user grants
  CREATE TABLE IF NOT EXISTS meal_shares (
    meal_id  INTEGER NOT NULL REFERENCES meals(id) ON DELETE CASCADE,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (meal_id, user_id)
  );

  -- Workout activity logs (from Fitbit / Garmin)
  CREATE TABLE IF NOT EXISTS workouts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER,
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

  -- Manually-logged activity entries (issue #3 — Activity diary section)
  -- Sums per date offset the daily calorie goal per manualActivityPolicy.
  CREATE TABLE IF NOT EXISTS activity_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE,
    date          TEXT NOT NULL,
    name          TEXT NOT NULL,
    kcal          INTEGER NOT NULL,
    duration_min  INTEGER,
    distance      TEXT,
    source        TEXT NOT NULL DEFAULT 'manual_form',
    met           REAL DEFAULT NULL,
    is_template   INTEGER DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now')),
    deleted_at    TEXT DEFAULT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_activity_user_date ON activity_log(user_id, date);
  CREATE INDEX IF NOT EXISTS idx_activity_updated   ON activity_log(updated_at);
  CREATE INDEX IF NOT EXISTS idx_activity_deleted   ON activity_log(deleted_at);

  -- Intermittent fasting tracker — opt-in via the Diary 'Show Fasting Tracker'
  -- setting. end_at IS NULL means an active fast. goal_hours stores the user's
  -- chosen target (16, 18, 20, 23 OMAD, or custom).
  CREATE TABLE IF NOT EXISTS fasts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
    start_at    TEXT NOT NULL,
    end_at      TEXT,
    goal_hours  REAL NOT NULL DEFAULT 16,
    notes       TEXT,
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now')),
    deleted_at  TEXT DEFAULT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fasts_user_start ON fasts(user_id, start_at);
  CREATE INDEX IF NOT EXISTS idx_fasts_updated    ON fasts(updated_at);
  CREATE INDEX IF NOT EXISTS idx_fasts_active     ON fasts(user_id, end_at);

  -- OIDC providers — admin-managed list; client_secret encrypted via
  -- server/lib/token-crypto.js so a leaked DB doesn't hand out IdP creds.
  CREATE TABLE IF NOT EXISTS oidc_providers (
    id                            INTEGER PRIMARY KEY AUTOINCREMENT,
    issuer_url                    TEXT NOT NULL,
    client_id                     TEXT NOT NULL,
    client_secret                 TEXT,                                -- encrypted
    redirect_uris                 TEXT NOT NULL DEFAULT '[]',          -- JSON array
    scope                         TEXT NOT NULL DEFAULT 'openid profile email',
    token_endpoint_auth_method    TEXT NOT NULL DEFAULT 'client_secret_post',
    response_types                TEXT NOT NULL DEFAULT '["code"]',    -- JSON array
    id_token_signed_response_alg  TEXT NOT NULL DEFAULT 'RS256',
    userinfo_signed_response_alg  TEXT NOT NULL DEFAULT 'none',
    request_timeout_ms            INTEGER NOT NULL DEFAULT 30000,
    auto_register                 INTEGER NOT NULL DEFAULT 0, -- legacy, kept for migrations
    auto_link_verified_email      INTEGER NOT NULL DEFAULT 1, -- ON by default; safe (just trusts the IdP)
    auto_register_new_users       INTEGER NOT NULL DEFAULT 0, -- OFF by default; gates blanket onboarding
    admin_group_claim             TEXT,
    admin_group_value             TEXT,
    display_name                  TEXT,
    logo_url                      TEXT,
    is_active                     INTEGER NOT NULL DEFAULT 1,
    created_at                    TEXT DEFAULT (datetime('now')),
    updated_at                    TEXT DEFAULT (datetime('now'))
  );

  -- Per-user OIDC links — one row per (user, provider) link. Lets a single
  -- user authenticate via N IdPs without bloating the users table.
  CREATE TABLE IF NOT EXISTS user_oidc_links (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    oidc_provider_id  INTEGER NOT NULL REFERENCES oidc_providers(id) ON DELETE CASCADE,
    oidc_sub          TEXT NOT NULL,
    email_verified    INTEGER DEFAULT 0,
    last_login_at     TEXT,
    created_at        TEXT DEFAULT (datetime('now')),
    UNIQUE (oidc_provider_id, oidc_sub)
  );
  CREATE INDEX IF NOT EXISTS idx_user_oidc_links_user ON user_oidc_links(user_id);
`);

// The rebuild below SELECTs `email` from the old users table. Fresh installs
// create users without an email column (see CREATE TABLE IF NOT EXISTS above),
// so we must add it BEFORE the rebuild runs or the INSERT SELECT crashes with
// "no such column: email". The redundant ALTER further down is a no-op once
// this has fired.
if (!db.prepare(`PRAGMA table_info(users)`).all().some(r => r.name === 'email')) {
  db.exec(`ALTER TABLE users ADD COLUMN email TEXT`);
}

// Allow password_hash to be NULL for OIDC-only users (legacy schemas had NOT NULL).
// SQLite doesn't support ALTER COLUMN; we rebuild the table.
//
// CRITICAL: foreign_keys MUST be disabled around the rebuild. With FK
// enforcement ON, DROP TABLE on the parent will trigger cascade deletes on
// every child table that references users(id) ON DELETE CASCADE — which is
// user_settings, food_shares, meal_shares, ai_chat_history, activity_log,
// user_oidc_links, etc. — wiping user-scoped data. Following SQLite's
// recommended safe-rebuild recipe:
// https://www.sqlite.org/lang_altertable.html#otheralter
{
  const colInfo = db.prepare(`PRAGMA table_info(users)`).all();
  const pwCol = colInfo.find(c => c.name === 'password_hash');
  if (pwCol && pwCol.notnull) {
    db.pragma('foreign_keys = OFF');
    try {
      const rebuild = db.transaction(() => {
        db.exec(`
          CREATE TABLE users_new (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            username      TEXT UNIQUE NOT NULL,
            password_hash TEXT,
            full_name     TEXT,
            nickname      TEXT,
            birthday      TEXT,
            gender        TEXT,
            avatar_url    TEXT,
            role          TEXT NOT NULL DEFAULT 'user',
            email         TEXT,
            created_at    TEXT DEFAULT (datetime('now'))
          );
          INSERT INTO users_new SELECT id, username, password_hash, full_name, nickname, birthday, gender, avatar_url, role, email, created_at FROM users;
          DROP TABLE users;
          ALTER TABLE users_new RENAME TO users;
        `);
      });
      rebuild();
      // Sanity: with FKs back on, validate that no child table holds an
      // orphaned user_id. If anything's broken, surface it loudly rather
      // than silently corrupt the DB.
      const violations = db.prepare(`PRAGMA foreign_key_check`).all();
      if (violations.length) {
        console.error('[db] FK violations after users rebuild:', violations);
      }
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
}

// ── Migrations ─────────────────────────────────────────────────────────────
function columnExists(table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(r => r.name === col);
}

// Rebuild users table if it was created by an older incomplete schema
if (!columnExists('users', 'username')) {
  db.exec(`
    DROP TABLE IF EXISTS users;
    CREATE TABLE users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name     TEXT,
      nickname      TEXT,
      birthday      TEXT,
      gender        TEXT,
      avatar_url    TEXT,
      role          TEXT NOT NULL DEFAULT 'user',
      created_at    TEXT DEFAULT (datetime('now'))
    );
  `);
}

if (!columnExists('users', 'email')) {
  db.exec(`ALTER TABLE users ADD COLUMN email TEXT`);
}

if (!columnExists('foods', 'user_id')) {
  db.exec(`ALTER TABLE foods ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE`);
}
if (!columnExists('meals', 'user_id')) {
  db.exec(`ALTER TABLE meals ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE`);
}

// diary needs a rebuild to get the composite UNIQUE(date, user_id)
if (!columnExists('wellness_data', 'device_model')) {
  db.exec(`ALTER TABLE wellness_data ADD COLUMN device_model TEXT DEFAULT NULL`);
}

// #206: prune Health Connect body-composition rows written as literal 0
// by the pre-fix client. Same cleanup runs on the Android side (see
// src/lib/db-native.js) so the local DB is clean; this pass handles
// rows that were already pushed up to the server before the fix. None
// of these metrics has a legitimate zero reading (0 kg lean mass or
// 0 kcal BMR is nonsense), so the DELETE is safe. Runs once per boot
// because the new client omits the key rather than writing zero, so
// after the first run the DELETE is a no-op. If anyone opens a
// stored-0 defence issue for a different metric, add it to this list.
try {
  db.prepare(`
    DELETE FROM wellness_data
     WHERE source = 'health_connect'
       AND value  = 0
       AND metric_type IN (
         'bone_mass_kg', 'lean_mass_kg', 'basal_metabolic_rate',
         'body_fat_pct', 'body_temperature', 'vo2_max',
         'respiratory_rate', 'spo2_avg'
       )
  `).run();
} catch (e) {
  console.warn('[db] wellness_data zero-value prune skipped:', e?.message || e);
}

if (!columnExists('diary', 'user_id')) {
  db.exec(`
    ALTER TABLE diary ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;

    CREATE TABLE diary_new (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
      date       TEXT NOT NULL,
      items      TEXT DEFAULT '[]',
      body_stats TEXT DEFAULT '{}',
      water      TEXT DEFAULT '[]',
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(date, user_id)
    );
    INSERT INTO diary_new (id, user_id, date, items, body_stats, water, updated_at)
      SELECT id, user_id, date, items, body_stats, water, updated_at FROM diary;
    DROP TABLE diary;
    ALTER TABLE diary_new RENAME TO diary;
  `);
}

// ── Sharing migrations ──────────────────────────────────────────────────────
if (!columnExists('foods', 'visibility')) {
  db.exec(`ALTER TABLE foods ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'`);
}
if (!columnExists('foods', 'source_id')) {
  db.exec(`ALTER TABLE foods ADD COLUMN source_id INTEGER`);
}
if (!columnExists('meals', 'visibility')) {
  db.exec(`ALTER TABLE meals ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'`);
}
if (!columnExists('meals', 'source_id')) {
  db.exec(`ALTER TABLE meals ADD COLUMN source_id INTEGER`);
}

// ── Cross-app federation source metadata (CT recipes into NT, and any
//    future cross-app importers). source_id above is an INTEGER used by
//    the "copy from group" flow and is not usable as a text external id.
//    These columns give us a proper federation identity per meal plus a
//    UI-visible warning list for imports where some ingredients arrived
//    without nutrition data.
//      source_app: 'cooktrace', 'lifttrace-recipe', etc.
//                  null means created inside NT, unaffected.
//      source_external_id: the source app's row id (string, so callers
//                          can namespace freely without a schema change).
//      source_url: deep link back to the source (recipe page, etc).
//                  Rendered as a small link on the row.
//      import_warnings: nullable JSON array of strings. CT's rollup
//                       emits one warning per ingredient it couldn't
//                       sum (missing nutrition, unit mismatch, etc);
//                       those get shown on the NT recipe row so the
//                       user knows the total is a lower bound.
if (!columnExists('meals', 'source_app')) {
  db.exec(`ALTER TABLE meals ADD COLUMN source_app TEXT`);
}
if (!columnExists('meals', 'source_external_id')) {
  db.exec(`ALTER TABLE meals ADD COLUMN source_external_id TEXT`);
}
if (!columnExists('meals', 'source_url')) {
  db.exec(`ALTER TABLE meals ADD COLUMN source_url TEXT`);
}
if (!columnExists('meals', 'import_warnings')) {
  db.exec(`ALTER TABLE meals ADD COLUMN import_warnings TEXT`);
}
// Partial index so a pulled-from-CookTrace recipe can upsert by
// (user, source, ext_id) without a scan when NT re-imports it.
// WHERE clause keeps rows with no federation metadata out of the
// index entirely so it stays tiny.
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_meals_source_ext
    ON meals(user_id, source_app, source_external_id)
    WHERE source_app IS NOT NULL AND source_external_id IS NOT NULL
`);

// Same federation identity on foods for the CT-pantry-into-NT-foods pull.
// Only source_external_id namespaces the row on its source (e.g.
// 'pantry:42'); source_app / source_url mirror the meals-side semantics.
if (!columnExists('foods', 'source_app')) {
  db.exec(`ALTER TABLE foods ADD COLUMN source_app TEXT`);
}
if (!columnExists('foods', 'source_external_id')) {
  db.exec(`ALTER TABLE foods ADD COLUMN source_external_id TEXT`);
}
if (!columnExists('foods', 'source_url')) {
  db.exec(`ALTER TABLE foods ADD COLUMN source_url TEXT`);
}
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_foods_source_ext
    ON foods(user_id, source_app, source_external_id)
    WHERE source_app IS NOT NULL AND source_external_id IS NOT NULL
`);

// ── Sync migrations (Phase 2) ──────────────────────────────────────────────
// Add updated_at to tables that lack it (needed for differential sync)
if (!columnExists('foods', 'updated_at')) {
  db.exec(`ALTER TABLE foods ADD COLUMN updated_at TEXT`);
  db.exec(`UPDATE foods SET updated_at = COALESCE(created_at, datetime('now'))`);
}
if (!columnExists('meals', 'updated_at')) {
  db.exec(`ALTER TABLE meals ADD COLUMN updated_at TEXT`);
  db.exec(`UPDATE meals SET updated_at = COALESCE(created_at, datetime('now'))`);
}

// Heal any rows where updated_at slipped through as NULL — possibly via
// older POST /foods or POST /meals paths that didn't always set it, or via
// the bulk-import path before #39 was fixed (reported by nomad64 — rows
// imported via Settings → Bulk Food Import never appeared on Android).
// Reported originally by tellis82 in #13: rows with null updated_at vanish
// from the Android app because differential sync filters with
// `updated_at >= ?` and SQLite's NULL never satisfies that comparison.
//
// Use datetime('now') (not created_at) so previously-broken rows become
// visible to the *next* delta pull. Setting to created_at would put the
// timestamp in the past, often before the client's last-pull cursor, and
// the rows would stay invisible until the next full re-sync. Idempotent:
// only touches NULL rows; never overwrites a real updated_at.
db.exec(`UPDATE foods SET updated_at = datetime('now') WHERE updated_at IS NULL`);
db.exec(`UPDATE meals SET updated_at = datetime('now') WHERE updated_at IS NULL`);
if (!columnExists('user_settings', 'updated_at')) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN updated_at TEXT`);
  db.exec(`UPDATE user_settings SET updated_at = datetime('now')`);
}

// Soft deletes — deleted_at column on all syncable tables
if (!columnExists('foods', 'deleted_at')) {
  db.exec(`ALTER TABLE foods ADD COLUMN deleted_at TEXT DEFAULT NULL`);
}
if (!columnExists('meals', 'deleted_at')) {
  db.exec(`ALTER TABLE meals ADD COLUMN deleted_at TEXT DEFAULT NULL`);
}
if (!columnExists('meals', 'servings')) {
  // Recipe yields. Existing migrated rows stay NULL — the editor treats NULL
  // as "unset" (blank field, acts as 1 in math). New recipes saved after this
  // feature ships always write an explicit value (>=1). The CREATE TABLE
  // default of 1 still applies to fresh installs that INSERT without
  // specifying servings, which should never happen via the editor path.
  db.exec(`ALTER TABLE meals ADD COLUMN servings INTEGER`);
}
if (!columnExists('diary', 'deleted_at')) {
  db.exec(`ALTER TABLE diary ADD COLUMN deleted_at TEXT DEFAULT NULL`);
}
if (!columnExists('diary', 'notes')) {
  db.exec(`ALTER TABLE diary ADD COLUMN notes TEXT DEFAULT NULL`);
}
// #207: per-day completion mark. NULL means unmarked; a timestamp means
// the user explicitly closed the day (all meals + snacks logged). Purely
// a visual affordance on the week strip and date picker, no calculations
// depend on it.
if (!columnExists('diary', 'completed_at')) {
  db.exec(`ALTER TABLE diary ADD COLUMN completed_at TEXT DEFAULT NULL`);
}
// #207 (per-meal companion): opt-in per-meal completion marks. JSON
// array of meal slot indexes the user has explicitly marked complete
// (e.g. [0, 2] means Breakfast + Dinner are closed). NULL when the
// user has never touched a per-meal mark on this day. Gated on the
// client side by the diaryShowMealCompletion setting; the column is
// always present so a device with the setting on can sync to one that
// has it off without schema drift.
if (!columnExists('diary', 'completed_meals')) {
  db.exec(`ALTER TABLE diary ADD COLUMN completed_meals TEXT DEFAULT NULL`);
}
if (!columnExists('user_settings', 'deleted_at')) {
  db.exec(`ALTER TABLE user_settings ADD COLUMN deleted_at TEXT DEFAULT NULL`);
}




// ── When the server last wrote a row (the Android pull's cursor) ──────────
// updated_at on foods, meals, activities and fasts is when the edit was
// made: a phone's push keeps its edit time (on the server's clock), so
// last-write-wins compares edits, not arrivals. The pull can't use it as
// its cursor, since an edit made offline is older than other devices' last
// pull. changed_at is the server's time of every write, set by triggers so
// no writer can miss it.
for (const t of ['foods', 'meals', 'activity_log', 'fasts']) {
  if (!columnExists(t, 'changed_at')) {
    db.exec(`ALTER TABLE ${t} ADD COLUMN changed_at TEXT`);
    db.exec(`UPDATE ${t} SET changed_at = COALESCE(updated_at, datetime('now'))`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_${t}_changed ON ${t}(changed_at);
    CREATE TRIGGER IF NOT EXISTS trg_${t}_changed_ins AFTER INSERT ON ${t}
    BEGIN UPDATE ${t} SET changed_at = datetime('now') WHERE id = NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS trg_${t}_changed_upd AFTER UPDATE ON ${t}
    FOR EACH ROW WHEN NEW.changed_at IS OLD.changed_at
    BEGIN UPDATE ${t} SET changed_at = datetime('now') WHERE id = NEW.id; END;
  `);
}

// ── Create keys (lib/create-keys.js) ──────────────────────────────────────
// A row the Android app makes carries a stable key, so sending it twice
// (a retry, a lost answer) makes it once.
for (const t of ['foods', 'meals', 'activity_log', 'fasts']) {
  if (!columnExists(t, 'client_key')) db.exec(`ALTER TABLE ${t} ADD COLUMN client_key TEXT DEFAULT NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_${t}_client_key ON ${t}(user_id, client_key)`);
}

// ── When each field of a synced row last changed ──────────────────────────
// field_times: { field: time, _base: time } (lib/field-sync.js). Two edits
// of one row meet field by field, and the newer edit of each field stays
// (routes/sync.js, and the routes a save sends what it changed to).
// Triggers stamp every write that changes a field (the web, Trace, MCP,
// imports, restores), unless the write stamps its own (a merged edit, at
// the time it was made). A delete, or a row brought back, stamps
// deleted_at: a delete made before a later edit doesn't win. Rows from
// before count from their updated_at until their first write. A day's
// measurements are fields of their own (body_stats.<key>,
// lib/body-stats-merge.js): every write that changes one stamps it, set,
// changed or taken away, and a day made with them stamps them from its own
// time. A day's own updated_at moves with every food logged, so it stands
// for none of them. Server only: never sent to an app.
// ── Categories as a list (#332) ─────────────────────────────────────────
// The app picks several categories; foods kept one (`category`, still the
// first, for older apps, the API and exports) and meals none. Both keep the
// list in `categories` (JSON); a food's single category becomes its list.
// Before the field-time triggers below, which name every synced column.
if (!columnExists('foods', 'categories')) {
  db.exec(`ALTER TABLE foods ADD COLUMN categories TEXT DEFAULT NULL`);
  db.exec(`UPDATE foods SET categories = json_array(trim(category)) WHERE category IS NOT NULL AND trim(category) != ''`);
}
if (!columnExists('meals', 'categories')) {
  db.exec(`ALTER TABLE meals ADD COLUMN categories TEXT DEFAULT NULL`);
}

{
  const stamped = { ...SYNC_FIELDS, user_settings: ['value'] };
  for (const [t, fields] of Object.entries(stamped)) {
    if (!columnExists(t, 'field_times')) db.exec(`ALTER TABLE ${t} ADD COLUMN field_times TEXT`);
    db.exec(fieldTimesSql(t, [...fields, 'deleted_at']));
    // A row from before the times counts from its last write (updated_at)
    // until its first edit. A write that moves updated_at without changing
    // any of these (logging a food bumps how often it was used) isn't an
    // edit of them: their times start first, from the write before.
    db.exec(`DROP TRIGGER IF EXISTS fs_${t}_base;
      CREATE TRIGGER fs_${t}_base AFTER UPDATE OF updated_at ON ${t} FOR EACH ROW
      WHEN OLD.updated_at IS NOT NULL AND NEW.updated_at IS NOT OLD.updated_at AND NEW.field_times IS OLD.field_times
        AND (OLD.field_times IS NULL OR NOT json_valid(OLD.field_times) OR OLD.field_times = '{}')
      BEGIN UPDATE ${t} SET field_times = CASE WHEN json_valid(field_times) AND field_times != '{}' THEN field_times ELSE json_object('_base', OLD.updated_at) END WHERE rowid = NEW.rowid; END;`);
  }
  if (!columnExists('diary', 'field_times')) db.exec(`ALTER TABLE diary ADD COLUMN field_times TEXT`);
  const now = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
  const obj = c => `(CASE WHEN json_valid(${c}) AND json_type(${c}) = 'object' THEN ${c} ELSE '{}' END)`;
  // The keys whose value differs between two body_stats (or that only one has).
  // (20 and 20.0 are the same number.)
  const changed = (o, n) => `SELECT n.key FROM json_each(${obj(n)}) n WHERE NOT EXISTS (
      SELECT 1 FROM json_each(${obj(o)}) o WHERE o.key = n.key
        AND (o.type = n.type OR (o.type IN ('integer', 'real') AND n.type IN ('integer', 'real')))
        AND o.atom IS n.atom AND (o.atom IS NOT NULL OR o.type = 'null' OR o.value = n.value))
    UNION SELECT o.key FROM json_each(${obj(o)}) o WHERE NOT EXISTS (SELECT 1 FROM json_each(${obj(n)}) n WHERE n.key = o.key)`;
  const stamp = (o, n, at) => `(SELECT json_group_object(k, v) FROM (
      SELECT key AS k, value AS v FROM json_each(CASE WHEN json_valid(field_times) THEN field_times ELSE '{}' END) WHERE key NOT IN (SELECT 'body_stats.' || key FROM (${changed(o, n)}))
      UNION ALL SELECT 'body_stats.' || key, ${at} FROM (${changed(o, n)})))`;
  db.exec(`
    DROP TRIGGER IF EXISTS fs_diary_stats;
    CREATE TRIGGER fs_diary_stats AFTER UPDATE OF body_stats ON diary FOR EACH ROW
      WHEN OLD.body_stats IS NOT NEW.body_stats AND NEW.field_times IS OLD.field_times
      BEGIN UPDATE diary SET field_times = ${stamp('OLD.body_stats', 'NEW.body_stats', now)} WHERE rowid = NEW.rowid; END;
    DROP TRIGGER IF EXISTS fs_diary_stats_ins;
    CREATE TRIGGER fs_diary_stats_ins AFTER INSERT ON diary FOR EACH ROW WHEN NEW.field_times IS NULL
      BEGIN UPDATE diary SET field_times = ${stamp(`'{}'`, 'NEW.body_stats', `COALESCE(NEW.updated_at, ${now})`)} WHERE rowid = NEW.rowid; END;
  `);
}

// Goal history starts now. An account that has none yet gets a snapshot of
// its current settings dated today, so a report can tell "target known from
// this day" from "before history": dates before it stay unknown on purpose,
// because the settings of that time were never recorded. A full-backup
// restore does the same for a backup from before goal history
// (routes/full-backup.js), through the same helper.
try {
  for (const { id } of db.prepare('SELECT id FROM users').all()) {
    ensureGoalHistoryBaseline(db, id);
  }
} catch (e) {
  console.warn('[db] goal history baseline skipped:', e.message);
}

// ── When a day's note was last edited ─────────────────────────────────────
// The sync push lets the newer note win (routes/sync.js). It sets this
// itself; every other writer (the diary routes, imports, MCP, the API) is
// stamped here when it changes the note, so none can be missed. Existing
// notes get their day's last change, the latest they can be from.
if (!columnExists('diary', 'notes_updated_at')) {
  db.exec(`ALTER TABLE diary ADD COLUMN notes_updated_at TEXT DEFAULT NULL`);
  db.exec(`UPDATE diary SET notes_updated_at = updated_at WHERE notes IS NOT NULL`);
}
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_diary_notes_at_ins AFTER INSERT ON diary
  FOR EACH ROW WHEN NEW.notes IS NOT NULL AND NEW.notes_updated_at IS NULL
  BEGIN UPDATE diary SET notes_updated_at = datetime('now') WHERE id = NEW.id; END;
  CREATE TRIGGER IF NOT EXISTS trg_diary_notes_at_upd AFTER UPDATE OF notes ON diary
  FOR EACH ROW WHEN NEW.notes IS NOT OLD.notes AND NEW.notes_updated_at IS OLD.notes_updated_at
  BEGIN UPDATE diary SET notes_updated_at = datetime('now') WHERE id = NEW.id; END;
`);

// When the day's completion mark, and each meal's, was last set or
// cleared (routes/diary.js): a phone's mark made offline goes up later,
// and an older one must not undo a newer one. Meals: JSON { slot: time }.
if (!columnExists('diary', 'completion_marked_at')) {
  db.exec(`ALTER TABLE diary ADD COLUMN completion_marked_at TEXT DEFAULT NULL`);
}
if (!columnExists('diary', 'meal_marks_at')) {
  db.exec(`ALTER TABLE diary ADD COLUMN meal_marks_at TEXT DEFAULT NULL`);
}

// ── Deletions for devices ───────────────────────────────────────────────────
// wellness_data and workouts have no deleted_at: rows go outright (Clear
// all data, a wearable re-sync of a day, the Fitbit duplicate clean-up).
// Each delete is noted here so /api/sync/pull can tell phones to drop
// their copies; a row that exists again is left out there. One row per
// deleted key, so a wearable that rewrites the same day every sync keeps
// one note, not one per sync. user_id 0 (the pollers' single-user owner)
// is kept as NULL, the single-user owner everywhere else.
db.exec(`
  CREATE TABLE IF NOT EXISTS sync_deletions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
    table_name TEXT NOT NULL,
    row_id     INTEGER,
    row_key    TEXT NOT NULL,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_deletions_key ON sync_deletions(table_name, row_key);
  CREATE INDEX IF NOT EXISTS idx_sync_deletions_user ON sync_deletions(user_id, deleted_at);
`);
// Only while the account is there: rows of an account being deleted have
// no device left to tell, and the note would fail the user_id reference.
const _syncDelOwner = `CASE WHEN OLD.user_id = 0 THEN NULL ELSE OLD.user_id END`;
const _syncDelWhen = `WHEN OLD.user_id IS NULL OR OLD.user_id = 0 OR EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id)`;
db.exec(`
  CREATE TRIGGER IF NOT EXISTS trg_workouts_sync_del AFTER DELETE ON workouts
  FOR EACH ROW ${_syncDelWhen}
  BEGIN
    INSERT OR REPLACE INTO sync_deletions (user_id, table_name, row_id, row_key, deleted_at)
    VALUES (${_syncDelOwner}, 'workouts', OLD.id, CAST(OLD.id AS TEXT), datetime('now'));
  END;
  CREATE TRIGGER IF NOT EXISTS trg_wellness_data_sync_del AFTER DELETE ON wellness_data
  FOR EACH ROW ${_syncDelWhen}
  BEGIN
    INSERT OR REPLACE INTO sync_deletions (user_id, table_name, row_id, row_key, deleted_at)
    VALUES (${_syncDelOwner}, 'wellness_data', OLD.id,
      json_object('user_id', ${_syncDelOwner}, 'date', OLD.date, 'source', OLD.source, 'metric_type', OLD.metric_type),
      datetime('now'));
  END;
`);
// A year is far longer than any phone stays offline between syncs.
try {
  db.exec(`DELETE FROM sync_deletions WHERE deleted_at < datetime('now', '-365 days')`);
} catch (e) {
  console.warn('[db] sync_deletions prune skipped:', e?.message || e);
}

// ── Favorites + usage tracking (foods + meals) ─────────────────────────────
// `favorite` pins items to the top of the picker; `usage_count` and
// `last_used_at` drive the Most Used / Recently Used sort modes.
// Backfill from existing diary items so users land with sensible values
// instead of all-zeros (one-shot — only fires when the columns are added).
function _backfillUsage(table) {
  const rows = db.prepare(`SELECT id, items FROM diary`).all();
  const counts = new Map(); // id → { count, last_date }
  for (const r of rows) {
    let items = [];
    try { items = JSON.parse(r.items || '[]'); } catch {}
    if (!Array.isArray(items)) continue;
    for (const it of items) {
      // Diary items reference foods via `foodId` and meals via `mealId`.
      const id = table === 'foods' ? (it.foodId ?? it.food_id) : (it.mealId ?? it.meal_id);
      if (id == null) continue;
      const cur = counts.get(id) || { count: 0, last: '' };
      cur.count++;
      if (r.date > cur.last) cur.last = r.date;
      counts.set(id, cur);
    }
  }
  const upd = db.prepare(`UPDATE ${table} SET usage_count = ?, last_used_at = ? WHERE id = ?`);
  const tx = db.transaction(() => {
    for (const [id, { count, last }] of counts) upd.run(count, last || null, id);
  });
  tx();
  return counts.size;
}
let _favColumnsAdded = false;
if (!columnExists('foods', 'favorite')) {
  db.exec(`ALTER TABLE foods ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0`);
  _favColumnsAdded = true;
}
if (!columnExists('foods', 'usage_count')) {
  db.exec(`ALTER TABLE foods ADD COLUMN usage_count INTEGER NOT NULL DEFAULT 0`);
  _favColumnsAdded = true;
}
if (!columnExists('foods', 'last_used_at')) {
  db.exec(`ALTER TABLE foods ADD COLUMN last_used_at TEXT DEFAULT NULL`);
  _favColumnsAdded = true;
}
if (!columnExists('meals', 'favorite')) {
  db.exec(`ALTER TABLE meals ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0`);
  _favColumnsAdded = true;
}
if (!columnExists('meals', 'usage_count')) {
  db.exec(`ALTER TABLE meals ADD COLUMN usage_count INTEGER NOT NULL DEFAULT 0`);
  _favColumnsAdded = true;
}
if (!columnExists('meals', 'last_used_at')) {
  db.exec(`ALTER TABLE meals ADD COLUMN last_used_at TEXT DEFAULT NULL`);
  _favColumnsAdded = true;
}
if (_favColumnsAdded) {
  try {
    const n1 = _backfillUsage('foods');
    const n2 = _backfillUsage('meals');
    console.log(`[db] backfilled usage counters on ${n1} foods + ${n2} meals from existing diary items`);
  } catch (e) {
    console.warn('[db] usage backfill skipped:', e.message);
  }
}

// Issues #69 + #70: OFF unit metadata for accurate cross-system conversion
// and discrete-portion logging (slice/cookie/bottle). All three columns are
// nullable: old foods without these fields fall through to existing scaler
// behavior unchanged.
//   nutrition_basis : 'g' | 'ml' | null — what the per-100 values measure
//   alt_units       : JSON [{abbr,grams}] — per-food grams-per-unit overrides
//                     populated from OFF serving_size + user-edited
//   density_g_ml    : REAL or null — only used when picked unit's system
//                     differs from nutrition_basis
if (!columnExists('foods', 'nutrition_basis')) {
  db.exec(`ALTER TABLE foods ADD COLUMN nutrition_basis TEXT DEFAULT NULL`);
}
if (!columnExists('foods', 'alt_units')) {
  db.exec(`ALTER TABLE foods ADD COLUMN alt_units TEXT DEFAULT NULL`);
}
if (!columnExists('foods', 'density_g_ml')) {
  db.exec(`ALTER TABLE foods ADD COLUMN density_g_ml REAL DEFAULT NULL`);
}
// activity_log: MET-based auto-kcal + reusable templates (#77).
// met stores the compendium MET value when the entry was picked from the
// 2024 Adult Compendium; NULL for freeform / AI-estimated entries. Enables
// deterministic kcal recomputation on weight change. is_template pins the
// entry as a saved template surfaced at the top of the AddActivitySheet
// typeahead (like "Evening bike commute" the reporter cited).
if (!columnExists('activity_log', 'met')) {
  db.exec(`ALTER TABLE activity_log ADD COLUMN met REAL DEFAULT NULL`);
}
if (!columnExists('activity_log', 'is_template')) {
  db.exec(`ALTER TABLE activity_log ADD COLUMN is_template INTEGER DEFAULT 0`);
}

// Indexes for sync queries
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_foods_updated ON foods(updated_at);
  CREATE INDEX IF NOT EXISTS idx_meals_updated ON meals(updated_at);
  CREATE INDEX IF NOT EXISTS idx_diary_updated ON diary(updated_at);
  CREATE INDEX IF NOT EXISTS idx_foods_deleted ON foods(deleted_at);
  CREATE INDEX IF NOT EXISTS idx_meals_deleted ON meals(deleted_at);
  CREATE INDEX IF NOT EXISTS idx_diary_deleted ON diary(deleted_at);
`);

// ── OIDC providers: split auto_register into auto_link_verified_email +
//    auto_register_new_users (rc.12). Existing rows keep their old behavior
//    by copying auto_register into both new columns.
{
  if (!columnExists('oidc_providers', 'auto_link_verified_email')) {
    db.exec(`ALTER TABLE oidc_providers ADD COLUMN auto_link_verified_email INTEGER NOT NULL DEFAULT 1`);
    db.exec(`UPDATE oidc_providers SET auto_link_verified_email = auto_register`);
  }
  if (!columnExists('oidc_providers', 'auto_register_new_users')) {
    db.exec(`ALTER TABLE oidc_providers ADD COLUMN auto_register_new_users INTEGER NOT NULL DEFAULT 0`);
    db.exec(`UPDATE oidc_providers SET auto_register_new_users = auto_register`);
  }
}

// ── Seed default app_config rows ───────────────────────────────────────────
// Idempotent — only inserts if missing. Surfaces sane defaults so admins can
// flip values via the UI without first knowing the row needs to exist.
{
  const seeds = [
    ['enable_email_password_login', '1'],   // OIDC + password coexist by default
  ];
  const ins = db.prepare(`INSERT OR IGNORE INTO app_config (key, value) VALUES (?, ?)`);
  for (const [k, v] of seeds) ins.run(k, v);
}

// ── Defunct setting key cleanup ──────────────────────────────────────────────
// Drop orphan rows for keys that no longer have any code reading them.
// Safe to delete on every startup — idempotent.
const DEFUNCT_KEYS = [
  'notifGotifyEnabled', // replaced by notifPushService dropdown in v0.32.0
];
for (const key of DEFUNCT_KEYS) {
  try {
    const r = db.prepare('DELETE FROM user_settings WHERE key = ?').run(key);
    if (r.changes > 0) console.log(`[db] cleaned ${r.changes} defunct ${key} row(s)`);
  } catch {}
}

// ── Sodium ↔ salt backfill (one-time, idempotent) ──────────────────────────
// Foods and meals saved before the auto-derivation landed only have one of
// (sodium, salt) populated if the data source provided just one (e.g. OFF
// returns salt, USDA returns sodium). Run a one-time pass at startup that
// fills the missing field via the regulatory factor (sodium_mg = salt_g ×
// 400; salt_g = sodium_mg / 400) and stores the _derived flag so the food
// editor can render the calculator icon. Skips rows where both are present
// or both are missing. Safe to re-run — only touches rows that need it.
function _backfillSodiumSalt(table) {
  let changed = 0;
  try {
    const rows = db.prepare(`SELECT id, nutrition FROM ${table} WHERE nutrition IS NOT NULL AND nutrition != '{}' AND deleted_at IS NULL`).all();
    const update = db.prepare(`UPDATE ${table} SET nutrition = ? WHERE id = ?`);
    db.transaction(() => {
      for (const row of rows) {
        let nutrition;
        try { nutrition = JSON.parse(row.nutrition || '{}'); } catch { continue; }
        if (!nutrition || typeof nutrition !== 'object') continue;
        // Skip if already derived (idempotent)
        if (nutrition._derived && (nutrition._derived.sodium || nutrition._derived.salt)) continue;
        const hasSodium = nutrition.sodium != null && Number(nutrition.sodium) > 0;
        const hasSalt   = nutrition.salt   != null && Number(nutrition.salt)   > 0;
        if (hasSodium === hasSalt) continue; // both or neither — leave alone
        if (hasSodium && !hasSalt) {
          nutrition.salt = Math.round((Number(nutrition.sodium) / 400) * 1000) / 1000;
          nutrition._derived = { ...(nutrition._derived || {}), salt: true };
        } else if (hasSalt && !hasSodium) {
          nutrition.sodium = Math.round(Number(nutrition.salt) * 400 * 10) / 10;
          nutrition._derived = { ...(nutrition._derived || {}), sodium: true };
        }
        update.run(JSON.stringify(nutrition), row.id);
        changed++;
      }
    })();
  } catch (e) {
    console.warn(`[db] sodium/salt backfill on ${table} failed:`, e.message || e);
  }
  return changed;
}
try {
  const f = _backfillSodiumSalt('foods');
  const m = _backfillSodiumSalt('meals');
  if (f + m > 0) console.log(`[db] backfilled sodium/salt on ${f} foods + ${m} meals`);
} catch {}

// ── Diary items shrink migration (issue #125) ─────────────────────────────
// Before this fix, addDiaryItem in src/stores/diary.js spread the entire
// source food/recipe row into each diary item, so days accumulated
// hundreds of KB per item (recipes carried their full ingredient array,
// alt_units metadata, category, barcode, etc.). PUT /api/diary tripped
// the 5 MB body-parser limit for users logging recipes repeatedly. New
// writes go through _toReferenceShape and stay minimal; this one-shot
// pass shrinks existing rows so they don't fail on their next write.
//
// CRITICAL: rewrite in place without bumping updated_at. If updated_at
// bumps, every Android client's differential /sync/pull sees every
// diary row as changed and would clobber legitimate unpushed local
// edits (same reasoning as _backfillSodiumSalt above, and the exact
// class of bug the dbUpsertDiaryFromServer guard in db-native.js
// exists to defend against).
const _DIARY_KEEP = new Set([
  'uuid',
  'meal', 'addedAt', 'updatedAt', 'type',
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
try {
  const done = db.prepare(`SELECT value FROM app_config WHERE key = 'diary_items_shrunk_v1'`).get();
  if (!done) {
    const rows = db.prepare(`SELECT id, items FROM diary WHERE items IS NOT NULL AND items != '[]' AND deleted_at IS NULL`).all();
    const update = db.prepare(`UPDATE diary SET items = ? WHERE id = ?`);
    let changed = 0, savedBytes = 0;
    db.transaction(() => {
      for (const row of rows) {
        let parsed;
        try { parsed = JSON.parse(row.items); } catch { continue; }
        if (!Array.isArray(parsed) || !parsed.length) continue;
        const shrunk = parsed.map(_shrinkDiaryItem);
        const before = row.items.length;
        const after = JSON.stringify(shrunk);
        if (after.length < before) {
          update.run(after, row.id);
          savedBytes += (before - after.length);
          changed++;
        }
      }
      db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('diary_items_shrunk_v1', ?)`)
        .run(new Date().toISOString());
    })();
    if (changed > 0) console.log(`[db] shrunk diary items on ${changed} rows, saved ${(savedBytes/1024).toFixed(1)} KB`);
  }
} catch (e) {
  console.warn('[db] diary items shrink migration failed:', e.message || e);
}

// Issue #37: single-user mode (user_id IS NULL) accumulated duplicate diary
// rows because SQLite UNIQUE(date, user_id) treats NULL as distinct, so an
// UPSERT never fired. The PUT handler (#37), a diary import (#356) and a
// Withings sync each added a row for a date that had one.
//
// Recovery, per date. Every reader and writer of a single-user day uses the
// lowest-id row, so that row is the day as the app showed and saved it; the
// others are copies that stopped changing when they were made. Of the live
// rows (all rows when every one is deleted), the lowest-id one is kept:
//   - items and water: the union, the kept row's first, without an entry
//     that has a tombstone (deleted from the day) and without a copy of one
//     already there (the same uuid, or the same time and content: a copy
//     can carry a different uuid after the uuid backfill);
//   - measurements: the kept row's, plus a measurement only another row has
//     and the kept row never set or cleared (its field time), with its unit;
//   - the note: the kept row's, else (never cleared there) the first other
//     row's; completion: the kept row's set of marks, else the first other
//     row's that has any, never mixed.
// The others are deleted. It used to take the items only and keep the newest
// row's water, note and measurements, so a Withings row with only a weight
// lost the day's water. Runs after the diary's columns exist and before the
// uuid backfill (which gives each copy of an entry a uuid of its own).
// Idempotent.
try {
  const dupDates = db.prepare(
    `SELECT date FROM diary WHERE user_id IS NULL GROUP BY date HAVING COUNT(*) > 1`
  ).all();
  if (dupDates.length) {
    let totalDeleted = 0;
    const _list = v => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
    const _obj = v => { try { const o = JSON.parse(v || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } };
    const _content = it => {
      if (!it || typeof it !== 'object') return `f:${JSON.stringify(it)}`;
      const { uuid: _u, ...rest } = it;
      return `c:${JSON.stringify(rest)}`;
    };
    // A copy is matched against the rows before its own, never within its
    // row: two identical glasses of water in one row are two glasses.
    const _union = (lists, gone) => {
      const out = [], seenUuid = new Set(), seenContent = new Set();
      for (const list of lists) {
        const kept = [];
        for (const it of list) {
          if (it?.uuid && gone.has(it.uuid)) continue;
          if ((it?.uuid && seenUuid.has(it.uuid)) || seenContent.has(_content(it))) continue;
          kept.push(it);
        }
        for (const it of kept) { if (it?.uuid) seenUuid.add(it.uuid); seenContent.add(_content(it)); }
        out.push(...kept);
      }
      return out;
    };
    const LENGTHS = ['neck', 'waist', 'hips', 'chest', 'thighs', 'biceps', 'calves'];
    const _unitOf = k => (k === 'weight' ? 'weight_unit' : LENGTHS.includes(k) ? 'lengths_unit' : null);
    const tx = db.transaction(() => {
      for (const { date } of dupDates) {
        const all = db.prepare(`SELECT * FROM diary WHERE user_id IS NULL AND date = ? ORDER BY id ASC`).all(date);
        const live = all.filter(r => !r.deleted_at);
        const rows = live.length ? live : all;
        const keep = rows[0];
        const others = rows.slice(1);
        const gone = kind => new Set(db.prepare(
          `SELECT uuid FROM diary_tombstones WHERE user_id IS NULL AND date = ? AND kind = ?`
        ).all(date, kind).map(t => t.uuid));
        const items = _union(rows.map(r => _list(r.items)), gone('item'));
        const water = _union(rows.map(r => _list(r.water)), gone('water'));
        const keptTimes = _obj(keep.field_times);
        const stats = _obj(keep.body_stats);
        for (const r of others) {
          const theirs = _obj(r.body_stats);
          for (const [k, v] of Object.entries(theirs)) {
            if (k === 'weight_unit' || k === 'lengths_unit') continue;
            if (k in stats || keptTimes[`body_stats.${k}`]) continue;
            stats[k] = v;
            const unit = _unitOf(k);
            if (unit && !(unit in stats) && theirs[unit] != null) stats[unit] = theirs[unit];
          }
        }
        const noted = r => r.notes != null && r.notes !== '';
        const noteRow = noted(keep) || keep.notes_updated_at ? keep : (others.find(noted) || keep);
        const marked = r => r.completed_at != null || r.completed_meals != null || r.completion_marked_at != null || r.meal_marks_at != null;
        const markRow = marked(keep) ? keep : (others.find(marked) || keep);
        db.prepare(`UPDATE diary SET items = ?, water = ?, body_stats = ?, notes = ?, notes_updated_at = ?,
            completed_at = ?, completion_marked_at = ?, completed_meals = ?, meal_marks_at = ?,
            updated_at = datetime('now') WHERE id = ?`)
          .run(JSON.stringify(items), JSON.stringify(water), JSON.stringify(stats),
            noteRow.notes ?? null, noteRow.notes_updated_at ?? null,
            markRow.completed_at ?? null, markRow.completion_marked_at ?? null, markRow.completed_meals ?? null, markRow.meal_marks_at ?? null,
            keep.id);
        const r = db.prepare(`DELETE FROM diary WHERE user_id IS NULL AND date = ? AND id != ?`).run(date, keep.id);
        totalDeleted += r.changes;
      }
    });
    tx();
    console.log(`[db] #37: merged single-user diary days across ${dupDates.length} dates, removed ${totalDeleted} duplicate rows`);
  }
} catch (e) {
  console.warn(`[db] #37 diary consolidation failed:`, e.message || e);
}

// ── Diary uuid backfill (Option C — per-item identity) ────────────────────
// Every diary item and every water entry gets a stable uuid. New writes
// carry a client-generated uuid; this one-shot pass fills in uuids on
// items/water logged before uuids existed, so merge semantics have
// something to match against.
//
// CRITICAL (same as the shrink migration above): rewrite in place WITHOUT
// bumping updated_at, so differential /sync/pull doesn't see every row as
// changed and clobber unpushed local edits on Android.
try {
  const done = db.prepare(`SELECT value FROM app_config WHERE key = 'diary_uuid_backfill_v1'`).get();
  if (!done) {
    const rows = db.prepare(`SELECT id, items, water FROM diary WHERE deleted_at IS NULL`).all();
    const update = db.prepare(`UPDATE diary SET items = ?, water = ? WHERE id = ?`);
    let changedRows = 0, addedItemIds = 0, addedWaterIds = 0;
    db.transaction(() => {
      for (const row of rows) {
        let items, water;
        try { items = JSON.parse(row.items || '[]'); } catch { items = []; }
        try { water = JSON.parse(row.water || '[]'); } catch { water = []; }
        let changed = false;
        if (Array.isArray(items)) {
          for (const it of items) {
            if (it && typeof it === 'object' && !it.uuid) { it.uuid = randomUUID(); addedItemIds++; changed = true; }
          }
        }
        if (Array.isArray(water)) {
          for (const w of water) {
            if (w && typeof w === 'object' && !w.uuid) { w.uuid = randomUUID(); addedWaterIds++; changed = true; }
          }
        }
        if (changed) {
          update.run(JSON.stringify(items), JSON.stringify(water), row.id);
          changedRows++;
        }
      }
      db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('diary_uuid_backfill_v1', ?)`)
        .run(new Date().toISOString());
    })();
    if (changedRows > 0) {
      console.log(`[db] diary uuid backfill: ${changedRows} rows updated (${addedItemIds} items + ${addedWaterIds} water entries)`);
    }
  }
} catch (e) {
  console.warn('[db] diary uuid backfill failed:', e.message || e);
}

// ── Diary uuid backfill, second pass (#239) ────────────────────────────────
// v1 ran once, but MCP and REST writes, the diet import and restores of old
// exports went on storing items without a uuid after it. The app's save
// merges per uuid, so each of those was kept twice, and deleting one in the
// app could not tombstone it. Those writers now assign uuids; this pass
// gives one to everything they left behind.
//
// Same rules as v1: in place, WITHOUT bumping updated_at, so /sync/pull does
// not treat every row as changed and clobber unpushed Android edits. A copy
// a device still holds without a uuid is matched to its twin by the merge
// (lib/diary-merge.js), so leaving those copies alone is safe.
try {
  const done = db.prepare(`SELECT value FROM app_config WHERE key = 'diary_uuid_backfill_v2'`).get();
  if (!done) {
    const rows = db.prepare(`SELECT id, items, water FROM diary WHERE deleted_at IS NULL`).all();
    const update = db.prepare(`UPDATE diary SET items = ?, water = ? WHERE id = ?`);
    let changedRows = 0, addedItemIds = 0, addedWaterIds = 0;
    db.transaction(() => {
      for (const row of rows) {
        let items, water;
        try { items = JSON.parse(row.items || '[]'); } catch { continue; }
        try { water = JSON.parse(row.water || '[]'); } catch { continue; }
        let changed = false;
        if (Array.isArray(items)) {
          for (const it of items) {
            if (it && typeof it === 'object' && !(typeof it.uuid === 'string' && it.uuid)) { it.uuid = randomUUID(); addedItemIds++; changed = true; }
          }
        }
        if (Array.isArray(water)) {
          for (const w of water) {
            if (w && typeof w === 'object' && !(typeof w.uuid === 'string' && w.uuid)) { w.uuid = randomUUID(); addedWaterIds++; changed = true; }
          }
        }
        if (changed) {
          update.run(JSON.stringify(items), JSON.stringify(water), row.id);
          changedRows++;
        }
      }
      db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('diary_uuid_backfill_v2', ?)`)
        .run(new Date().toISOString());
    })();
    if (changedRows > 0) {
      console.log(`[db] diary uuid backfill v2: ${changedRows} rows updated (${addedItemIds} items + ${addedWaterIds} water entries)`);
    }
  }
} catch (e) {
  console.warn('[db] diary uuid backfill v2 failed:', e.message || e);
}

// ── Foods nutriment-key canonicalization (issue #103 followup) ────────────
// The MCP create_food tool used to accept non-canonical nutriment keys
// (`protein` instead of `proteins`, `vitamin-b12` instead of `b12`) that
// the rest of the app then failed to sum. Any food row written before
// the tool was fixed now needs those keys renamed to canonical so daily
// totals include them. Idempotent: keys already at canonical are
// untouched; rows without any of the wrong keys skip the write.
//
// CRITICAL (same as the other backfills above): rewrite in place
// WITHOUT bumping updated_at, so Android /sync/pull doesn't see every
// food row as changed and clobber unpushed local edits.
try {
  const done = db.prepare(`SELECT value FROM app_config WHERE key = 'foods_nutriment_key_canon_v1'`).get();
  if (!done) {
    const ALIASES = {
      protein:        'proteins',
      carbs:          'carbohydrates',
      carb:           'carbohydrates',
      'vitamin-b1':   'b1',
      'vitamin-b2':   'b2',
      'vitamin-b3':   'b3',
      'vitamin-b6':   'b6',
      'vitamin-b9':   'b9',
      'vitamin-b12':  'b12',
    };
    const rows = db.prepare(`SELECT id, nutrition FROM foods WHERE nutrition IS NOT NULL AND deleted_at IS NULL`).all();
    const update = db.prepare(`UPDATE foods SET nutrition = ? WHERE id = ?`);
    let changed = 0;
    db.transaction(() => {
      for (const row of rows) {
        let n;
        try { n = JSON.parse(row.nutrition || '{}'); } catch { continue; }
        if (!n || typeof n !== 'object') continue;
        let rowChanged = false;
        for (const [wrong, right] of Object.entries(ALIASES)) {
          if (Object.prototype.hasOwnProperty.call(n, wrong)) {
            // Only rename when the canonical key isn't already there;
            // if both exist, prefer canonical and drop the alias to
            // avoid double-counting.
            if (!Object.prototype.hasOwnProperty.call(n, right)) {
              n[right] = n[wrong];
            }
            delete n[wrong];
            rowChanged = true;
          }
        }
        if (rowChanged) {
          update.run(JSON.stringify(n), row.id);
          changed++;
        }
      }
      db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('foods_nutriment_key_canon_v1', ?)`)
        .run(new Date().toISOString());
    })();
    if (changed > 0) console.log(`[db] foods nutriment key canonicalization: ${changed} row(s) updated`);
  }
} catch (e) {
  console.warn('[db] foods nutriment key canonicalization failed:', e?.message || e);
}

// #269: the first-run setup kept birthday and gender only as settings, so
// accounts set up that way show an empty Profile. Once, copy them onto any
// account that has none; from here on the settings routes do it as they
// arrive (lib/profile-fields.js). Never overwrites what Profile set.
try {
  const done = db.prepare(`SELECT value FROM app_config WHERE key = 'profile_from_setup_v1'`).get();
  if (!done) {
    let changed = 0;
    db.transaction(() => {
      changed = fillProfileFromSetup(db);
      db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('profile_from_setup_v1', ?)`)
        .run(new Date().toISOString());
    })();
    if (changed > 0) console.log(`[db] birthday and gender from setup: ${changed} account(s) filled in`);
  }
} catch (e) {
  console.warn('[db] birthday and gender from setup failed:', e?.message || e);
}

// ── Coaching (1.5) ─────────────────────────────────────────────────────────
// A coach and a client. The coach asks, the client accepts or declines, and
// either side (or an admin) can end it. A client can hold several requests
// (one per coach), so asking never reveals who already has a coach, but only
// one active coach: a second request can be accepted only after leaving the
// first. Both people cascade: deleting either account removes the pairing.
// Only adds: no existing table is rebuilt and no column changed.
db.exec(`
  CREATE TABLE IF NOT EXISTS coach_clients (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    coach_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'declined', 'ended')),
    note         TEXT,
    requested_at TEXT NOT NULL DEFAULT (datetime('now')),
    responded_at TEXT,
    ended_at     TEXT,
    ended_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_coach_clients_coach ON coach_clients(coach_id, status);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_coach_clients_one_active
    ON coach_clients(client_id) WHERE status = 'active';
  CREATE UNIQUE INDEX IF NOT EXISTS idx_coach_clients_one_request
    ON coach_clients(coach_id, client_id) WHERE status = 'pending';
`);
// One conversation per pairing: text and at most one photo per message.
// `uuid` comes from the sending device, so a message sent again after a
// dropped connection is stored once. Deleting a message keeps the row
// ("Message deleted") and drops its text and photo. Messages go with the
// pairing, and the pairing with either account.
db.exec(`
  CREATE TABLE IF NOT EXISTS coach_messages (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid              TEXT NOT NULL UNIQUE,
    pairing_id        INTEGER NOT NULL REFERENCES coach_clients(id) ON DELETE CASCADE,
    sender_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body              TEXT,
    image_url         TEXT,
    recommendation_id INTEGER,
    read_at           TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_coach_messages_pairing ON coach_messages(pairing_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_coach_messages_updated ON coach_messages(updated_at);
`);
// What a coach recommends: targets now; day plans, meals and recipes later.
// The payload holds copies of everything it recommends. Only Accepted
// changes anything (on the client's device, which then syncs). A newer
// target recommendation replaces a pending one; ending the pairing
// withdraws what is pending. Expired (a day plan's date passed) is
// computed, never stored.
db.exec(`
  CREATE TABLE IF NOT EXISTS coach_recommendations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    pairing_id    INTEGER NOT NULL REFERENCES coach_clients(id) ON DELETE CASCADE,
    coach_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('targets', 'day_plan', 'meal', 'recipe')),
    date          TEXT,
    payload       TEXT NOT NULL,
    note          TEXT,
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn', 'replaced')),
    response_note TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    responded_at  TEXT,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
    deleted_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_coach_recs_pairing ON coach_recommendations(pairing_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_coach_recs_updated ON coach_recommendations(updated_at);
`);
// Before 1.5 shipped, dev builds allowed one pending or active row per client;
// several pending requests are allowed now (the two indexes above).
db.exec(`DROP INDEX IF EXISTS idx_coach_clients_open`);
// An admin's invite can name a coach: the request is made when the new
// account is created and waits for the person to answer it.
if (!columnExists('invite_tokens', 'coach_id')) {
  db.exec(`ALTER TABLE invite_tokens ADD COLUMN coach_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
}

// ── Withings body water: kilograms to percent (#350) ──────────────────────
// Withings sends hydration in kg and it was stored as is under
// body_water_pct, so Wellness and Statistics showed, say, 44.1 kg as 44.1 %.
// New syncs store the percentage (routes/withings.js); this one-shot pass
// turns the stored readings into it, from the same day's Withings weight, or
// the nearest one within a week. synced_at is bumped so phones pull the
// corrected value; a reading with no weight that close is left for the next
// Withings sync to replace. (A restored backup from before this carries no
// flag, so its readings are converted at the next start.)
try {
  const done = db.prepare(`SELECT value FROM app_config WHERE key = 'withings_hydration_pct_v1'`).get();
  if (!done) {
    const rows = db.prepare(`
      SELECT w.id, w.value, (
        SELECT wt.value FROM wellness_data wt
        WHERE wt.user_id IS w.user_id AND wt.source = 'withings' AND wt.metric_type = 'weight_kg'
          AND wt.value > 0 AND ABS(julianday(wt.date) - julianday(w.date)) <= 7
        ORDER BY ABS(julianday(wt.date) - julianday(w.date)) LIMIT 1
      ) AS weight FROM wellness_data w
      WHERE w.source = 'withings' AND w.metric_type = 'body_water_pct'`).all();
    const update = db.prepare(`UPDATE wellness_data SET value = ?, synced_at = datetime('now') WHERE id = ?`);
    let changed = 0;
    db.transaction(() => {
      for (const r of rows) {
        const pct = hydrationPct(r.value, r.weight);
        if (pct != null) { update.run(pct, r.id); changed++; }
      }
      db.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('withings_hydration_pct_v1', ?)`)
        .run(new Date().toISOString());
    })();
    if (changed > 0) console.log(`[db] Withings body water: ${changed} readings turned from kg into percent`);
  }
} catch (e) {
  console.warn('[db] Withings body water migration failed:', e.message || e);
}

// Settings cleared before a clear took their values too were still used
// (reminders kept going out with the old push token).
clearDeletedValues(db);

export default db;
