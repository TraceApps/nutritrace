import { Router } from 'express';
import { linkBase } from '../lib/public-url.js';
import db from '../db.js';
import { wrap } from '../logger.js';
import { requireAuth, requireAdmin, userMgmtActive } from '../middleware/auth.js';
import { testSmtp, isSmtpEnvLocked } from '../email.js';
import { getAiConfig, isAiEnvLocked } from '../ai.js';
import { sentModel } from './ai.js';
import { getInstanceDefaults, setInstanceDefaults } from '../lib/instance-defaults.js';
import { airGapEnv } from '../lib/off-local.js';
import { isExtraDbsConfigured, getActiveSources } from '../lib/extra-food-dbs.js';

const router = Router();

const ALLOWED_KEYS = new Set([
  'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass', 'smtp_from',
  'ai_enabled', 'ai_provider', 'ai_api_key', 'ai_model',
  'session_hours',
  'fitbit_client_id', 'fitbit_client_secret', 'fitbit_redirect_uri',
  'withings_client_id', 'withings_client_secret', 'withings_redirect_uri',
  'sharing_enabled',
  // Per-category bulk-share state (persists what the admin last applied so
  // the form pre-fills correctly). Visibility values: private | group | specific.
  // The user-list keys are JSON-encoded arrays of user ids (used when
  // visibility=specific).
  'bulk_vis_foods', 'bulk_vis_meals', 'bulk_vis_recipes',
  'bulk_users_foods', 'bulk_users_meals', 'bulk_users_recipes',
  'password_policy',
  // Require Two-Step Sign-In for Everyone (#222): 'true' or off.
  'two_step_required',
]);

// ── GET /api/app-config/env-locks — which sections are locked by env vars ──
// Any authenticated user can read this (needed to disable UI fields)
router.get('/env-locks', requireAuth, wrap(async (req, res) => {
  // Lazy import — oidc-env is only meaningful when OIDC is configured.
  const { getEnvLockedProviderIds, isPasswordLoginEnvLocked } = await import('../lib/oidc-env.js');
  // Surface non-secret server settings when AI is env-locked so the UI
  // displays the proxy's configuration instead of stale per-user values.
  const aiLocked = isAiEnvLocked();
  const aiConfig = aiLocked ? getAiConfig() : {};
  const ai_provider = aiLocked ? (aiConfig.ai_provider || 'claude') : '';
  const ai_model = aiLocked ? sentModel(aiConfig) : '';
  const ai_enabled = aiConfig.ai_enabled === 'true';
  // off_local: signals to the Android client that the server has a local
  // OFF mirror configured (OFF_LOCAL_DB set). The native client uses this
  // to decide whether to route OFF lookups through the server proxy
  // (respects the mirror) vs CapacitorHttp direct (legacy default). Without
  // this signal Android would bypass the mirror entirely. The Settings UI
  // also reads it to show a "Local mirror active" status row in the OFF
  // section. off_local_only surfaces the air-gap policy so the UI can
  // call it out separately. See server/lib/off-local.js. Issue #22.
  const off_local = !!process.env.OFF_LOCAL_DB;
  // Air-gap holds on the setting alone, mirror or not (lib/off-local.js).
  const off_local_only = airGapEnv();
  // lifttrace_connected: true when this user has at least one active
  // (non-expired) API token with the write:workouts scope. That scope is
  // what LiftTrace pushes workouts through, so its presence is the
  // canonical signal for "the LiftTrace integration is set up for me".
  // Used by SettingsWellness to gate the visibility of the
  // "Prefer Wearable Data Over LiftTrace" toggle so it only renders
  // when the conflict it resolves can actually occur (a wearable IS
  // enabled AND LiftTrace IS connected). scopes is stored as a JSON
  // array string; LIKE catches it without needing a JSON parse per row.
  const ltRow = db.prepare(
    `SELECT 1 FROM api_tokens
     WHERE user_id = ?
       AND (expires_at IS NULL OR expires_at > datetime('now'))
       AND scopes LIKE '%write:workouts%'
     LIMIT 1`
  ).get(req.user?.id ?? 0);
  const lifttrace_connected = !!ltRow;
  // backup: any of BACKUP_SCHEDULE / BACKUP_TIME / BACKUP_RETENTION set →
  // the Auto Backup section in Settings → Backup should disable its
  // inputs and show a "locked by environment" note. Settings UI uses
  // this to keep admins from editing what their compose file controls.
  const { isBackupEnvLocked } = await import('./full-backup.js').catch(() => ({}));
  const backup_locked = typeof isBackupEnvLocked === 'function' ? isBackupEnvLocked() : false;
  const extra_food_dbs = isExtraDbsConfigured();
  const extra_food_sources = extra_food_dbs ? getActiveSources() : [];
  res.json({
    smtp: isSmtpEnvLocked(),
    ai: aiLocked,
    ai_enabled,
    ai_provider,
    ai_model,
    off_local,
    off_local_only,
    extra_food_dbs,
    extra_food_sources,
    oidc_provider_ids: getEnvLockedProviderIds(),
    // True when OIDC_ENABLE_EMAIL_PASSWORD_LOGIN is set at boot. Admin UI
    // uses this to disable the "Enable password login" toggle with a note
    // that the value is controlled by the environment, matching how other
    // env-locked settings (SMTP, AI, backup) render.
    oidc_password_login_locked: isPasswordLoginEnvLocked(),
    lifttrace_connected,
    backup_locked,
  });
}));

