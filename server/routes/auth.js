import { Router } from 'express';
import { linkBase } from '../lib/public-url.js';
import { localizeImage } from '../lib/image-localizer.js';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import db from '../db.js';
import { normalizeGender } from '../lib/profile-fields.js';
import { wrap } from '../logger.js';
import { signToken, sessionMaxAge, userMgmtActive, setupRequired, requireAuth, requireAdmin, endRequestSession } from '../middleware/auth.js';
import { listProviders as oidcListProviders, publicProvider as oidcPublicProvider, isPasswordLoginEnabled, listUserLinks } from '../lib/oidc.js';
import { sendPasswordReset, sendInvite, isEmailConfigured } from '../email.js';
import { estimate as estimatePasswordStrength, STRONG_MIN_SCORE } from '../lib/password-strength.js';
import { claimAnonymousData, purgeUnreferencedUserData, purgeUserRows } from '../lib/claim-anonymous-data.js';
import { ownerOrOptIn } from '../lib/outbound-policy.js';
import { deletePhotosForUser, deleteAllPhotos } from '../lib/coaching-messages.js';
import { COACHING_VERSION, coachingState, endCoachingIfNotCoach, requestFromInvite, canCoach, roleOf, personName } from '../lib/coaching.js';
import { challengeFor, issuePending, isEnabled as twoStepEnabled, checkRecoveryToken } from '../lib/two-step.js';
import { freshSignIn, FRESH_SIGN_IN_MINUTES, noteEmailChange, resetRecipient, emailSetByAccount } from '../lib/link-grant.js';
import { bumpSessionVersion } from '../lib/session-version.js';
import { ensureGoalHistoryBaseline } from '../lib/goal-history-baseline.js';

// The roles an admin can give. A Coach is a User everywhere except coaching.
const ROLES = ['user', 'coach', 'admin'];

const router = Router();

function validatePassword(pw, userInputs = []) {
  if (!pw || pw.length < 8) return 'Password must be at least 8 characters';
  if (!/[a-z]/.test(pw)) return 'Password must include a lowercase letter';
  if (!/[A-Z]/.test(pw)) return 'Password must include an uppercase letter';
  if (!/[0-9]/.test(pw)) return 'Password must include a number';
  if (!/[^a-zA-Z0-9]/.test(pw)) return 'Password must include a special character';
  // When the admin enabled the strong-policy app_config, also enforce zxcvbn
  // score >= STRONG_MIN_SCORE. Default policy ('standard' / null) keeps the
  // existing rules only.
  const policy = db.prepare(`SELECT value FROM app_config WHERE key = 'password_policy'`).get()?.value;
  if (policy === 'strong') {
    const r = estimatePasswordStrength(pw, userInputs);
    if (r.score < STRONG_MIN_SCORE) {
      const tip = r.feedback?.warning || r.feedback?.suggestions?.[0] || 'Use a longer, less predictable password';
      return `Password is too weak: ${tip}`;
    }
  }
  return null;
}

// In-memory rate limiters for auth endpoints. Two independent buckets so an
// attacker behind multiple IPs can't get unlimited tries against one username,
// and a shared NAT can't lock everyone out of one account.
const _ipAttempts   = new Map(); // ip → { count, resetAt }
const _userAttempts = new Map(); // username → { count, resetAt }
const WINDOW_MS = 15 * 60 * 1000; // 15-min window
const IP_MAX    = 10;
const USER_MAX  = 5;

function _bumpBucket(map, key, max) {
  const now = Date.now();
  const entry = map.get(key);
  if (entry && now < entry.resetAt) {
    entry.count++;
    if (entry.count > max) return false;
  } else {
    map.set(key, { count: 1, resetAt: now + WINDOW_MS });
  }
  if (map.size > 1000) {
    for (const [k, v] of map) { if (now > v.resetAt) map.delete(k); }
  }
  return true;
}

export function rateLimitLogin(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress;
  const username = (req.body?.username || '').trim().toLowerCase();
  if (!_bumpBucket(_ipAttempts, ip, IP_MAX)) {
    return res.status(429).json({ error: 'Too many login attempts. Try again in a few minutes.' });
  }
  if (username && !_bumpBucket(_userAttempts, username, USER_MAX)) {
    return res.status(429).json({ error: 'Too many login attempts for this account. Try again later.' });
  }
  next();
}

// Default to secure cookies (HTTPS-only) since most production deploys are
// behind a reverse proxy or Cloudflare Tunnel. Self-hosters running on plain
// HTTP (LAN, dev) can opt out with INSECURE_COOKIES=1 — they should be aware
// that auth cookies will be sent in cleartext.
const _insecureCookies = process.env.INSECURE_COOKIES === '1' || process.env.INSECURE_COOKIES === 'true';
if (_insecureCookies) {
  console.warn('[WARN] INSECURE_COOKIES=1 — auth cookies will be sent over plain HTTP. Only use this on a trusted LAN.');
}
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax',
  maxAge:   30 * 24 * 60 * 60 * 1000, // 30 days
  secure:   !_insecureCookies,
};

