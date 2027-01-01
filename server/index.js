import 'dotenv/config';
import { rememberAdminOrigin } from './lib/public-url.js';
import { corsOrigin } from './lib/cors.js';
import { crossSiteGuard } from './lib/cross-site.js';
import { framingHeaders, parseFrameAncestors } from './lib/frame-ancestors.js';
// Every outbound fetch goes through undici 8, which doesn't crash
// when a site closes the connection early (cooktrace#96), and
// forward-proxy support (#177) when HTTP_PROXY / HTTPS_PROXY /
// NO_PROXY (or lowercase equivalents) are set. Must import right
// after dotenv/config so any module-init outbound fetch uses it.
import './lib/proxy-agent.js';
import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

import proxyRoutes  from './routes/proxy.js';
import authRoutes   from './routes/auth.js';
import twoStepRoutes from './routes/two-step.js';
import dataRoutes   from './routes/data.js';
import foodsRoutes  from './routes/foods.js';
import mealsRoutes  from './routes/meals.js';
import diaryRoutes  from './routes/diary.js';
import activityRoutes from './routes/activity.js';
import fastsRoutes    from './routes/fasts.js';
import uploadRoutes from './routes/upload.js';
import mealieRoutes    from './routes/mealie.js';
import tandoorRoutes   from './routes/tandoor.js';
import cooktraceRoutes from './routes/cooktrace.js';
import settingsRoutes  from './routes/settings.js';
import appConfigRoutes  from './routes/app-config.js';
import aiRoutes         from './routes/ai.js';
import fullBackupRoutes from './routes/full-backup.js';
import fitbitRoutes       from './routes/fitbit.js';
import googleHealthRoutes from './routes/google-health.js';
import withingsRoutes     from './routes/withings.js';
import garminRoutes       from './routes/garmin.js';
import syncRoutes       from './routes/sync.js';
import oidcRoutes       from './routes/oidc.js';
import oidcAdminRoutes  from './routes/oidc-admin.js';
import apiTokensRoutes  from './routes/api-tokens.js';
import webhooksRoutes   from './routes/webhooks.js';
import apiV1Routes      from './routes/api/v1/index.js';
import mcpRoutes        from './routes/mcp.js';
import nutritionImportRoutes from './routes/nutrition-import.js';
import offLocalRoutes from './routes/off-local.js';
import offContributeRoutes from './routes/off-contribute.js';
import updatesRoutes  from './routes/updates.js';
import coachingRoutes from './routes/coaching.js';
import { logger }   from './logger.js';
import { authenticate, userMgmtActive, setupRequired } from './middleware/auth.js';
import { csrfProtect } from './middleware/csrf.js';
import { makeRateLimiter } from './middleware/rate-limit.js';
import {
  captureRequestTraceBody,
  recordParserBodyError,
  requestBodySizeDetails,
  requestLogging,
  validateRequestLoggingConfig,
} from './middleware/request-logging.js';
import { seedSmtpFromEnv } from './email.js';
import { seedAiFromEnv } from './ai.js';
import { initUpdateCheckSetting } from './lib/update-check.js';
import { seedOidcFromEnv } from './lib/oidc-env.js';
import { APP_VERSION } from './routes/version-source.js';
import { caloriesOutFor } from './lib/effective-goal.js';
import { getGoalsCore } from './lib/mcp/tools/goals.js';

// Initialise DB (runs schema)
import db from './db.js';
import { isPrivateUploadPath, UPLOAD_RESPONSE_HEADERS } from './lib/upload-paths.js';

// Seed config from env vars if provided (env vars take priority over UI)
seedSmtpFromEnv();
seedAiFromEnv();
// Update checks: existing instances keep checking, fresh ones wait for setup to ask.
initUpdateCheckSetting();
seedOidcFromEnv();

const app  = express();
const PORT = process.env.PORT || 3001;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

validateRequestLoggingConfig();

