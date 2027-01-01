/**
 * session-secret.js: the secret sessions are signed with.
 *
 * Where it comes from, first found wins:
 *   1. JWT_SECRET (or JWT_SECRET_FILE, read by docker-entrypoint.sh).
 *   2. session-secret.key next to the database (DB_PATH's folder): made once,
 *      at random, the first time the server starts without a JWT_SECRET,
 *      readable by the server only. It is on the same volume as the
 *      database, so it survives restarts and updates.
 *   3. If that folder can't be written to: a random secret for this run
 *      only. Everyone signs in again after a restart, and the log says so.
 *
 * Never a fixed value. Older versions fell back to one written in the source
 * code whenever JWT_SECRET was unset, and the examples in the docs carried
 * placeholders people could leave in: anyone can sign a session with a secret
 * they can read. Those values (WEAK_SECRETS) now count as unset. A server
 * that ran on one signs everyone out once, when it moves to its own secret.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Values that were public: the old built-in fallback first, then every
 * placeholder the docs and examples ever showed.
 */
export const WEAK_SECRETS = Object.freeze([
  'nutritrace-dev-secret-change-in-production',
  'change-me-to-a-long-random-string',
  'change-me-to-a-long-random-secret',
  'change-me-to-a-random-string',
  'paste-openssl-rand-base64-48-output-here',
  'your-long-random-secret',
  'change_this_to_a_long_random_string',
  'dev-secret',
]);

/**
 * The same for the other secrets the examples showed a value for. A public
 * RECOVERY_TOKEN would let anyone use Locked Out? on the sign-in page; a
 * public TOKEN_ENC_KEY locks stored keys with a value anyone can read.
 */
export const WEAK_RECOVERY_TOKENS = Object.freeze(['my-secret-recovery-phrase', 'one-more-random-string']);
export const WEAK_TOKEN_KEYS = Object.freeze(['change-me-to-a-long-random-key', 'paste-another-openssl-rand-base64-48-here']);

// Quotes kept by a compose file and letter case don't hide a listed value.
function _listed(list, value) {
  if (typeof value !== 'string') return false;
  const bare = value.trim().replace(/^(["'])(.*)\1$/, '$2').trim().toLowerCase();
  return list.includes(bare);
}
/** Whether a JWT_SECRET is one of the public values. */
export const isWeakSecret = (value) => _listed(WEAK_SECRETS, value);
/** Whether a RECOVERY_TOKEN is one of the examples' values. */
export const isWeakRecoveryToken = (value) => _listed(WEAK_RECOVERY_TOKENS, value);
/** Whether a TOKEN_ENC_KEY is one of the examples' values. */
export const isWeakTokenKey = (value) => _listed(WEAK_TOKEN_KEYS, value);

export function secretFilePath() {
  const dbPath = process.env.DB_PATH || './nutritrace.db';
  return path.join(path.dirname(path.resolve(dbPath)), 'session-secret.key');
}

function _readFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return text.length >= 32 ? text : null;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * { secret, source, replaced }: source is 'env', 'file' or 'memory';
 * replaced is the public value JWT_SECRET held, when it held one.
 */
export function resolveSessionSecret(env = process.env) {
  const given = typeof env.JWT_SECRET === 'string' ? env.JWT_SECRET.trim() : '';
  const weak = isWeakSecret(given);
  if (given && !weak) return { secret: env.JWT_SECRET, source: 'env', replaced: null };
  // As it was used, so what it locked still opens.
  const replaced = weak ? env.JWT_SECRET : null;
  const file = secretFilePath();
  try {
    let secret = _readFile(file);
    if (!secret) {
      const made = crypto.randomBytes(48).toString('base64url');
      try {
        // 'wx': two servers starting at once can't both write one.
        fs.writeFileSync(file, made + '\n', { mode: 0o600, flag: 'wx' });
        secret = made;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // Another server is writing it right now, or it is damaged (empty,
        // cut short): look once more, then make it again. Left as it was,
        // every start would use a secret that lasts for that run only.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
        secret = _readFile(file);
        if (!secret) { fs.writeFileSync(file, made + '\n', { mode: 0o600 }); secret = made; }
      }
    }
    if (secret) return { secret, source: 'file', replaced, file };
  } catch { /* a folder that can't be written to: below */ }
  return { secret: crypto.randomBytes(48).toString('base64url'), source: 'memory', replaced, file };
}

/**
 * Secrets this server may have locked stored values with before the one it
 * uses now (lib/token-crypto.js reads with them, and never writes with
 * them): every public value, for a server that ran without a JWT_SECRET of
 * its own or on a placeholder, and the key file, for one that was given a
 * JWT_SECRET later.
 */
export function legacySecrets(resolved) {
  let fromFile = null;
  try { fromFile = _readFile(secretFilePath()); } catch { /* unreadable: none */ }
  return [...new Set([resolved.replaced, ...WEAK_SECRETS, fromFile].filter((v) => v && v !== resolved.secret))];
}