// A browser drops a Secure cookie on a plain-HTTP page (localhost aside), so
// signing in from one succeeds and then lands back on the login page with
// nothing in the log to say why (#20, #41, #43, #195). The browser's Origin
// header shows the page it was on, whatever proxy sits in between. Said once
// an hour at most. The login page shows the same thing on screen.
let _plainHttpWarnedAt = 0;
function warnIfPlainHttp(req) {
  if (_insecureCookies) return;
  const origin = String(req.get('origin') || req.get('referer') || '');
  if (!/^http:\/\//i.test(origin)) return;
  if (/^http:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(origin)) return;
  if (Date.now() - _plainHttpWarnedAt < 60 * 60 * 1000) return;
  _plainHttpWarnedAt = Date.now();
  let page = origin;
  try { page = new URL(origin).origin; } catch {}
  console.warn(`[WARN] Sign-in from a plain-HTTP page (${page}). The sign-in cookie only works over HTTPS, so the browser drops it and the user lands back on the login page. Serve NutriTrace over HTTPS, or set INSECURE_COOKIES=1 on a trusted LAN. See https://traceapps.github.io/docs/getting-started/lan-http/`);
}

function safeUser(u) {
  const { password_hash, ...rest } = u;
  // Linked OIDC providers + password-set flag — surfaced so the Profile page
  // can render badges and the Unlink/Link UI without an extra round-trip.
  let linked_providers = [];
  try { linked_providers = listUserLinks(u.id); } catch {}
  // Whether two-step sign-in is on (#222): Settings, Users offers its reset.
  let two_step_enabled = false;
  try { two_step_enabled = twoStepEnabled(u.id); } catch {}
  return { ...rest, has_password: !!password_hash, linked_providers, two_step_enabled };
}

/** Signs someone in: the session cookie, and { user, token } for the app. */
export function finishSignIn(req, res, user, extra = {}) {
  const token = signToken(user);
  warnIfPlainHttp(req);
  res.cookie('nt_token', token, { ...COOKIE_OPTS, maxAge: sessionMaxAge() });
  res.json({ ...extra, user: safeUser(user), token });
}

/**
 * A new session for the device that just signed every other one out (a
 * password change, two-step sign-in turned on or off, Sign Out Everywhere):
 * the cookie, and { token, csrf } for the answer's `session`, so the app
 * keeps going.
 * It keeps the time of the last real sign-in (signToken's authTime).
 */
export function reissueSession(req, res, user) {
  const token = signToken(user, { authTime: Number(req.user?.auth_time ?? req.user?.iat) });
  res.cookie('nt_token', token, { ...COOKIE_OPTS, maxAge: sessionMaxAge() });
  let csrf = null;
  try { csrf = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).csrf || null; } catch { /* none */ }
  return { token, csrf };
}

// A browser session (cookie) sends its CSRF token: everything under
// /api/auth skips the CSRF middleware, so the routes a session uses check it.
function csrfOk(req) {
  if (req.authVia !== 'cookie' || !req.user?.csrf) return true;
  return req.headers['x-csrf-token'] === req.user.csrf;
}

// Two-step sign-in (#222): the password was right, but a code is due
// ('verify') or must be set up first ('setup'). No session, no token: a
// pending token that opens only /api/auth/two-step. The answer is a 401
// with a plain error, so an app or a cached web page from before two-step
// sign-in says so instead of signing in without the code.
export const TWO_STEP_OLD_CLIENT = {
  verify: 'This account uses two-step sign-in. Update NutriTrace (or reload this page) to enter your code.',
  setup: 'Your admin requires two-step sign-in. Update NutriTrace (or reload this page) to set it up.',
};
function sendTwoStepChallenge(res, user, kind, extra = {}) {
  res.status(401).json({ error: TWO_STEP_OLD_CLIENT[kind], two_step: kind, pending_token: issuePending(user, kind), ...extra });
}

// ── Status: is user management active? ────────────────────────────────────
// This server's random id (see /status), made once and kept in app_config.
// Made again if a restore emptied app_config.
function serverInstanceId() {
  const row = db.prepare(`SELECT value FROM app_config WHERE key = 'instance_id'`).get();
  if (row?.value) return row.value;
  db.prepare(`INSERT OR IGNORE INTO app_config (key, value) VALUES ('instance_id', ?)`).run(crypto.randomUUID());
  return db.prepare(`SELECT value FROM app_config WHERE key = 'instance_id'`).get()?.value || null;
}