// ── Reverse-proxy / subpath support ───────────────────────────────────────
// BASE_URL lets users mount NutriTrace at a path other than root, e.g. for
// `https://example.com/nutritrace/` set BASE_URL=/nutritrace. Empty string
// (default) keeps current root-mounted behavior — no migration needed for
// existing installs.
const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
if (BASE_URL && !BASE_URL.startsWith('/')) {
  console.error(`[server] BASE_URL must start with '/' — got: ${BASE_URL}`);
  process.exit(1);
}
// Everything route-related goes on this router; mounted at BASE_URL or '/'.
// Using a sub-router keeps `req.path` in middleware (e.g. csrf.js skip lists)
// relative to the mount point so existing path checks keep working.
const router = express.Router();

// Only NutriTrace itself, and the addresses in FRAME_ANCESTORS, may show it
// in a frame (lib/frame-ancestors.js), so no other site can frame it to
// trick a click. First, so every answer has it, a refused body included.
const FRAMING = framingHeaders(process.env.FRAME_ANCESTORS);
for (const w of parseFrameAncestors(process.env.FRAME_ANCESTORS).warnings) console.warn(`[nutritrace] FRAME_ANCESTORS: ${w}`);
router.use((req, res, next) => { res.set(FRAMING); next(); });

// Start API request diagnostics before consuming the body so rejected or
// interrupted requests still have an ID, observed byte count, and outcome.
router.use(requestLogging);

// Per-route JSON limits for endpoints that legitimately handle large payloads
// (full data export/import, full-history sync push). Registered BEFORE the
// global parser so they win — by the time the global parser runs, req.body
// is already populated and it short-circuits.
router.use('/api/data/import', express.json({ limit: '25mb' }));
router.use('/api/sync/push',   express.json({ limit: '25mb' }));
// Trace AI chat carries base64'd meal photos (phone camera shots inflate to
// ~3-7 MB after base64), so its body needs more headroom than the global cap.
router.use('/api/ai/chat',     express.json({ limit: '12mb' }));
// Diary is an accumulating store — every PUT replays the full day's items,
// each carrying the source food's nutrition object (~2 KB with full vitamins)
// plus name / brand / barcode / category / now also nutrition_basis +
// alt_units + density_g_ml (issues #69 + #70). 50+ items in a day on a
// heavy logger or someone with photo URLs easily clears 1 MB. Bumped to
// 5 MB after a user hit PayloadTooLargeError on 2026-06-10.
router.use('/api/diary',       express.json({ limit: '5mb' }));
// Global cap: 1 MB. Prevents a single authed user from filling memory with
// repeated large requests. Anything above belongs on a per-route opt-in.
// A picture taken with no connection travels inside the row it belongs to,
// since there is nowhere to upload it to, and is turned into a file on
// arrival. The web app keeps those well under a megabyte; these routes allow
// headroom so one is never refused for its size after the person has already
// been told it was saved.
const EMBEDDED_PHOTO_LIMIT = '6mb';
for (const path of ['/api/foods', '/api/meals', '/api/auth/profile']) {
  router.use(path, express.json({ limit: EMBEDDED_PHOTO_LIMIT }));
}
// A coaching message can carry one photo (scaled down by the app first).
router.use('/api/coaching', express.json({ limit: '5mb' }));
router.use(express.json({ limit: '1mb' }));
router.use(cookieParser());