// ── /api/app-config/defaults: language, formats and energy for everyone ──
// who hasn't chosen their own (nutritrace#326). Anyone may read them, signed
// in or not and before setup (index.js lets this through): the sign-in page
// and the setup wizard start from them, and they say nothing private.
router.get('/defaults', wrap((req, res) => {
  res.json(getInstanceDefaults());
}));

// body: { values: { key: value | null } }; null takes a default away.
router.put('/defaults', requireAuth, requireAdmin, wrap((req, res) => {
  try {
    res.json(setInstanceDefaults(req.body?.values));
  } catch (e) {
    if (!e.status) throw e;
    res.status(e.status).json({ error: e.message });
  }
}));

// ── GET /api/app-config/sharing — sharing status + per-category counts (any auth user) ───
router.get('/sharing', requireAuth, wrap((req, res) => {
  const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get('sharing_enabled');
  const enabled = row?.value === 'true';
  if (!enabled) return res.json({ sharing_enabled: false, foods: 0, meals: 0, recipes: 0 });

  const u = userMgmtActive() ? req.user.id : null;
  if (u == null) return res.json({ sharing_enabled: true, foods: 0, meals: 0, recipes: 0 });

  // Count items from OTHER users visible to this user
  const countVisible = (table, shareTable, shareCol, extraWhere = '') => {
    const groupCount = db.prepare(`SELECT COUNT(*) as c FROM ${table} t WHERE t.user_id != ? AND t.visibility = 'group' ${extraWhere}`).get(u).c;
    const specificCount = db.prepare(
      `SELECT COUNT(*) as c FROM ${table} t JOIN ${shareTable} s ON s.${shareCol} = t.id WHERE t.user_id != ? AND t.visibility = 'specific' AND s.user_id = ? ${extraWhere}`
    ).get(u, u).c;
    return groupCount + specificCount;
  };

  // Pre-fill state for the admin-only Bulk Share form. Safe to expose to any
  // authenticated user — these values aren't sensitive (just admin's last
  // visibility choice) and the form only renders for admins anyway.
  const cfgRow = key => db.prepare('SELECT value FROM app_config WHERE key = ?').get(key)?.value || null;
  const parseUserIds = v => { try { return JSON.parse(v) || []; } catch { return []; } };

  res.json({
    sharing_enabled: true,
    foods:   countVisible('foods', 'food_shares', 'food_id'),
    meals:   countVisible('meals', 'meal_shares', 'meal_id', 'AND t.is_recipe = 0'),
    recipes: countVisible('meals', 'meal_shares', 'meal_id', 'AND t.is_recipe = 1'),
    bulk: {
      foods:   { visibility: cfgRow('bulk_vis_foods')   || 'private', user_ids: parseUserIds(cfgRow('bulk_users_foods'))   },
      meals:   { visibility: cfgRow('bulk_vis_meals')   || 'private', user_ids: parseUserIds(cfgRow('bulk_users_meals'))   },
      recipes: { visibility: cfgRow('bulk_vis_recipes') || 'private', user_ids: parseUserIds(cfgRow('bulk_users_recipes')) },
    },
  });
}));