// An invite stands only while the admin who made it is still an admin: a
// removed or demoted admin can't come back through a link made earlier.
function inviteStands(invite) {
  if (!invite || invite.used || new Date(invite.expires_at) < new Date()) return false;
  if (invite.created_by == null) return false;
  return db.prepare('SELECT role FROM users WHERE id = ?').get(invite.created_by)?.role === 'admin';
}
function dropInvitesBy(userId) {
  db.prepare('DELETE FROM invite_tokens WHERE used = 0 AND created_by = ?').run(userId);
}
// A password set any other way ends the reset links already sent.
function endResetLinks(userId) {
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ?').run(userId);
}

router.get('/status', wrap((req, res) => {
  const active = userMgmtActive();
  // setup_required tells the client whether to force the wizard's
  // mandatory account-creation step. Two cases without users:
  //   1) Fresh install — no users, no flag, setup IS required.
  //   2) Single-user mode — user explicitly disabled user management; the
  //      `single_user_mode` flag is set so the client knows not to force
  //      another account-creation pass. Fixes #34 — disabling user
  //      management was re-triggering the wizard on every load because
  //      setup_required was just `!active`, which didn't distinguish
  //      between these two cases.
  const singleUser = db.prepare(`SELECT value FROM app_config WHERE key = 'single_user_mode'`).get()?.value === '1';
  // Surface OIDC providers + password-login flag for the Login page to use.
  const providers = oidcListProviders({ activeOnly: true }).map(oidcPublicProvider);
  const policy = db.prepare(`SELECT value FROM app_config WHERE key = 'password_policy'`).get()?.value || 'standard';
  res.json({
    active,
    setup_required: setupRequired(),
    single_user_mode: singleUser,
    oidc: { providers, enable_email_password_login: isPasswordLoginEnabled() },
    password_policy: policy,                  // 'standard' | 'strong'
    password_min_score: policy === 'strong' ? STRONG_MIN_SCORE : 0,
    // Whether the sign-in cookie is HTTPS-only, so the login page can say up
    // front that signing in from a plain-HTTP page will not stick.
    secure_cookies: !_insecureCookies,
    // A random id for this server, so the Android app can tell the same
    // server at another address (LAN IP, domain) from a different one.
    instance_id: serverInstanceId(),
    // What the Android sync speaks. 2: notes and completion marks carry
    // their edit time (newer wins), a save without a note keeps the
    // day's note. Servers before this report none, and treat a save
    // without a note as clearing it, so the app sends its note every time.
    sync_version: 2,
    // Coaching (1.5). Servers before it report none, and the app hides
    // coaching there.
    coaching: COACHING_VERSION,
  });
}));

// ── Who am I? ─────────────────────────────────────────────────────────────
// `features` carries server facts a signed-in person's app needs: `email`,
// whether this server sends email (the weekly summary can go by email). The
// federation API (Settings → API Tokens) used to be
// gated by NT_FEATURES_API=1; that gate was removed in rc.42 once the API
// matured and sister apps (LiftTrace public, CookTrace in private beta)
// started relying on it as a documented product feature. New feature flags
// can be added back to this object as needed.
router.get('/me', wrap((req, res) => {
  const features = {};
  // session_ended: this device was signed out (lib/session-version.js), for
  // the sign-in page to say so.
  if (!req.user) return res.json({ user: null, csrf: null, features, ...(req.sessionEnded ? { session_ended: true } : {}) });
  // Whether this server sends email: signed-in people only (the weekly
  // summary toggle shows for someone with no push service when it can go
  // by email). Never told to anyone signed out.
  features.email = isEmailConfigured();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  // Where this person stands in coaching, so the app knows whether to show
  // the Coach and Clients tabs without asking again.
  const coaching = user && userMgmtActive() ? coachingState(user.id) : null;
  res.json({ user: user ? safeUser(user) : null, csrf: req.user.csrf || null, features, coaching });
}));

// ── Login ──────────────────────────────────────────────────────────────────
router.post('/login', rateLimitLogin, wrap((req, res) => {
  if (!isPasswordLoginEnabled()) {
    return res.status(403).json({ error: 'Password login is disabled. Use Single Sign-On instead.' });
  }
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  // A fresh install has no account to sign in to yet. Said plainly: Android
  // apps from before /api/health reported it show this message as is.
  if (setupRequired()) {
    return res.status(503).json({ error: "This server isn't set up yet. Open it in a browser to create the first account.", setup_required: true });
  }

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim().toLowerCase());
  if (!user || !user.password_hash || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const kind = challengeFor(user);
  if (kind) return sendTwoStepChallenge(res, user, kind);
  finishSignIn(req, res, user);
}));