// CORS: the Android app's WebView (https://app.nutritrace.local, see
// capacitor.config.ts, and https://localhost from versions before it) and
// PUBLIC_URL, each compared exactly (lib/cors.js). The web app calls its own
// address and needs none. The answer depends on Origin, so caches are told.
router.use((req, res, next) => {
  res.vary('Origin');
  if (req.headers.origin) {
    const origin = corsOrigin(req, { appOrigins: ['https://app.nutritrace.local', 'https://localhost'] });
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token, X-Request-ID');
      res.setHeader('Access-Control-Expose-Headers', 'X-Request-ID, X-NT-Coaching, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
  }
  next();
});

// A change (anything but GET, HEAD, OPTIONS) from a page on another site
// is refused (lib/cross-site.js). The browser says where a request comes
// from; the web app on its own address, the WebView origins above and
// PUBLIC_URL pass, and so does anything that isn't a browser page (the
// Android app's native code, the watch, MCP, scripts, other servers).
// Without it, a page on any site could make the browser of someone using
// a server with no accounts send a backup restore or an upload, and a
// page on the same site could do it with the sign-in cookie.
router.use(crossSiteGuard({ appOrigins: ['https://app.nutritrace.local', 'https://localhost'], warn: (m) => logger.warn(m) }));

// Serve uploaded images BEFORE auth — images are public (needed for Android WebView
// which can't send Authorization headers on <img src> requests)
const uploadsPath = process.env.UPLOADS_PATH || './uploads';
// Backup archives are NOT public. BACKUPS_PATH defaults to a directory
// inside UPLOADS_PATH, so without this the whole database dump was
// downloadable by anyone who could reach the server, even though every
// /api/full-backup route is admin-only.
//
// The guard tests the RESOLVED path rather than the URL text. A prefix
// route on '/uploads/backups' looks equivalent and is not: express.static
// percent-decodes before opening the file while the router matches the raw
// path, so /uploads/%62ackups/x.zip and /uploads//backups/x.zip read
// straight through it. A flat 404 rather than a 401, so the response says
// nothing about whether a given filename exists.
router.use('/uploads', (req, res, next) => {
  if (isPrivateUploadPath(req.path)) return res.status(404).json({ error: 'Not found' });
  next();
});

router.use('/uploads', express.static(uploadsPath, {
  setHeaders(res) { res.set('Cache-Control', 'public, max-age=3600'); res.set(UPLOAD_RESPONSE_HEADERS); }
}));

// Proxy also before auth — used by Android WebView to load external images
// (DuckDuckGo, Walmart, etc. block direct WebView requests)
router.use('/api/proxy', proxyRoutes);

router.use(authenticate);   // attach req.user on every request
// Remember the address an admin uses, so emailed links (password reset,
// invite, sharing) go there instead of to whatever Host a request claims.
router.use((req, res, next) => {
  if (req.user?.role === 'admin') rememberAdminOrigin(req);
  next();
});
router.use(csrfProtect);   // CSRF protection for cookie-based sessions
// Optional body summaries are captured only from parsed, access-checked requests.
router.use(captureRequestTraceBody);

// Prevent browser/proxy caching of all API responses
router.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Older docs gave the OIDC callback as /api/oidc/callback. An IdP set up from
// them sends people here; forward to the real callback (which finds the
// provider from the sign-in state) instead of letting the SPA fallback show
// a blank page. Before the setup gate so OIDC-first installs work too.
router.get('/api/oidc/callback', (req, res) => {
  const q = req.originalUrl.indexOf('?');
  res.redirect(307, `${BASE_URL}/api/auth/oidc/callback${q >= 0 ? req.originalUrl.slice(q) : ''}`);
});

// Health answers before setup too: the server is up and only needs its first
// account, which the Android app's connect screen says instead of "not
// reachable". A server that is set up still answers exactly { ok: true }.
router.get('/api/health', (req, res) => res.json(setupRequired() ? { ok: true, setup_required: true } : { ok: true }));

// Setup enforcement — block data APIs until the first user account is created.
// /api/auth/* is allowed so the client can check status + register the admin
// (and /api/health, above, answers before this gate).
// In intentional single-user mode (admin explicitly disabled user management
// via DELETE /api/auth/management or POST /api/auth/recover), there are no
// users by design and data APIs should be open. The single_user_mode flag in
// app_config distinguishes this from a true fresh install. Issue #34
// part 2 — rc.30's fix only addressed the wizard redirect; this gate was
// still returning 503 on every data call.
router.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth')) return next(); // allow auth routes (status, register, login)
  // Everyone's defaults, for the setup wizard (nutritrace#326).
  if (req.method === 'GET' && req.path === '/app-config/defaults') return next();
  if (!setupRequired()) return next();              // set up, or single-user mode by choice
  res.status(503).json({ error: 'Setup required', setup_required: true });
});