// ── GET /api/app-config — return all config (passwords redacted) ───────────
router.get('/', requireAuth, requireAdmin, wrap((req, res) => {
  const rows = db.prepare('SELECT key, value FROM app_config').all();
  const out = {};
  for (const { key, value } of rows) {
    const redacted = key === 'smtp_pass' || key === 'ai_api_key' || key === 'fitbit_client_secret' || key === 'withings_client_secret';
    out[key] = redacted ? (value ? '••••••••' : '') : (value || '');
  }
  res.json(out);
}));

// ── PUT /api/app-config — upsert one key ──────────────────────────────────
router.put('/', requireAuth, requireAdmin, wrap((req, res) => {
  const { key, value } = req.body;
  if (!ALLOWED_KEYS.has(key)) return res.status(400).json({ error: 'Unknown config key' });
  // Block writes to env-locked sections
  if (key.startsWith('smtp_') && isSmtpEnvLocked()) return res.status(403).json({ error: 'SMTP is configured via environment variables and cannot be changed here.' });
  if (key.startsWith('ai_')   && isAiEnvLocked())   return res.status(403).json({ error: 'AI is configured via environment variables and cannot be changed here.' });
  // Don't overwrite secrets with the redaction placeholder
  if ((key === 'smtp_pass' || key === 'ai_api_key' || key === 'fitbit_client_secret' || key === 'withings_client_secret') && value === '••••••••') return res.json({ ok: true });
  db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value || null);

  // When disabling sharing, reset ALL items to private and clear share grants
  if (key === 'sharing_enabled' && value !== 'true') {
    db.transaction(() => {
      db.prepare(`UPDATE foods SET visibility = 'private' WHERE visibility != 'private'`).run();
      db.prepare(`UPDATE meals SET visibility = 'private' WHERE visibility != 'private'`).run();
      db.prepare(`DELETE FROM food_shares`).run();
      db.prepare(`DELETE FROM meal_shares`).run();
    })();
  }

  res.json({ ok: true });
}));

// ── POST /api/app-config/test-email — actually send a branded test email ─
router.post('/test-email', requireAuth, requireAdmin, wrap(async (req, res) => {
  // Optional body: SMTP field overrides so the user can test unsaved
  // form values without saving first. Blocked when the env-lock is on
  // (config is baked into env vars, not the request).
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const envLocked = isSmtpEnvLocked();
  const overrides = envLocked ? undefined : {
    smtp_host:   body.smtp_host,
    smtp_port:   body.smtp_port,
    smtp_secure: body.smtp_secure,
    smtp_user:   body.smtp_user,
    // Never accept the redaction mask as a real password
    smtp_pass:   body.smtp_pass === '••••••••' ? undefined : body.smtp_pass,
    smtp_from:   body.smtp_from,
  };
  // Recipient priority: explicit body.to (from the Send Test dialog) →
  // current user's account email → fall through to email.js defaults
  // (smtp_from / smtp_user).
  const to = (typeof body.to === 'string' && body.to.trim()) || req.user?.email || undefined;
  // Origin lets the email template load the app logo. Recipient name
  // personalizes the greeting.
  const origin = linkBase(req);
  const recipientName = req.user?.full_name || req.user?.nickname || req.user?.username || null;
  try {
    const result = await testSmtp({ overrides, to, origin, recipientName });
    res.json({ ok: true, to: result.to });
  } catch (e) {
    res.status(400).json({ error: e?.message || 'SMTP test failed' });
  }
}));

export default router;
