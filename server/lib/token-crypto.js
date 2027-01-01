/**
 * token-crypto.js — At-rest encryption for OAuth tokens.
 *
 * Wraps long-lived secrets (Fitbit/Withings/Garmin access + refresh tokens)
 * so a leaked database file or backup doesn't hand out wearable-API access.
 *
 * Format on disk: `enc:v1:<base64(iv)>:<base64(ciphertext+tag)>`
 *
 * Key derivation: HKDF-SHA256 from JWT_SECRET + a fixed app-level salt. Using
 * JWT_SECRET means rotating it invalidates both sessions AND token decryption
 * — operators should expect users to re-authorize their wearables after a
 * JWT_SECRET rotation. (For independent rotation, set TOKEN_ENC_KEY explicitly.)
 *
 * Migration: lazy. Existing plaintext tokens are read transparently and
 * re-written encrypted on the next refresh / sync.
 */
import crypto from 'crypto';
import { JWT_SECRET, SESSION_SECRET } from '../middleware/auth.js';
import { legacySecrets, isWeakTokenKey } from './session-secret.js';

const PREFIX = 'enc:v1:';
const SALT   = 'nutritrace.token-crypto.v1';

let _key = null;
let _oldKeys = null;

function _derive(source) {
  // hkdfSync returns an ArrayBuffer in some Node versions: coerce to a Buffer.
  const out = crypto.hkdfSync('sha256', Buffer.from(source, 'utf8'), Buffer.from(SALT, 'utf8'), Buffer.alloc(0), 32);
  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}

// A TOKEN_ENC_KEY left at a value from the examples is one anyone can read:
// it counts as unset, and what it locked still opens (below).
const _ownTokenKey = () => (process.env.TOKEN_ENC_KEY && !isWeakTokenKey(process.env.TOKEN_ENC_KEY) ? process.env.TOKEN_ENC_KEY : null);

function _getKey() {
  if (!_key) _key = _derive(_ownTokenKey() || JWT_SECRET);
  return _key;
}

// A server that ran without a JWT_SECRET of its own locked what it stored
// with a value anyone can read. Those rows still open, and are locked with
// the server's own secret at the next start (lib/relock-stored.js) or the
// next time they are saved. Nothing is ever locked with these.
function _getOldKeys() {
  if (!_oldKeys) {
    const weakKey = process.env.TOKEN_ENC_KEY && !_ownTokenKey() ? [process.env.TOKEN_ENC_KEY] : [];
    // With a TOKEN_ENC_KEY of its own, what the session secret locked
    // before it was set still opens too.
    const fromSession = _ownTokenKey() ? [JWT_SECRET] : [];
    _oldKeys = [...new Set([...weakKey, ...fromSession, ...legacySecrets(SESSION_SECRET)])].map(_derive);
  }
  return _oldKeys;
}

/**
 * Whether what is locked now still opens after a restart. Not so when the
 * only secret is one made for this run (the data folder can't be written
 * to): nothing is locked again or sealed then, or it would be lost.
 */
export function keyLasts() {
  return !!_ownTokenKey() || SESSION_SECRET.source !== 'memory';
}

function _open(key, iv, ct, tag) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** Encrypt a plaintext string. Returns the ciphertext-with-prefix string. */
export function encrypt(plaintext) {
  if (plaintext == null) return plaintext;
  if (typeof plaintext !== 'string') plaintext = String(plaintext);
  if (plaintext.startsWith(PREFIX)) return plaintext; // already encrypted
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', _getKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + iv.toString('base64') + ':' + Buffer.concat([ct, tag]).toString('base64');
}

function _parts(value) {
  const body = value.slice(PREFIX.length);
  const idx = body.indexOf(':');
  if (idx < 0) throw new Error('malformed ciphertext');
  const iv = Buffer.from(body.slice(0, idx), 'base64');
  const blob = Buffer.from(body.slice(idx + 1), 'base64');
  return [iv, blob.subarray(0, blob.length - 16), blob.subarray(blob.length - 16)];
}

/**
 * A stored value only an old secret opens, locked again with the current
 * one; null for anything else (plain text, already current, unreadable).
 */
export function relock(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return null;
  let parts;
  try { parts = _parts(value); } catch { return null; }
  try { _open(_getKey(), ...parts); return null; } catch { /* not the current key */ }
  for (const old of _getOldKeys()) {
    let plain;
    try { plain = _open(old, ...parts); } catch { continue; }
    return encrypt(plain);
  }
  return null;
}

/**
 * Decrypt a value. Pass-through for non-encrypted strings (so plaintext-era
 * rows continue to work until they're re-saved).
 */
export function decrypt(value) {
  if (value == null || typeof value !== 'string') return value;
  if (!value.startsWith(PREFIX)) return value;
  try {
    const [iv, ct, tag] = _parts(value);
    try { return _open(_getKey(), iv, ct, tag); }
    catch (e) {
      for (const old of _getOldKeys()) { try { return _open(old, iv, ct, tag); } catch { /* the next one */ } }
      throw e;
    }
  } catch (e) {
    // If decryption fails (key rotated, corrupted row), surface null so the
    // caller treats it as "needs re-auth" rather than crashing.
    return null;
  }
}