// API routes
// OIDC public routes mount BEFORE authRoutes so /api/auth/oidc/* never falls
// into authRoutes' 404 path. Both are exempt from the setup-required gate
// above (it allows anything under /auth) so OIDC can bootstrap a fresh
// install.
router.use('/api/auth/oidc', oidcRoutes);
// Two-step sign-in (#222): before authRoutes, under /api/auth like sign-in.
router.use('/api/auth/two-step', twoStepRoutes);
router.use('/api/auth',   authRoutes);
// OIDC admin (provider CRUD) — gated by requireAuth + requireAdmin inside
// the router; setup-required gate blocks it until a user exists, which is
// the right ordering (no admin UI before the first user).
router.use('/api/admin/oidc', oidcAdminRoutes);
// Federation API token management (the Settings UI, not the federation
// clients themselves). Any signed-in user manages their own tokens.
// /api/admin/api-tokens is a legacy alias for older native Android builds.
router.use('/api/tokens', apiTokensRoutes);
router.use('/api/admin/api-tokens', apiTokensRoutes);
// Outgoing webhook management (the Settings UI, not the delivery path
// itself, that's dispatchWebhookEvent in server/lib/webhooks.js).
// Admin-only. Feature-gated at delivery time by WEBHOOKS_ENABLED, not
// at this route, an admin can configure webhooks even before enabling
// the flag.
router.use('/api/admin/webhooks', webhooksRoutes);
// Federation API itself — Bearer-token auth, scope-gated. Mounted at
// /api/v1 so the version is part of the contract URL. See
// docs/federation.md for the wire format.
router.use('/api/v1', apiV1Routes);
// Model Context Protocol endpoint — Bearer-token auth, scope 'mcp:read'.
// Feature-flagged: the route itself is always mounted but returns 404
// unless MCP_ENABLED=1 in the server env. See server/routes/mcp.js and
// server/lib/mcp/ for the tool implementations. Issue #103.
router.use('/api/mcp', mcpRoutes);
// proxy already registered before auth (line 64)
router.use('/api/data',   dataRoutes);
router.use('/api/foods',  foodsRoutes);
router.use('/api/meals',  mealsRoutes);
router.use('/api/diary',  diaryRoutes);
router.use('/api/activity', activityRoutes);
router.use('/api/fasts',    fastsRoutes);
router.use('/api/nutrition-import', nutritionImportRoutes);
router.use('/api/upload', uploadRoutes);
router.use('/api/mealie',     mealieRoutes);
router.use('/api/tandoor',    tandoorRoutes);
router.use('/api/cooktrace',  cooktraceRoutes);
router.use('/api/settings',  settingsRoutes);
router.use('/api/app-config',  appConfigRoutes);
router.use('/api/off-local',   offLocalRoutes);
router.use('/api/off',         offContributeRoutes);
router.use('/api/updates',     updatesRoutes);
router.use('/api/coaching',    coachingRoutes);
router.use('/api/ai',          aiRoutes);
router.use('/api/full-backup',        fullBackupRoutes);
// Per-IP rate limit on OAuth callbacks — these run unauthenticated and trigger
// expensive token-exchange round-trips with the OAuth provider.
const oauthCallbackLimit = makeRateLimiter({ max: 10, windowMs: 60_000, label: 'oauth-callback' });
router.use([
  '/api/wellness/fitbit/callback',
  '/api/wellness/google-health/callback',
  '/api/wellness/withings/callback',
  '/api/wellness/garmin/callback',
], oauthCallbackLimit);
router.use('/api/wellness/fitbit',        fitbitRoutes);
router.use('/api/wellness/google-health', googleHealthRoutes);
router.use('/api/wellness/withings',      withingsRoutes);
router.use('/api/wellness/garmin',        garminRoutes);

// Cross-source latest wellness metric lookup. Returns the most recent
// row for a given metric_type across all sources (Fitbit / Withings /
// Garmin / Health Connect / etc.), which is what the Activity sheet's
// MET auto-estimate needs to grab the freshest weight_kg regardless of
// which scale wrote it (#99). Returns { date, value, source } or null.
router.get('/api/wellness/latest', (req, res) => {
  const userId = req.user?.id;
  const metric = String(req.query.metric || '').trim();
  if (!metric) return res.status(400).json({ error: 'metric query param required' });
  const row = userId
    ? db.prepare(
        `SELECT date, value, source FROM wellness_data
         WHERE user_id = ? AND metric_type = ? AND value > 0
         ORDER BY date DESC LIMIT 1`
      ).get(userId, metric)
    : db.prepare(
        // Single-user mode stores wellness rows under two sentinels: the
        // wearable pollers write 0, the Android sync writes NULL. Reading
        // only NULL silently hid every poller-sourced metric. Mirrors the
        // same both-sentinel read in routes/withings.js.
        `SELECT date, value, source FROM wellness_data
         WHERE (user_id IS NULL OR user_id = 0) AND metric_type = ? AND value > 0
         ORDER BY date DESC LIMIT 1`
      ).get(metric);
  res.json(row || null);
});

