import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import db from '../db.js';
import { sessionVersion, checkSession } from '../lib/session-version.js';
import { endSession, sessionEnded } from '../lib/ended-sessions.js';
import { resolveSessionSecret, isWeakTokenKey, isWeakRecoveryToken } from '../lib/session-secret.js';

// In production, refuse to start without an explicit JWT_SECRET.
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET is required in production. Generate one with: openssl rand -base64 48');
  process.exit(1);
}
// The secret sessions are signed with: JWT_SECRET, or one of this server's
// own kept next to the database. Never a value anyone can read in the source
// code or the docs (lib/session-secret.js).
export const SESSION_SECRET = resolveSessionSecret();
export const JWT_SECRET = SESSION_SECRET.secret;
if (SESSION_SECRET.replaced) {
  console.warn('[WARN] JWT_SECRET is set to a value from the examples, which anyone can read, so it is not used. Set your own (openssl rand -base64 48).');
}
if (SESSION_SECRET.source === 'env' && JWT_SECRET.trim().length < 32) {
  console.warn('[WARN] JWT_SECRET is short, so it could be guessed. Use a long random one (openssl rand -base64 48).');
}
if (isWeakTokenKey(process.env.TOKEN_ENC_KEY)) {
  console.warn('[WARN] TOKEN_ENC_KEY is set to a value from the examples, which anyone can read, so it is not used. Set your own (openssl rand -base64 48) or remove it.');
}
if (isWeakRecoveryToken(process.env.RECOVERY_TOKEN)) {
  console.warn('[WARN] RECOVERY_TOKEN is set to a value from the examples, which anyone can read, so Locked Out? is off. Set your own (openssl rand -base64 32).');
}
if (SESSION_SECRET.source === 'file') {
  console.warn(`[WARN] JWT_SECRET is not set: sessions are signed with this server's own secret, kept in ${SESSION_SECRET.file}. Sessions signed before it existed no longer work, so people sign in once more.`);
} else if (SESSION_SECRET.source === 'memory') {
  console.warn(`[WARN] JWT_SECRET is not set and ${SESSION_SECRET.file} can't be read or written: sessions last until the server restarts, and keys or tokens saved meanwhile won't open after it. Make the data folder writable, or set JWT_SECRET (openssl rand -base64 48).`);
}

/** Returns true if user management is active (at least one user exists) */
export function userMgmtActive() {
  return db.prepare('SELECT 1 FROM users LIMIT 1').get() != null;
}

/**
 * A fresh install: no account yet, and not single-user mode by choice. The
 * setup gate, /api/health, /api/auth/status and /api/auth/login all ask this.
 */
export function setupRequired() {
  if (userMgmtActive()) return false;
  return db.prepare(`SELECT value FROM app_config WHERE key = 'single_user_mode'`).get()?.value !== '1';
}

// Default raised from 720h (30 days) to 8760h (1 year) on 2026-06-09 after
// users with biometric sign-in hit the silent 30-day token expiry. With
// biometric on, the JWT is essentially a refresh proxy — the actual auth
// gate is fingerprint/face on app open — so a 30-day expiry forces a
// password re-login every month without any security benefit. Admins who
// want shorter sessions still set Settings, Users, Session Duration.
const DEFAULT_SESSION_HOURS = 8760;

/**
 * Sign a JWT for a user row. `sv` is the account's session number
 * (lib/session-version.js). `authTime`: when the person last signed in, for
 * a session given again without a sign-in (a password change, Sign Out
 * Everywhere), so it never counts as a fresh sign-in (lib/link-grant.js).
 */
export function signToken(user, { authTime = null } = {}) {
  const cfg = db.prepare("SELECT value FROM app_config WHERE key = 'session_hours'").get();
  const hours = cfg?.value != null && cfg.value !== '' ? parseInt(cfg.value) : DEFAULT_SESSION_HOURS;
  const opts = hours > 0 ? { expiresIn: `${hours}h` } : {};
  const claims = { id: user.id, username: user.username, role: user.role, csrf: crypto.randomBytes(16).toString('hex'), sv: sessionVersion(user.id) };
  if (Number.isFinite(authTime)) claims.auth_time = authTime;
  return jwt.sign(claims, JWT_SECRET, opts);
}

/** Read session maxAge for cookies (in ms). 0 = max-allowed (default 1 year). */
const MAX_SESSION_HOURS = parseInt(process.env.MAX_SESSION_HOURS || '8760'); // 1 year default cap
export function sessionMaxAge() {
  const cfg = db.prepare("SELECT value FROM app_config WHERE key = 'session_hours'").get();
  const raw = cfg?.value != null && cfg.value !== '' ? parseInt(cfg.value) : DEFAULT_SESSION_HOURS;
  const hours = raw > 0 ? Math.min(raw, MAX_SESSION_HOURS) : MAX_SESSION_HOURS;
  return hours * 60 * 60 * 1000;
}

