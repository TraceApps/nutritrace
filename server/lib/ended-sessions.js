/**
 * ended-sessions.js: Sign Out ends that one session at the server.
 *
 * A session is a signed token that lasts up to a year, so on its own it
 * can't be taken back: Sign Out dropped it from the device, and a copy made
 * before that went on working until it ran out. Sign Out now lists the
 * session here, and the sign-in check (middleware/auth.js) refuses a listed
 * one on every request, cookie, header or image address alike.
 *
 * This is one session; lib/session-version.js ends all of an account's at
 * once (a password change, Sign Out Everywhere). API tokens and MCP tokens
 * are separate credentials with their own Revoke: this never touches them.
 *
 * What is kept is a fingerprint (SHA-256) of the part of the token its
 * signature covers, never the token, and only until the session would have
 * run out anyway: rows past that go with the next Sign Out (no timer).
 * Throwaway, so it is in no backup: a restore leaves the list as it is.
 *
 * No settings and no app name: the same file serves every Trace app.
 */
import crypto from 'crypto';
import db from '../db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS ended_sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  )
`);

// A session made with no end stays listed for good.
const NEVER = Number.MAX_SAFE_INTEGER;

const _add = db.prepare('INSERT OR IGNORE INTO ended_sessions (token_hash, expires_at) VALUES (?, ?)');
const _has = db.prepare('SELECT 1 FROM ended_sessions WHERE token_hash = ?');
const _prune = db.prepare('DELETE FROM ended_sessions WHERE expires_at < ?');

// header.payload is what the signature covers: the same session is the
// same fingerprint however its last part is written.
function _hash(token) {
  const signed = token.split('.').slice(0, 2).join('.');
  return crypto.createHash('sha256').update(signed).digest('hex');
}

/**
 * Ends the session: `token` as it was sent, `payload` its verified claims
 * (for `exp`, in seconds). Only call it with a token whose signature has
 * been checked, so nobody else can fill the list.
 */
export function endSession(token, payload) {
  if (typeof token !== 'string' || !token) return false;
  const now = Math.floor(Date.now() / 1000);
  _prune.run(now);
  const exp = Number.isFinite(payload?.exp) ? Math.floor(payload.exp) : NEVER;
  if (exp < now) return false; // run out already: nothing to end
  _add.run(_hash(token), exp);
  return true;
}

/** Was this session signed out? One lookup by primary key. */
export function sessionEnded(token) {
  return typeof token === 'string' && !!token && _has.get(_hash(token)) != null;
}