// Cross-source calories_out lookup — for Dynamic Calorie Goal
// Returns yesterday's merged TDEE from fitbit/garmin/health_connect/lifttrace
router.get('/api/wellness/calories-out', (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  // date param = the diary date; the day before is read (lib/effective-goal.js).
  res.json(caloriesOutFor(userId, req.query.date));
});

function _readBoolSetting(userId, key, defaultValue) {
  const row = db.prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = ?`).get(userId, key);
  if (!row || row.value == null) return defaultValue;
  try {
    const v = JSON.parse(row.value);
    return typeof v === 'boolean' ? v : defaultValue;
  } catch { return defaultValue; }
}
router.use('/api/sync',             syncRoutes);

// Effective-dated nutrition goals for the app's built-in Trace assistant.
// This is the signed-in sibling of the public API's GET /api/v1/goals, on
// the same core: no query args = current goals, date = one local calendar
// day, start+end = an inclusive range.
router.get('/api/goals/effective', (req, res) => {
  const userId = req.user?.id;
  if (!userId) {
    // Single-user mode has no account to date the history to; say so, rather
    // than answering with no goals.
    return res.status(409).json({
      error: 'Historical goals need a signed-in account.',
      code: 'goal_history_unavailable',
    });
  }
  try {
    res.json(getGoalsCore(userId, {
      date: req.query.date,
      start: req.query.start,
      end: req.query.end,
    }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Adaptive TDEE — compute on demand from 35-day intake + weight trend.
router.get('/api/goals/adaptive-tdee', async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { computeAdaptiveTdee } = await import('./lib/adaptive-tdee.js');
    const result = computeAdaptiveTdee(userId);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Serve Svelte frontend (production build) — anything except index.html.
// Content-hashed assets (in /assets/) are safe to cache forever — new deploy =
// new filename. The index.html itself goes through the SPA fallback below so
// it can be templated with __NT_CONFIG__.
router.use(express.static(path.join(__dirname, 'dist'), {
  index: false,                  // skip index.html — handled by templated fallback
  setHeaders(res, filePath) {
    if (filePath.includes('/assets/')) {
      res.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.set('Cache-Control', 'no-cache');
    }
  }
}));

// Read the built index.html once at startup and inject __NT_CONFIG__ so the
// client knows its base path at runtime. Empty BASE_URL → empty basePath →
// behaviorally identical to a deploy without this feature.
const _indexHtmlPath = path.join(__dirname, 'dist', 'index.html');
let _indexHtmlTemplated = '';
try {
  const raw = fs.readFileSync(_indexHtmlPath, 'utf8');
  _indexHtmlTemplated = raw.replace(
    '</head>',
    `<script>window.__NT_CONFIG__ = { basePath: ${JSON.stringify(BASE_URL)} };</script></head>`
  );
} catch (e) {
  logger.warn(`[server] could not pre-template dist/index.html: ${e.message}`);
}

// SPA fallback — serves the templated index.html for any route under BASE_URL.
// Express 5 / path-to-regexp v8 requires named wildcards: '*' alone is rejected,
// '/{*splat}' is the catch-all form.
router.get('/{*splat}', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  if (_indexHtmlTemplated) {
    res.set('Content-Type', 'text/html').send(_indexHtmlTemplated);
  } else {
    res.sendFile(_indexHtmlPath);
  }
});

// Mount the router at BASE_URL (or root if unset).
app.use(BASE_URL || '/', router);

// ── Global error handler ───────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    recordParserBodyError(req, err);
    const sizes = requestBodySizeDetails(req);
    const actual = sizes.parserBytesReceived
      ?? (sizes.wireBytesReceived > 0 ? sizes.wireBytesReceived : null);
    if (!res.headersSent) {
      return res.status(413).json({
        error: 'Request body too large',
        request_id: req.requestId || null,
        size_bytes: actual,
        declared_bytes: sizes.declaredBytes,
        limit_bytes: sizes.limitBytes,
      });
    }
    return;
  }
  logger.error(`${req.method} ${req.path} — ${err.stack || err.message}`);
  if (!res.headersSent) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// ── Process-level safety nets ─────────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection:', reason instanceof Error ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception:', err.stack || err.message);
  process.exit(1);
});

app.listen(PORT, async () => {
  logger.info(`NutriTrace ${APP_VERSION} running on port ${PORT}`);

  // One-time repair for instances that enabled user management on a build
  // where the handover was incomplete (TraceApps/docs#2). No-op once clean.
  try {
    const { repairOrphanedData } = await import('./lib/claim-anonymous-data.js');
    const r = repairOrphanedData();
    if (r.ambiguous) {
      logger.warn(`[claim] ${r.rows} row(s) from single-user mode are unowned, but this instance has more than one account so they cannot be attributed automatically. See https://traceapps.github.io/docs/auth/local-users/`);
    } else if (r.rows) {
      logger.info(`[claim] adopted ${r.rows} row(s) left over from single-user mode into user ${r.repaired}`);
    }
  } catch (e) {
    logger.warn(`[claim] orphan repair skipped: ${e.message}`);
  }

  // Secrets people saved in their settings before TraceApps/cooktrace#92 are stored encrypted.
  import('./lib/secret-settings.js').then(({ sealStoredSecrets }) => {
    const n = sealStoredSecrets(db);
    if (n) logger.info(`[secrets] encrypted ${n} saved secret(s) in user settings`);
  }).catch(e => logger.warn(`[secrets] not sealed: ${e.message}`));

  // Stored keys and tokens that a public secret locked get this server's own (lib/relock-stored.js).
  import('./lib/relock-stored.js').then(({ relockStored }) => { relockStored(db); })
    .catch(e => logger.warn(`[secrets] not locked again: ${e.message}`));

  // Start the notification + sync scheduler
  import('./lib/scheduler.js').then(({ startScheduler }) => startScheduler()).catch(e => {
    logger.warn(`[scheduler] failed to start: ${e.message}`);
  });

  // Repair legacy data-URL img_urls in foods/meals on every startup to
  // /uploads/ files so the diary hydrator stops amplifying them.
  // Scans inline images only; idempotent; fire-and-forget so it
  // doesn't delay accepting traffic.
  import('./lib/img-url-migration.js').then(({ migrateDataUrlImages }) => migrateDataUrlImages()).catch(e => {
    logger.warn(`[img-url-migration] failed to start: ${e.message}`);
  });

  // Meals saved by Android app versions before the fix can hold ingredient
  // pictures only that phone could open; idempotent, until none are left.
  import('./lib/meal-item-images.js').then(({ repairStoredOwnUploads, repairStoredMealItems }) => { repairStoredOwnUploads(); repairStoredMealItems(); }).catch(e => {
    logger.warn(`[meal-item-images] failed to start: ${e.message}`);
  });

  // Local OFF mirror: kick initial download if file is missing, then start
  // the periodic refresh tick. Both no-op when OFF_LOCAL_DB is unset.
  import('./lib/off-local.js').then(({ primeFromStartup }) => primeFromStartup()).catch(e => {
    logger.warn(`[off-local] prime failed: ${e.message}`);
  });
  import('./lib/off-local-scheduler.js').then(({ startOffLocalScheduler }) => startOffLocalScheduler()).catch(e => {
    logger.warn(`[off-local-scheduler] failed to start: ${e.message}`);
  });

  // (Boot-time image migration removed deliberately. Earlier versions ran a
  // localizeImage pass over every food/meal row with an http(s) img_url on
  // every server start, but isExternalUrl() matched the server's OWN host
  // too, so the loop kept re-downloading the same files from itself,
  // assigning fresh filenames and orphaning every diary snapshot that still
  // pointed at the previous name. The proper fix is upstream: strip full
  // server URLs back to relative /uploads/ paths at write time in
  // _stripResolvedImgUrl + _stripCachedPaths so they never enter the
  // foods/meals table in the first place. Don't reintroduce this loop.)
});
