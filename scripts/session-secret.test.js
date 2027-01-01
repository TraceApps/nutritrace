/**
 * Sessions are never signed with a value anyone can read.
 *
 * The server used to fall back to a secret written in its source code when
 * JWT_SECRET was unset (the Docker image never set NODE_ENV, so the
 * production check never ran), and the docs' examples carried placeholders.
 * With either, anyone could sign themselves an administrator's session.
 * Now a server without a JWT_SECRET of its own makes one, next to the
 * database, and what it had locked with the old value still opens.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, statSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { resolveSessionSecret, legacySecrets, WEAK_SECRETS, isWeakSecret, isWeakRecoveryToken, isWeakTokenKey, secretFilePath } from '../server/lib/session-secret.js';

const OLD_DEFAULT = 'nutritrace-dev-secret-change-in-production';
const scratch = (t) => { const d = mkdtempSync(join(tmpdir(), 'session-secret-')); t.after(() => { try { chmodSync(d, 0o700); } catch {} rmSync(d, { recursive: true, force: true }); }); return d; };
const inDir = (dir, fn) => { const before = process.env.DB_PATH; process.env.DB_PATH = join(dir, 'app.db'); try { return fn(); } finally { if (before === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = before; } };

test('a JWT_SECRET of your own is used as it is, and no file is made', (t) => {
  const dir = scratch(t);
  inDir(dir, () => {
    const r = resolveSessionSecret({ JWT_SECRET: 'my-own-long-secret-value-0123456789' });
    assert.deepEqual({ secret: r.secret, source: r.source, replaced: r.replaced }, { secret: 'my-own-long-secret-value-0123456789', source: 'env', replaced: null });
    assert.ok(!existsSync(secretFilePath()));
  });
});

test('unset or empty: the server makes its own, once, next to the database, for itself only', (t) => {
  const dir = scratch(t);
  inDir(dir, () => {
    for (const env of [{}, { JWT_SECRET: '' }, { JWT_SECRET: '   ' }]) {
      const r = resolveSessionSecret(env);
      assert.equal(r.source, 'file');
      assert.equal(r.file, join(dir, 'session-secret.key'));
      assert.ok(r.secret.length >= 64);
      assert.ok(!WEAK_SECRETS.includes(r.secret));
      assert.equal(readFileSync(r.file, 'utf8').trim(), r.secret, 'the same one every time');
    }
    assert.equal(statSync(secretFilePath()).mode & 0o777, 0o600);
  });
  const other = scratch(t);
  assert.notEqual(inDir(other, () => resolveSessionSecret({}).secret), inDir(dir, () => resolveSessionSecret({}).secret), 'every server has a different one');
});

test('the old built-in value and the docs\' placeholders count as unset', (t) => {
  const dir = scratch(t);
  inDir(dir, () => {
    // Every value the docs, examples and source ever showed, and the ways a
    // compose file or a person can dress one up: quotes kept, letter case, spaces.
    const dressed = [` ${OLD_DEFAULT} `, '"change-me-to-a-long-random-string"', "'change-me-to-a-long-random-string'", 'Change-Me-To-A-Long-Random-String', '" dev-secret "'];
    for (const weak of [...WEAK_SECRETS, ...dressed]) {
      const r = resolveSessionSecret({ JWT_SECRET: weak });
      assert.equal(r.source, 'file', weak);
      assert.equal(r.replaced, weak, 'kept as it was used, so what it locked still opens');
      assert.ok(!isWeakSecret(r.secret));
    }
    for (const listed of [OLD_DEFAULT, 'change-me-to-a-long-random-string', 'change-me-to-a-long-random-secret', 'change-me-to-a-random-string', 'your-long-random-secret', 'change_this_to_a_long_random_string', 'paste-openssl-rand-base64-48-output-here', 'dev-secret']) {
      assert.ok(WEAK_SECRETS.includes(listed), listed);
    }
    assert.equal(WEAK_SECRETS[0], OLD_DEFAULT);
    assert.equal(isWeakSecret('my-own-long-secret-value-0123456789'), false);
  });
});

test('a data folder that can\'t be written to: a secret for this run, never the old value', (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes anywhere');
  const dir = scratch(t);
  chmodSync(dir, 0o500);
  inDir(dir, () => {
    const a = resolveSessionSecret({}); const b = resolveSessionSecret({});
    assert.equal(a.source, 'memory');
    assert.ok(a.secret.length >= 64 && a.secret !== b.secret);
    assert.ok(!WEAK_SECRETS.includes(a.secret));
  });
});

test('a damaged key file is made again, not swapped for a secret that lasts one run', (t) => {
  const dir = scratch(t);
  inDir(dir, () => {
    for (const damaged of ['', 'short\n']) {
      writeFileSync(join(dir, 'session-secret.key'), damaged);
      const r = resolveSessionSecret({});
      assert.equal(r.source, 'file');
      assert.ok(r.secret.length >= 64);
      assert.equal(readFileSync(r.file, 'utf8').trim(), r.secret);
      assert.equal(resolveSessionSecret({}).secret, r.secret, 'the same one at the next start');
    }
  });
});

test('what was locked before still opens: the public values, and the key file once a JWT_SECRET is set', (t) => {
  const dir = scratch(t);
  inDir(dir, () => {
    const own = resolveSessionSecret({});
    assert.deepEqual(legacySecrets(own), [...WEAK_SECRETS]);
    const placeholder = resolveSessionSecret({ JWT_SECRET: '"change-me-to-a-long-random-string"' });
    assert.deepEqual(legacySecrets(placeholder), ['"change-me-to-a-long-random-string"', ...WEAK_SECRETS]);
    const later = resolveSessionSecret({ JWT_SECRET: 'my-own-long-secret-value-0123456789' });
    assert.deepEqual(legacySecrets(later), [...WEAK_SECRETS, own.secret]);
    assert.ok(!legacySecrets(later).includes(later.secret));
  });
});

// What a server on a public value stored: AES-256-GCM, key from HKDF(that value).
const SALT = 'nutritrace.token-crypto.v1';
const keyFrom = (secret) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.from(SALT), Buffer.alloc(0), 32));
function lockWith(secret, text) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  return 'enc:v1:' + iv.toString('base64') + ':' + Buffer.concat([c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}
function opensWith(secret, value) {
  const [iv, blob] = value.slice('enc:v1:'.length).split(':').map((x) => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', keyFrom(secret), iv); d.setAuthTag(blob.subarray(blob.length - 16));
  try { return Buffer.concat([d.update(blob.subarray(0, blob.length - 16)), d.final()]).toString('utf8'); } catch { return null; }
}

// The real middleware and token-crypto, each in a process of its own (they
// read the secret once, when loaded).
const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
let built = true; try { serverRequire('better-sqlite3'); } catch { built = false; }
function run(dir, env, body) {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', DB_PATH: join(dir, 'app.db'), ...env },
  });
  assert.equal(out.status, 0, out.stderr);
  return { json: JSON.parse(out.stdout.trim().split('\n').pop()), stderr: out.stderr };
}
const PROBE = `
  import jwt from './server/node_modules/jsonwebtoken/index.js';
  const auth = await import('./server/middleware/auth.js');
  const db = (await import('./server/db.js')).default;
  const id = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('sam', 'x', 'admin')").run().lastInsertRowid;
  const who = (token) => { const req = { headers: { authorization: 'Bearer ' + token }, cookies: {} }; auth.authenticate(req, {}, () => {}); return req.user ? req.user.role : null; };
  const forged = (secret) => who(jwt.sign({ id, username: 'sam', role: 'admin', csrf: 'x', sv: 0 }, secret));
  console.log(JSON.stringify({
    real: who(auth.signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id))),
    forged: ${JSON.stringify(WEAK_SECRETS)}.map(forged),
    source: auth.SESSION_SECRET.source,
  }));`;

test('a session signed with a public value opens nothing, whatever JWT_SECRET is', (t) => {
  if (!built) return t.skip('better-sqlite3 is not built for this Node');
  for (const env of [{}, { JWT_SECRET: '' }, { JWT_SECRET: OLD_DEFAULT }, { JWT_SECRET: 'change-me-to-a-long-random-string' }, { JWT_SECRET: 'your-long-random-secret' }, { JWT_SECRET: '"change_this_to_a_long_random_string"' }, { JWT_SECRET: 'my-own-long-secret-value-0123456789' }]) {
    const { json, stderr } = run(scratch(t), env, PROBE);
    assert.equal(json.real, 'admin', 'the server\'s own sessions work');
    assert.deepEqual(json.forged, WEAK_SECRETS.map(() => null), `forged sessions refused with ${JSON.stringify(env)}`);
    assert.equal(json.source, env.JWT_SECRET?.startsWith('my-own') ? 'env' : 'file');
    if (json.source === 'file') assert.match(stderr, /JWT_SECRET is not set: sessions are signed with this server's own secret/);
    if (env.JWT_SECRET && json.source === 'file') assert.match(stderr, /a value from the examples, which anyone can read/);
    assert.doesNotMatch(stderr, /insecure dev default/);
  }
});

test('sessions survive a restart, and a stored secret locked with the old value still opens', (t) => {
  if (!built) return t.skip('better-sqlite3 is not built for this Node');
  const dir = scratch(t);
  // What a server on the old built-in value stored: AES-256-GCM, key from HKDF(old value).
  const key = keyFrom(OLD_DEFAULT);
  const old = lockWith(OLD_DEFAULT, 'provider-client-secret');
  const body = (extra) => `
    const auth = await import('./server/middleware/auth.js');
    const tc = await import('./server/lib/token-crypto.js');
    const db = (await import('./server/db.js')).default;
    let row = db.prepare("SELECT * FROM users WHERE username = 'kim'").get();
    if (!row) { db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('kim', 'x', 'user')").run(); row = db.prepare("SELECT * FROM users WHERE username = 'kim'").get(); }
    const check = (token) => { const req = { headers: { authorization: 'Bearer ' + token }, cookies: {} }; auth.authenticate(req, {}, () => {}); return !!req.user; };
    const fresh = tc.encrypt('new-value');
    console.log(JSON.stringify({ token: auth.signToken(row), old: tc.decrypt(${JSON.stringify(old)}), fresh, back: tc.decrypt(fresh), ${extra} }));`;
  const first = run(dir, {}, body('earlier: null')).json;
  assert.equal(first.old, 'provider-client-secret', 'locked with the old value: still opens');
  assert.equal(first.back, 'new-value');
  const second = run(dir, {}, body(`earlier: check(${JSON.stringify(first.token)}), freshBack: tc.decrypt(${JSON.stringify(first.fresh)})`)).json;
  assert.equal(second.earlier, true, 'a session from before the restart still works');
  assert.equal(second.freshBack, 'new-value', 'and so does what was locked before it');
  // New values are locked with the server's own secret, not the old one.
  const [ivB, blobB] = first.fresh.slice('enc:v1:'.length).split(':').map((x) => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, ivB); d.setAuthTag(blobB.subarray(blobB.length - 16));
  assert.throws(() => Buffer.concat([d.update(blobB.subarray(0, blobB.length - 16)), d.final()]));
  // Given a JWT_SECRET of its own later: both earlier kinds still open.
  const third = run(dir, { JWT_SECRET: 'my-own-long-secret-value-0123456789' }, body(`freshBack: tc.decrypt(${JSON.stringify(first.fresh)})`)).json;
  assert.equal(third.old, 'provider-client-secret');
  assert.equal(third.freshBack, 'new-value');
});

test('stored values a public secret locked are locked again with the server\'s own, in every env a server moves through', (t) => {
  if (!built) return t.skip('better-sqlite3 is not built for this Node');
  const PLACEHOLDER = 'change-me-to-a-long-random-string';
  const body = (values) => `
    await import('./server/middleware/auth.js');
    const tc = await import('./server/lib/token-crypto.js');
    const db = (await import('./server/db.js')).default;
    const { relockStored } = await import('./server/lib/relock-stored.js');
    db.exec('CREATE TABLE IF NOT EXISTS probe_tokens (id INTEGER PRIMARY KEY, plain TEXT, token TEXT, as_json TEXT)');
    const values = ${JSON.stringify(values)};
    if (values) db.prepare('INSERT INTO probe_tokens (plain, token, as_json) VALUES (?, ?, ?)').run('enc:not really', values.token, JSON.stringify(values.as_json));
    const opened = () => db.prepare('SELECT * FROM probe_tokens ORDER BY id').all().map((r) => [tc.decrypt(r.token), tc.decrypt(JSON.parse(r.as_json)), r.plain]);
    const before = opened();
    const n = relockStored(db);
    console.log(JSON.stringify({ before, n, again: relockStored(db), after: opened(), rows: db.prepare('SELECT * FROM probe_tokens ORDER BY id').all() }));`;
  // A server that ran on the docs' placeholder, then was given a real JWT_SECRET.
  const dir = scratch(t);
  const out = run(dir, { JWT_SECRET: 'my-own-long-secret-value-0123456789' }, body({ token: lockWith(PLACEHOLDER, 'wearable-token'), as_json: lockWith(OLD_DEFAULT, 'ai-key') })).json;
  assert.deepEqual(out.before, [['wearable-token', 'ai-key', 'enc:not really']], 'they open before anything is changed');
  assert.equal(out.n, 2);
  assert.equal(out.again, 0, 'nothing left to do the second time');
  assert.deepEqual(out.after, out.before);
  const row = out.rows[0];
  for (const weak of WEAK_SECRETS) {
    assert.equal(opensWith(weak, row.token), null, `no longer opens with ${weak}`);
    assert.equal(opensWith(weak, JSON.parse(row.as_json)), null);
  }
  assert.equal(opensWith('my-own-long-secret-value-0123456789', row.token), 'wearable-token');
  assert.equal(row.plain, 'enc:not really', 'other text is left alone');
  // A server with no JWT_SECRET: its own key file.
  const dir2 = scratch(t);
  const out2 = run(dir2, {}, body({ token: lockWith(OLD_DEFAULT, 'wearable-token'), as_json: lockWith('your-long-random-secret', 'ai-key') })).json;
  assert.equal(out2.n, 2);
  assert.deepEqual(out2.after, [['wearable-token', 'ai-key', 'enc:not really']]);
  for (const weak of WEAK_SECRETS) assert.equal(opensWith(weak, out2.rows[0].token), null);
  // The next start, now with a JWT_SECRET: what the key file locked moves to it too.
  const out3 = run(dir2, { JWT_SECRET: 'my-own-long-secret-value-0123456789' }, body(null)).json;
  assert.equal(out3.n, 2);
  assert.equal(opensWith('my-own-long-secret-value-0123456789', out3.rows[0].token), 'wearable-token');
  // With TOKEN_ENC_KEY set, stored values never depended on JWT_SECRET: untouched.
  const dir3 = scratch(t);
  const out4 = run(dir3, { TOKEN_ENC_KEY: 'a-separate-long-enough-token-key-012345' }, body({ token: lockWith('a-separate-long-enough-token-key-012345', 'wearable-token'), as_json: lockWith('a-separate-long-enough-token-key-012345', 'ai-key') })).json;
  assert.equal(out4.n, 0);
  assert.deepEqual(out4.after, [['wearable-token', 'ai-key', 'enc:not really']]);
});

test('a secret that lasts one run locks nothing again; a TOKEN_ENC_KEY set later still opens what the session secret locked', (t) => {
  if (!built) return t.skip('better-sqlite3 is not built for this Node');
  const OWN = 'my-own-long-secret-value-0123456789';
  const body = (value) => `
    const auth = await import('./server/middleware/auth.js');
    const tc = await import('./server/lib/token-crypto.js');
    const db = (await import('./server/db.js')).default;
    const { relockStored } = await import('./server/lib/relock-stored.js');
    const { sealStoredSecrets } = await import('./server/lib/secret-settings.js');
    db.exec('CREATE TABLE IF NOT EXISTS probe_tokens (id TEXT PRIMARY KEY, token TEXT)');
    db.prepare('INSERT INTO probe_tokens (id, token) VALUES (?, ?)').run(${JSON.stringify(value)}, ${JSON.stringify(value)});
    const n = relockStored(db);
    const row = db.prepare('SELECT * FROM probe_tokens').get();
    console.log(JSON.stringify({ source: auth.SESSION_SECRET.source, lasts: tc.keyLasts(), n, sealed: sealStoredSecrets(db), row, opened: tc.decrypt(row.token) }));`;
  // The key file can't be read (a folder sits where it should be): a secret for this run.
  const dir = scratch(t);
  mkdirSync(join(dir, 'session-secret.key'));
  const old = lockWith(OLD_DEFAULT, 'wearable-token');
  const mem = run(dir, {}, body(old));
  assert.equal(mem.json.source, 'memory');
  assert.equal(mem.json.lasts, false);
  assert.equal(mem.json.n, 0, 'nothing locked again');
  assert.equal(mem.json.row.token, old, 'left exactly as it was');
  assert.equal(mem.json.opened, 'wearable-token', 'and it still opens');
  assert.match(mem.stderr, /saved meanwhile won't open after it/);
  // A TOKEN_ENC_KEY of its own, set after the session secret had locked things.
  const dir2 = scratch(t);
  const bySession = lockWith(OWN, 'provider-client-secret');
  const later = run(dir2, { JWT_SECRET: OWN, TOKEN_ENC_KEY: 'a-separate-long-enough-token-key-012345' }, body(bySession));
  assert.equal(later.json.opened, 'provider-client-secret');
  assert.equal(later.json.n, 1);
  assert.equal(opensWith('a-separate-long-enough-token-key-012345', later.json.row.token), 'provider-client-secret');
  assert.equal(later.json.row.id, bySession, 'a key column is never rewritten');
});

test('a RECOVERY_TOKEN from the examples opens nothing: Locked Out? is off until you set your own', (t) => {
  for (const shown of ['my-secret-recovery-phrase', 'one-more-random-string', '"one-more-random-string"', 'One-More-Random-String']) assert.ok(isWeakRecoveryToken(shown), shown);
  assert.equal(isWeakRecoveryToken('an-own-recovery-token-0123456789'), false);
  assert.equal(isWeakRecoveryToken(undefined), false);
  if (!built) return t.skip('better-sqlite3 is not built for this Node');
  const body = (typed) => `
    await import('./server/middleware/auth.js');
    const { checkRecoveryToken } = await import('./server/lib/two-step.js');
    console.log(JSON.stringify({ check: checkRecoveryToken(${JSON.stringify(typed)}) }));`;
  for (const shown of ['my-secret-recovery-phrase', 'one-more-random-string']) {
    const out = run(scratch(t), { JWT_SECRET: 'my-own-long-secret-value-0123456789', RECOVERY_TOKEN: shown }, body(shown));
    assert.equal(out.json.check, 'unset', `${shown}: typed exactly, still refused`);
    assert.match(out.stderr, /RECOVERY_TOKEN is set to a value from the examples/);
  }
  const own = run(scratch(t), { JWT_SECRET: 'my-own-long-secret-value-0123456789', RECOVERY_TOKEN: 'an-own-recovery-token-0123456789' }, body('an-own-recovery-token-0123456789'));
  assert.equal(own.json.check, 'ok');
  assert.doesNotMatch(own.stderr, /RECOVERY_TOKEN is set to a value from the examples/);
});

test('a TOKEN_ENC_KEY from the examples is not used: what it locked opens, and moves to the server\'s own secret', (t) => {
  for (const shown of ['change-me-to-a-long-random-key', 'paste-another-openssl-rand-base64-48-here']) assert.ok(isWeakTokenKey(shown), shown);
  assert.equal(isWeakTokenKey('a-separate-long-enough-token-key-012345'), false);
  if (!built) return t.skip('better-sqlite3 is not built for this Node');
  const SHOWN = 'paste-another-openssl-rand-base64-48-here';
  const OWN = 'my-own-long-secret-value-0123456789';
  const old = lockWith(SHOWN, 'provider-client-secret');
  const out = run(scratch(t), { JWT_SECRET: OWN, TOKEN_ENC_KEY: SHOWN }, `
    await import('./server/middleware/auth.js');
    const tc = await import('./server/lib/token-crypto.js');
    const db = (await import('./server/db.js')).default;
    const { relockStored } = await import('./server/lib/relock-stored.js');
    db.exec('CREATE TABLE probe_tokens (id INTEGER PRIMARY KEY, token TEXT)');
    db.prepare('INSERT INTO probe_tokens (token) VALUES (?)').run(${JSON.stringify(old)});
    const before = tc.decrypt(${JSON.stringify(old)});
    const n = relockStored(db);
    const row = db.prepare('SELECT token FROM probe_tokens').get().token;
    console.log(JSON.stringify({ before, n, row, after: tc.decrypt(row), fresh: tc.encrypt('new-value') }));`);
  assert.equal(out.json.before, 'provider-client-secret');
  assert.equal(out.json.n, 1);
  assert.equal(out.json.after, 'provider-client-secret');
  assert.equal(opensWith(SHOWN, out.json.row), null, 'no longer opens with the example value');
  assert.equal(opensWith(OWN, out.json.row), 'provider-client-secret');
  assert.equal(opensWith(SHOWN, out.json.fresh), null, 'new values never use it');
  assert.match(out.stderr, /TOKEN_ENC_KEY is set to a value from the examples/);
});

test('production still refuses to start without a JWT_SECRET', (t) => {
  if (!built) return t.skip('better-sqlite3 is not built for this Node');
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server/middleware/auth.js'); console.log('started')"], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'production', DB_PATH: join(scratch(t), 'app.db') },
  });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /JWT_SECRET is required in production/);
  assert.doesNotMatch(out.stdout, /started/);
});