// A session is a token signToken() made. Anything else signed with our
// secret that carries a `typ` (a two-step sign-in pending token is signed
// with a key of its own, so this is a second lock) is no session. Nor is
// one whose account signed every session out since it was made
// (lib/session-version.js), or one that Sign Out ended (`token` is listed in
// lib/ended-sessions.js): `_ended` notes that, so the answer can say so.
let _ended = false;
function _session(payload, token) {
  if (!(payload && typeof payload === 'object' && payload.typ == null)) return null;
  const { session, ended } = checkSession(payload);
  if (ended) _ended = true;
  if (session && sessionEnded(token)) { _ended = true; return null; }
  return session;
}

// A bearer token is ours when its signature verifies with our secret,
// expired or not: { user } (null once expired). Anything else (an API
// token, a reverse proxy's or identity provider's token) isn't: null.
// jsonwebtoken checks the signature before the times, so an expiry error
// means the signature held.
function _ourBearer(token) {
  try { return { user: _session(jwt.verify(token, JWT_SECRET), token) }; } catch (e) {
    return e?.name === 'TokenExpiredError' || e?.name === 'NotBeforeError' ? { user: null } : null;
  }
}

/** Attach req.user from our bearer token or the session cookie (non-blocking).
 *  req.authVia says which one decided: 'bearer', 'cookie' or null. */
export function authenticate(req, res, next) {
  // Our token in the Authorization header decides: the Android app sends
  // the signed-in account's token there, and its HTTP layer can also carry
  // a cookie an earlier account's sign-in left behind. Expired, it is no
  // session, never the cookie's. A bearer that isn't ours (a reverse proxy
  // in front of the web app can add its own) is left alone, and the web
  // signs in with its cookie as before.
  // req.sessionEnded: the session was ours and good, but the account signed
  // it out since (Sign Out, a password change, Sign Out Everywhere).
  _ended = false;
  const auth = req.headers.authorization;
  const ours = auth?.startsWith('Bearer ') ? _ourBearer(auth.slice(7)) : null;
  if (ours) { req.user = ours.user; req.authVia = 'bearer'; req.sessionEnded = _ended; return next(); }
  const cookie = req.cookies?.nt_token;
  req.user = null;
  if (cookie) { try { req.user = _session(jwt.verify(cookie, JWT_SECRET), cookie); } catch { /* no session */ } }
  req.authVia = req.user ? 'cookie' : null;
  req.sessionEnded = _ended;
  next();
}

/**
 * Sign Out: ends the session this request came with at the server
 * (lib/ended-sessions.js), in the header (the Android app, the watch) and
 * in the cookie (a browser) alike; the Android app's HTTP layer can carry
 * both. Only a session of ours that is still good is listed: anything else
 * (no token, someone else's, one that ran out) is left alone, and Sign Out
 * answers ok all the same.
 */
export function endRequestSession(req) {
  const auth = req.headers.authorization;
  for (const token of [auth?.startsWith('Bearer ') ? auth.slice(7) : null, req.cookies?.nt_token]) {
    if (!token) continue;
    let payload = null;
    try { payload = jwt.verify(token, JWT_SECRET); } catch { continue; }
    if (!(payload && typeof payload === 'object' && payload.typ == null)) continue;
    try { endSession(token, payload); } catch (e) { console.warn('[sessions] Sign Out could not end the session at the server:', e?.message || e); }
  }
}

/** What a request whose session was signed out is told, beside the 401. */
export const SESSION_ENDED = {
  error: 'You were signed out on this device. Sign in again.',
  session_ended: true,
};

/** Require a logged-in user when user management is active; pass through otherwise */
export function requireAuth(req, res, next) {
  if (!userMgmtActive()) return next();           // single-user mode — always allow
  if (!req.user) return res.status(401).json(req.sessionEnded ? SESSION_ENDED : { error: 'Not authenticated' });
  next();
}

/** Require admin role. When user management is off the whole admin/non-admin
 *  distinction is meaningless (the single user IS the owner), so pass through
 *  in that mode — mirrors requireAuth above. Without this, admin-gated routes
 *  like POST /api/full-backup are unreachable from single-user installs even
 *  though the frontend correctly identifies them as effectively-admin. */
export function requireAdmin(req, res, next) {
  if (!userMgmtActive()) return next();  // single-user mode = effectively admin
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}