// ── Logout ─────────────────────────────────────────────────────────────────
// The session ends at the server too, so a copy of it stops working
// (lib/ended-sessions.js). With no session, or one that isn't ours, the
// answer is ok all the same.
router.post('/logout', (req, res) => {
  endRequestSession(req);
  res.clearCookie('nt_token');
  res.json({ ok: true });
});

// ── Register (admin only, or first user = auto-admin) ─────────────────────
router.post('/register', wrap((req, res) => {
  const isFirst = !userMgmtActive();

  // Only first registration is open; subsequent require admin JWT
  if (!isFirst && (!req.user || req.user.role !== 'admin')) {
    return res.status(403).json({ error: 'Admin only' });
  }

  const { username, password, full_name, nickname, birthday, gender, role, email } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
  { const pwErr = validatePassword(password, [username, email, full_name].filter(Boolean)); if (pwErr) return res.status(400).json({ error: pwErr }); }

  const hash = bcrypt.hashSync(password, 12);
  const assignedRole = isFirst ? 'admin' : (ROLES.includes(role) ? role : 'user');

  const result = db.prepare(
    `INSERT INTO users (username, password_hash, full_name, nickname, birthday, gender, role, email)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    username.trim().toLowerCase(), hash,
    full_name || null, nickname || null, birthday || null, normalizeGender(gender), assignedRole,
    email ? email.trim().toLowerCase() : null
  );

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);

  // First user: claim all existing data. In single-user mode every row is
  // written anonymously, so nothing is visible to the new account until it
  // is re-pointed at the new user id. Two sentinels are in play: routes/*.js
  // write NULL via `uid()`, while the wearable pollers (fitbit, google-health,
  // withings, garmin) write 0 because their tables have no FK to users(id).
  // Both have to be claimed or the data silently disappears (issue #2).
  if (isFirst) {
    claimAnonymousData(user.id);
    warnIfPlainHttp(req);
    res.cookie('nt_token', signToken(user), COOKIE_OPTS);
  }
  // Goal history starts with the account: its settings (the first user's
  // claimed ones included) are the configuration in effect from today.
  ensureGoalHistoryBaseline(db, user.id);

  res.json({ user: safeUser(user) });
}));

// ── Update own profile ─────────────────────────────────────────────────────
router.put('/profile', requireAuth, wrap(async (req, res) => {
  const body = req.body || {};
  // A picture chosen with no connection arrives embedded in this request,
  // since there was nowhere to upload it to. It becomes a file here, the
  // same way a food's photo does. This can wait on the network, so it comes
  // before the account is read: from that read to the write nothing waits,
  // and two saves at once can't leave an email without its note below.
  const newAvatar = Object.prototype.hasOwnProperty.call(body, 'avatar_url') && body.avatar_url !== undefined
    ? { url: await localizeImage(body.avatar_url, { allowPrivate: ownerOrOptIn(req, 'ALLOW_PRIVATE_IMAGE_URLS') }) }
    : null;
  const before = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id) || {};
  // A field the request leaves out stays as it is. Profile always sends all
  // of them (an empty one clears it); turning user accounts on sends only
  // what this device knew, and used to wipe the email just registered (#269).
  const given = (k) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;
  const full_name = given('full_name') ? body.full_name : before.full_name;
  const nickname = given('nickname') ? body.nickname : before.nickname;
  const birthday = given('birthday') ? body.birthday : before.birthday;
  const gender = given('gender') ? body.gender : before.gender;
  const email = given('email') ? body.email : before.email;
  const avatar_url = newAvatar ? newAvatar.url : before.avatar_url;
  db.prepare(
    `UPDATE users SET full_name=?, nickname=?, birthday=?, gender=?, avatar_url=?, email=? WHERE id=?`
  ).run(full_name || null, nickname || null, birthday || null, normalizeGender(gender), avatar_url || null,
        email ? String(email).trim().toLowerCase() : null, req.user.id);
  // The account's own word (lib/link-grant.js): single sign-on never links
  // by it, and until the account confirms it (#222) a reset goes to the
  // address before it.
  noteEmailChange(req.user.id, before.email, email);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: safeUser(user) });
}));

// ── Change / set own password ──────────────────────────────────────────────
// OIDC-only users (no password_hash) can use this endpoint to *set* their
// first password without supplying current_password. Existing-password users
// still need to verify with their current one.
router.put('/password', requireAuth, wrap((req, res) => {
  const { current_password, new_password } = req.body;
  if (!new_password) return res.status(400).json({ error: 'New password required' });
  { const pwErr = validatePassword(new_password); if (pwErr) return res.status(400).json({ error: pwErr }); }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (user.password_hash) {
    if (!current_password) return res.status(400).json({ error: 'Current password required' });
    if (!bcrypt.compareSync(current_password, user.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
  } else if (!freshSignIn(req.user)) {
    // A first password for a single sign-on account: a sign-in this recent,
    // or a stolen session could give itself a password (#222).
    return res.status(401).json({ error: `To set a password, sign out and sign in again with your provider, then set it within ${FRESH_SIGN_IN_MINUTES} minutes.`, reauth: true });
  }

  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(new_password, 12), req.user.id);
  endResetLinks(req.user.id);
  // Every other device signs out (lib/session-version.js); this one is
  // given a new session in the answer, and keeps going.
  bumpSessionVersion(req.user.id, user.password_hash ? 'password changed' : 'password set', { req });
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ ok: true, session: reissueSession(req, res, updated) });
}));

// ── Sign Out Everywhere ────────────────────────────────────────────────────
// Every session this account has ends, on every device; this one is given
// a new session in the answer. API tokens and MCP tokens are separate, with
// their own Revoke, and keep working.
router.post('/sign-out-everywhere', requireAuth, wrap((req, res) => {
  if (!req.user) return res.status(400).json({ error: 'Sign Out Everywhere needs an account.' });
  if (!csrfOk(req)) return res.status(403).json({ error: 'Invalid CSRF token' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  bumpSessionVersion(user.id, 'Sign Out Everywhere', { req });
  res.json({ ok: true, session: reissueSession(req, res, user) });
}));

// ── List peers for the sharing picker ─────────────────────────────────────
// Only exposed when sharing is enabled — otherwise instance-wide user enumeration
// is unnecessary and leaks membership to every account.
router.get('/users/list', requireAuth, wrap((req, res) => {
  const cfg = db.prepare("SELECT value FROM app_config WHERE key = 'sharing_enabled'").get();
  if (cfg?.value !== 'true' && cfg?.value !== '1') return res.json([]);
  const peers = db.prepare('SELECT id, full_name, username FROM users WHERE id != ? ORDER BY full_name, username').all(req.user.id);
  res.json(peers.map(u => ({ id: u.id, name: u.full_name || u.username })));
}));

// ── Admin: list users ──────────────────────────────────────────────────────
router.get('/users', requireAuth, requireAdmin, wrap((req, res) => {
  const users = db.prepare('SELECT * FROM users ORDER BY created_at').all().map(safeUser);
  res.json(users);
}));

// ── Self-service: delete own account ───────────────────────────────────────
router.delete('/me', requireAuth, wrap((req, res) => {
  const userId = req.user.id;
  // Prevent the last admin from deleting themselves (would lock out the instance)
  const admins = db.prepare(`SELECT COUNT(*) as count FROM users WHERE role = 'admin'`).get();
  const user = db.prepare('SELECT role FROM users WHERE id = ?').get(userId);
  if (user?.role === 'admin' && admins.count <= 1) {
    return res.status(400).json({ error: 'Cannot delete the only admin account. Transfer admin to another user first.' });
  }
  // CASCADE handles foods, meals, diary, settings, wellness_data, ai_chat_history, etc.
  // Tables with no FK to users(id) do not cascade — clear this user's rows.
  purgeUserRows(userId);
  // Coaching conversations cascade with the pairing; their photo files go too.
  deletePhotosForUser(userId);
  dropInvitesBy(userId);
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  res.clearCookie('nt_token');
  res.json({ ok: true });
}));

// ── Admin: count what a user owns (informational, drives delete confirmation) ─
router.get('/users/:id/data-counts', requireAuth, requireAdmin, wrap((req, res) => {
  const id = parseInt(req.params.id);
  const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Each count is a "how much would CASCADE delete" preview. Tables that
  // don't exist on older deploys (or were renamed) just return 0 silently.
  const _count = (sql, ...params) => {
    try { return db.prepare(sql).get(...params)?.c ?? 0; }
    catch { return 0; }
  };
  res.json({
    username: user.username,
    foods:        _count('SELECT COUNT(*) c FROM foods   WHERE user_id = ?', id),
    meals:        _count(`SELECT COUNT(*) c FROM meals   WHERE user_id = ? AND is_recipe = 0`, id),
    recipes:      _count(`SELECT COUNT(*) c FROM meals   WHERE user_id = ? AND is_recipe = 1`, id),
    diary_days:   _count('SELECT COUNT(*) c FROM diary   WHERE user_id = ?', id),
    wellness_data: _count('SELECT COUNT(*) c FROM wellness_data WHERE user_id = ?', id),
    activities:   _count('SELECT COUNT(*) c FROM activity_log   WHERE user_id = ?', id),
    workouts:     _count('SELECT COUNT(*) c FROM workouts       WHERE user_id = ?', id),
  });
}));

// ── Admin: delete user ─────────────────────────────────────────────────────
router.delete('/users/:id', requireAuth, requireAdmin, wrap((req, res) => {
  const id = parseInt(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'Cannot delete yourself' });
  const target = db.prepare('SELECT role FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  // Don't let an admin delete the only other admin if they're the only ones
  // left — would lock the instance into a single-admin state where any future
  // self-delete via /me would create a no-admin situation. (Defensive — /me
  // already guards this, but doing it here keeps the explicit error visible.)
  if (target.role === 'admin') {
    const adminCount = db.prepare(`SELECT COUNT(*) c FROM users WHERE role = 'admin'`).get().c;
    if (adminCount <= 1) {
      return res.status(400).json({ error: 'Cannot delete the only admin account.' });
    }
  }
  // Tables with no FK to users(id) do not cascade — clear this user's rows.
  purgeUserRows(id);
  deletePhotosForUser(id);
  dropInvitesBy(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
}));

// ── Admin: reset another user's password ──────────────────────────────────
router.put('/users/:id/password', requireAuth, requireAdmin, wrap((req, res) => {
  const id = parseInt(req.params.id);
  const { new_password } = req.body;
  { const pwErr = validatePassword(new_password); if (pwErr) return res.status(400).json({ error: pwErr }); }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  // Your own goes through Profile, which asks for the current password: a
  // session alone never sets it, or a stolen one could take the account (#222).
  if (req.user && id === req.user.id) return res.status(400).json({ error: 'Change your own password in Settings > Profile.' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(new_password, 12), id);
  endResetLinks(id);
  // Their sessions end everywhere.
  bumpSessionVersion(id, 'password set by an admin', { by: req.user, req });
  res.json({ ok: true });
}));

// ── Admin: change another user's role (user | coach | admin) ──────────────
router.put('/users/:id/role', requireAuth, requireAdmin, wrap((req, res) => {
  const id = parseInt(req.params.id);
  const { role } = req.body;
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  if (id === req.user.id) return res.status(400).json({ error: 'Cannot change your own role' });
  // Last-admin guard — refuse to demote the only admin and lock the instance out.
  if (role !== 'admin') {
    const target = db.prepare('SELECT role FROM users WHERE id = ?').get(id);
    if (target?.role === 'admin') {
      const admins = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get();
      if (admins.count <= 1) {
        return res.status(400).json({ error: 'Cannot demote the only admin. Promote another user to admin first.' });
      }
    }
  }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  if (role !== 'admin') dropInvitesBy(id);
  // Someone who can no longer coach stops coaching: their requests and
  // pairings end.
  const ended = endCoachingIfNotCoach(id, req.user.id);
  res.json({ ok: true, coaching_ended: ended });
}));

// ── Admin: disable user management (delete all users) ─────────────────────
router.delete('/management', requireAuth, requireAdmin, wrap((req, res) => {
  db.prepare('DELETE FROM users').run();
  db.prepare('DELETE FROM invite_tokens').run();
  // Tables without an FK to users(id) survive the cascade — clear them too.
  purgeUnreferencedUserData();
  deleteAllPhotos();
  // Remember this was an intentional disable, not a fresh install — so
  // /status returns setup_required=false and the client doesn't re-route
  // to the wizard's mandatory account-creation step. Cleared on next
  // /register so re-enabling user management Just Works.
  db.prepare(`INSERT INTO app_config (key, value) VALUES ('single_user_mode', '1')
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  res.clearCookie('nt_token');
  res.json({ ok: true });
}));

// ── Lockout recovery: disable user management without credentials ──────────
// Requires RECOVERY_TOKEN env var to prevent unauthenticated account wipes.
router.post('/recover', rateLimitLogin, wrap((req, res) => {
  if (req.user) return res.status(400).json({ error: 'You are already signed in. Use Settings to disable user management.' });
  // Constant time, with wrong tokens from every address counted together,
  // shared with Locked Out?'s two-step reset (lib/two-step.js).
  const check = checkRecoveryToken(req.body?.token, { ip: req.ip });
  if (check === 'limited') return res.status(429).json({ error: 'Too many wrong recovery tokens. Try again later, or use npm run reset-2fa on the server.' });
  if (check === 'unset') return res.status(503).json({ error: 'Recovery not available. Set RECOVERY_TOKEN environment variable.' });
  if (check !== 'ok') return res.status(403).json({ error: 'Invalid recovery token.' });
  db.prepare('DELETE FROM users').run();
  db.prepare('DELETE FROM invite_tokens').run();
  // Tables without an FK to users(id) survive the cascade — clear them too.
  purgeUnreferencedUserData();
  deleteAllPhotos();
  // Same single-user-mode flag as DELETE /management (intentional disable,
  // not a fresh install). Without this the lockout-recovery path also
  // re-triggers the wizard on next load.
  db.prepare(`INSERT INTO app_config (key, value) VALUES ('single_user_mode', '1')
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
  res.clearCookie('nt_token');
  res.json({ ok: true });
}));

// ── Forgot password ────────────────────────────────────────────────────────
// Always returns 200 (after a small constant delay) so an unauthenticated caller
// can't enumerate users, fingerprint instances by their SMTP-configured state,
// or learn anything about whether the email exists by timing the response.
router.post('/forgot-password', rateLimitLogin, wrap(async (req, res) => {
  const startedAt = Date.now();
  const { email } = req.body;
  const respondOk = async () => {
    // Pad to ~400ms so DB-lookup and email-send timing don't leak existence.
    const elapsed = Date.now() - startedAt;
    if (elapsed < 400) await new Promise(r => setTimeout(r, 400 - elapsed));
    res.json({ ok: true });
  };
  if (!email) return respondOk();
  if (!isEmailConfigured() || !isPasswordLoginEnabled()) return respondOk();

  // An email changed without confirming it gets no reset: the address before
  // it does (lib/link-grant.js, #222).
  const found = resetRecipient(email);
  const user = found?.user;
  if (!user) return respondOk();

  // Invalidate any existing tokens for this user
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ?').run(user.id);

  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1 hour
  db.prepare('INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, user.id, expires);

  const baseUrl = linkBase(req);
  try {
    if (baseUrl) await sendPasswordReset(found.to, `${baseUrl}/#/reset-password?token=${token}`);
  } catch (e) {
    // Don't surface email-send errors to the client — it would leak existence.
    // The token is still issued; the admin can investigate the email backend.
  }
  return respondOk();
}));

// ── Reset password (via token) ─────────────────────────────────────────────
router.post('/reset-password', wrap((req, res) => {
  if (!isPasswordLoginEnabled()) {
    return res.status(403).json({ error: 'Password login is disabled. Use Single Sign-On instead.' });
  }
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'Token and password required' });
  { const pwErr = validatePassword(password); if (pwErr) return res.status(400).json({ error: pwErr }); }

  const row = db.prepare('SELECT * FROM password_reset_tokens WHERE token = ?').get(token);
  if (!row || row.used) return res.status(400).json({ error: 'Invalid or expired reset link' });
  if (new Date(row.expires_at) < new Date()) return res.status(400).json({ error: 'Reset link has expired' });

  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 12), row.user_id);
  endResetLinks(row.user_id);
  // Whoever had a session, a stolen one included, is signed out.
  bumpSessionVersion(row.user_id, 'password reset by email link', { req });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  // An emailed link proves the inbox, not the second step: with two-step
  // sign-in on (or required), the new password signs in on the sign-in
  // page, which asks for the code. A 401 so a page from before this says
  // the message instead of signing in.
  const due = challengeFor(user);
  if (due) {
    const error = due === 'setup'
      ? 'Your password was changed. Sign in with it to set up two-step sign-in, which your admin requires.'
      : 'Your password was changed. Sign in with it and your two-step sign-in code.';
    return res.status(401).json({ error, password_changed: true });
  }
  res.cookie('nt_token', signToken(user), COOKIE_OPTS);
  res.json({ user: safeUser(user) });
}));

// ── Admin: create invite ───────────────────────────────────────────────────
router.post('/invite', requireAuth, requireAdmin, wrap(async (req, res) => {
  const { email, role = 'user' } = req.body;
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  // An invite can name a coach (a Coach or an admin). The request is made
  // when the account is created and waits for the person to answer it.
  let coachId = req.body?.coach_id == null || req.body.coach_id === '' ? null : Number(req.body.coach_id);
  if (coachId != null && (!Number.isInteger(coachId) || !canCoach(roleOf(coachId)))) {
    return res.status(400).json({ error: 'That person is not a coach.' });
  }

  // Refuse if the email is already registered — silently sending an invite
  // to an existing user would let the recipient create a second account.
  if (email) {
    const normalized = email.trim().toLowerCase();
    // An account that set this email itself doesn't stand in the way: the
    // address may be someone else's (lib/link-grant.js).
    const existing = db.prepare('SELECT * FROM users WHERE LOWER(email) = ? ORDER BY id').all(normalized)
      .find((u) => !emailSetByAccount(u));
    if (existing) {
      return res.status(409).json({
        error: `An account with that email already exists (username: ${existing.username}). They can sign in directly or use Forgot Password.`,
      });
    }
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(); // 7 days
  db.prepare('INSERT INTO invite_tokens (token, email, role, created_by, expires_at, coach_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(token, email ? email.trim().toLowerCase() : null, role, req.user.id, expires, coachId);

  const baseUrl = linkBase(req);
  if (!baseUrl) return res.status(500).json({ error: 'The app\'s address is unknown. Set PUBLIC_URL, then try again.' });
  const inviteUrl = `${baseUrl}/#/accept-invite?token=${token}`;

  if (email && isEmailConfigured()) {
    const inviter = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const inviterName = inviter?.nickname || inviter?.full_name || inviter?.username || 'An admin';
    await sendInvite(email, inviteUrl, inviterName);
    res.json({ ok: true, sent: true, inviteUrl });
  } else {
    res.json({ ok: true, sent: false, inviteUrl });
  }
}));

// ── Admin: list pending invites (not used, not expired) ───────────────────
router.get('/invites', requireAuth, requireAdmin, wrap((req, res) => {
  const rows = db.prepare(
    `SELECT i.token, i.email, i.role, i.expires_at, i.created_by, i.coach_id,
            c.full_name AS coach_full_name, c.username AS coach_username
     FROM invite_tokens i LEFT JOIN users c ON c.id = i.coach_id
     WHERE i.used = 0 AND i.expires_at > datetime('now')
     ORDER BY i.expires_at DESC`
  ).all();
  res.json(rows.map(({ coach_full_name, coach_username, ...r }) => ({
    ...r,
    coach: r.coach_id != null ? { id: r.coach_id, name: personName({ full_name: coach_full_name, username: coach_username }) } : null,
  })));
}));

// ── Admin: revoke a pending invite ────────────────────────────────────────
router.delete('/invites/:token', requireAuth, requireAdmin, wrap((req, res) => {
  const result = db.prepare('DELETE FROM invite_tokens WHERE token = ?').run(req.params.token);
  if (result.changes === 0) return res.status(404).json({ error: 'Invite not found' });
  res.json({ ok: true });
}));

// ── Accept invite ──────────────────────────────────────────────────────────
router.post('/accept-invite', wrap((req, res) => {
  const { token, username, password, full_name } = req.body;
  if (!token || !username || !password) return res.status(400).json({ error: 'Token, username and password required' });
  { const pwErr = validatePassword(password); if (pwErr) return res.status(400).json({ error: pwErr }); }

  const invite = db.prepare('SELECT * FROM invite_tokens WHERE token = ?').get(token);
  if (!invite || invite.used) return res.status(400).json({ error: 'Invalid or already used invite link' });
  if (new Date(invite.expires_at) < new Date()) return res.status(400).json({ error: 'Invite link has expired' });
  if (!inviteStands(invite)) return res.status(400).json({ error: 'This invite is no longer valid. Ask an admin for a new one.' });

  // Belt-and-suspenders: re-check email isn't taken since the invite was created.
  if (invite.email) {
    // As when the invite was made: an account that only named this address doesn't stand in the way.
    const existing = db.prepare('SELECT * FROM users WHERE LOWER(email) = ? ORDER BY id').all(invite.email.toLowerCase())
      .find((u) => !emailSetByAccount(u));
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
    }
  }

  const hash = bcrypt.hashSync(password, 12);
  const result = db.prepare(
    `INSERT INTO users (username, password_hash, full_name, role, email)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    username.trim().toLowerCase(), hash,
    full_name || null, invite.role,
    invite.email || null
  );

  db.prepare('UPDATE invite_tokens SET used = 1 WHERE token = ?').run(token);
  // The coach the invite named asks now; the request waits for an answer.
  requestFromInvite(invite.coach_id ?? null, Number(result.lastInsertRowid));
  ensureGoalHistoryBaseline(db, Number(result.lastInsertRowid));

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
  // The admin requires two-step sign-in: it's set up before the first session.
  const kind = challengeFor(user);
  if (kind) return sendTwoStepChallenge(res, user, kind, { account_created: true });
  res.cookie('nt_token', signToken(user), COOKIE_OPTS);
  res.json({ user: safeUser(user) });
}));

// ── Validate a token (reset or invite) without consuming it ───────────────
router.get('/validate-token', wrap((req, res) => {
  const { token, type } = req.query;
  if (!token || !type) return res.status(400).json({ error: 'token and type required' });

  if (type === 'reset') {
    const row = db.prepare('SELECT * FROM password_reset_tokens WHERE token = ?').get(token);
    if (!row || row.used || new Date(row.expires_at) < new Date()) return res.status(400).json({ error: 'Invalid or expired link' });
    const user = db.prepare('SELECT username FROM users WHERE id = ?').get(row.user_id);
    return res.json({ ok: true, username: user?.username });
  }

  if (type === 'invite') {
    const row = db.prepare('SELECT * FROM invite_tokens WHERE token = ?').get(token);
    if (!inviteStands(row)) return res.status(400).json({ error: 'Invalid or expired link' });
    return res.json({ ok: true, email: row.email || null, role: row.role });
  }

  res.status(400).json({ error: 'Unknown token type' });
}));

export default router;
