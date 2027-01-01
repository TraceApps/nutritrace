/**
 * Single sign-on works with issuers that don't sign ID tokens with RS256
 * (TraceApps/notetrace#47).
 *
 * Every provider row was stored with RS256 (the column default, providers
 * set up from the environment, the admin screen, restored backups), and
 * openid-client refused any other algorithm, so issuers that sign with ES256
 * (Kanidm's default) or EdDSA failed at the callback with "unexpected JWT alg
 * received, expected RS256, got: ES256". Now a stored RS256 means "RS256 when
 * the issuer offers it, else the issuer's own", and
 * OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG (or OIDC_PROVIDER_N_...) picks one. A
 * typo there is warned about at startup, and the admin API answers 400.
 *
 * The issuer here is a local stand-in on 127.0.0.1: a discovery document,
 * its keys, and ID tokens signed with them. Nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import http from 'node:http';
import crypto from 'node:crypto';
import test from 'node:test';
import { resolveIdTokenAlg, normalizeIdTokenAlg, parseIdTokenAlg } from '../server/lib/oidc-alg.js';

// Keys the stand-in issuer signs with.
const KEYS = {
  ES256: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }),
  RS256: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
  EdDSA: crypto.generateKeyPairSync('ed25519'),
};
const jwk = (alg) => ({ ...KEYS[alg].publicKey.export({ format: 'jwk' }), kid: alg, alg, use: 'sig' });
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
function sign(alg, claims) {
  const input = `${b64({ alg, kid: alg, typ: 'JWT' })}.${b64(claims)}`;
  const key = KEYS[alg].privateKey;
  const sig = alg === 'ES256' ? crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
    : alg === 'RS256' ? crypto.sign('sha256', Buffer.from(input), key)
      : crypto.sign(null, Buffer.from(input), key);
  return `${input}.${sig.toString('base64url')}`;
}

// /<name>/.well-known/openid-configuration, one issuer per name, each
// listing the algorithms in ISSUERS (undefined: the list is left out).
const ISSUERS = {
  es: ['ES256'],
  ed: ['EdDSA'],
  both: ['RS256', 'ES256'],
  pick: ['RS256', 'ES256'],
  unlisted: undefined,
  restored: ['ES256'],
  restoredrs: ['RS256'],
};
let nextIdToken = null;   // what the token endpoint answers with
const issuerServer = http.createServer((req, res) => {
  const [, name, ...rest] = req.url.split('/');
  const base = `http://127.0.0.1:${issuerServer.address().port}/${name}`;
  if (!(name in ISSUERS)) { res.writeHead(404); return res.end(); }
  res.setHeader('Content-Type', 'application/json');
  if (rest.join('/') === '.well-known/openid-configuration') {
    return res.end(JSON.stringify({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      jwks_uri: `${base}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      ...(ISSUERS[name] ? { id_token_signing_alg_values_supported: ISSUERS[name] } : {}),
    }));
  }
  if (rest.join('/') === 'token') return res.end(JSON.stringify({ access_token: 'at', token_type: 'Bearer', id_token: nextIdToken }));
  if (rest.join('/') === 'jwks') return res.end(JSON.stringify({ keys: Object.keys(KEYS).map(jwk) }));
  res.writeHead(404); res.end();
});
await new Promise((r) => issuerServer.listen(0, '127.0.0.1', r));
const issuerUrl = (name) => `http://127.0.0.1:${issuerServer.address().port}/${name}`;

// server/db.js opens DB_PATH when imported: a scratch database.
let db = null, dir = null, oidc = null, oidcEnv = null, admin = null, adminBase = null, adminToken = null;
try {
  const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
  serverRequire('better-sqlite3');
  dir = mkdtempSync(join(tmpdir(), 'oidc-alg-'));
  process.env.DB_PATH = join(dir, 'test.db');
  db = (await import('../server/db.js')).default;
  oidc = await import('../server/lib/oidc.js');
  oidcEnv = await import('../server/lib/oidc-env.js');
  // The admin API as the app mounts it, signed in as an admin with a bearer token.
  const express = serverRequire('express');
  const auth = await import('../server/middleware/auth.js');
  const { default: adminRoutes } = await import('../server/routes/oidc-admin.js');
  const app = express();
  app.use(express.json());
  app.use(auth.authenticate);
  app.use('/api/admin/oidc', adminRoutes);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  admin = app.listen(0, '127.0.0.1');
  await new Promise((r) => admin.once('listening', r));
  adminBase = `http://127.0.0.1:${admin.address().port}/api/admin/oidc`;
  const id = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('alg-admin', 'x', 'admin')").run().lastInsertRowid;
  adminToken = auth.signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
} catch { /* server packages missing or not built for this Node: those cases skip */ }
test.after(() => { issuerServer.close(); admin?.close(); try { db?.close(); } catch {} if (dir) rmSync(dir, { recursive: true, force: true }); });

const ENV_KEYS = ['ISSUER', 'CLIENT_ID', 'TOKEN_AUTH_METHOD', 'REDIRECT_URIS', 'ID_TOKEN_SIGNED_RESPONSE_ALG'];
function clearEnv() {
  for (const k of Object.keys(process.env)) if (/^OIDC_/.test(k)) delete process.env[k];
}
/** Sets up provider N from the environment the way a deployment would. */
function seedEnvProvider(n, name, alg, { unnumbered = false } = {}) {
  clearEnv();
  const p = unnumbered ? 'OIDC_' : `OIDC_PROVIDER_${n}_`;
  process.env[`${p}ISSUER`] = issuerUrl(name);
  process.env[`${p}CLIENT_ID`] = `client-${name}`;
  process.env[`${p}TOKEN_AUTH_METHOD`] = 'none';
  process.env[`${p}REDIRECT_URIS`] = 'http://127.0.0.1/cb';
  if (alg !== undefined) process.env[`${p}ID_TOKEN_SIGNED_RESPONSE_ALG`] = alg;
  oidcEnv.seedOidcFromEnv();
  clearEnv();
  return db.prepare('SELECT * FROM oidc_providers WHERE issuer_url = ? AND client_id = ?').get(issuerUrl(name), `client-${name}`);
}
/** Signs an ID token the way the issuer would, and signs in with it through the app's client. */
async function signIn(row, alg) {
  const client = await oidc.getClient(row.id);
  const now = Math.floor(Date.now() / 1000);
  nextIdToken = sign(alg, { iss: row.issuer_url, aud: row.client_id, sub: 'rig', nonce: 'n', iat: now, exp: now + 300 });
  const tokenSet = await client.callback('http://127.0.0.1/cb', { code: 'c', state: 's' }, { state: 's', nonce: 'n', code_verifier: 'v'.repeat(43) });
  assert.equal(tokenSet.claims().sub, 'rig');
  return JSON.parse(Buffer.from(tokenSet.id_token.split('.')[0], 'base64url')).alg;
}

test('the algorithm comes from the issuer unless one was chosen', () => {
  assert.equal(resolveIdTokenAlg('RS256', ['ES256']), 'ES256', 'Kanidm lists only ES256');
  assert.equal(resolveIdTokenAlg('RS256', ['EdDSA', 'ES256']), 'EdDSA', 'the first one the issuer lists');
  assert.equal(resolveIdTokenAlg('RS256', ['none', 'ES256']), 'ES256', 'never an unsigned token');
  assert.equal(resolveIdTokenAlg('RS256', ['HS256', 'ES256']), 'ES256', 'a key pair before the client secret');
  assert.equal(resolveIdTokenAlg('RS256', ['HS512', 'PS256', 'EdDSA']), 'PS256', 'the first key-pair one');
  assert.equal(resolveIdTokenAlg('RS256', ['none', 'HS256']), 'HS256', 'the client secret only when nothing else is offered');
  assert.equal(resolveIdTokenAlg('RS256', ['none']), 'RS256', 'only none offered: RS256 as before');
  assert.equal(resolveIdTokenAlg('RS256', ['RS256', 'ES256']), 'RS256', 'RS256 when offered');
  assert.equal(resolveIdTokenAlg('RS256', undefined), 'RS256', 'no list: RS256 as before');
  assert.equal(resolveIdTokenAlg(null, ['ES256']), 'ES256', 'empty stored value');
  assert.equal(resolveIdTokenAlg('auto', ['ES256']), 'ES256', 'unknown stored value');
  assert.equal(resolveIdTokenAlg('ES256', ['RS256', 'ES256']), 'ES256', 'a chosen one is kept');
  assert.equal(resolveIdTokenAlg('PS256', ['ES256']), 'PS256', 'even when the issuer does not list it');
  assert.equal(normalizeIdTokenAlg('es256'), 'ES256');
  assert.equal(normalizeIdTokenAlg(' eddsa '), 'EdDSA');
  assert.equal(normalizeIdTokenAlg('none'), null);
  assert.equal(normalizeIdTokenAlg('RS1'), null);
  assert.deepEqual(parseIdTokenAlg(''), { alg: 'RS256' });
  assert.deepEqual(parseIdTokenAlg(undefined), { alg: 'RS256' });
  assert.deepEqual(parseIdTokenAlg('es256'), { alg: 'ES256' });
  assert.match(parseIdTokenAlg('ES265').error, /"ES265" is not an ID token signing algorithm.*ES256/);
  assert.ok(parseIdTokenAlg('none').error, 'none is refused');
});

test('a provider from the environment signs in with an ES256-only issuer', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const row = seedEnvProvider(1, 'es', undefined, { unnumbered: true });
  assert.equal(row.id_token_signed_response_alg, 'RS256', 'stored as the default');
  assert.equal(await signIn(row, 'ES256'), 'ES256');
});

test('an EdDSA-only issuer signs in too', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  assert.equal(await signIn(seedEnvProvider(2, 'ed'), 'EdDSA'), 'EdDSA');
});

test('RS256 still works, and stays the choice when the issuer offers it', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const row = seedEnvProvider(3, 'both');
  assert.equal(await signIn(row, 'RS256'), 'RS256');
  await assert.rejects(signIn(row, 'ES256'), /^Error: unexpected JWT alg received, expected RS256, got: ES256$/);
  assert.equal(await signIn(seedEnvProvider(4, 'unlisted'), 'RS256'), 'RS256');
});

test('OIDC_PROVIDER_N_ID_TOKEN_SIGNED_RESPONSE_ALG is stored, updated and used', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  let row = seedEnvProvider(5, 'pick', 'es256');
  assert.equal(row.id_token_signed_response_alg, 'ES256');
  assert.equal(await signIn(row, 'ES256'), 'ES256');
  // Unset again on a later start: back to the default.
  row = seedEnvProvider(5, 'pick');
  assert.equal(row.id_token_signed_response_alg, 'RS256');
  // Not a signing algorithm: the issuer's own, with a warning.
  row = seedEnvProvider(5, 'pick', 'none');
  assert.equal(row.id_token_signed_response_alg, 'RS256');
});

test('rows from older versions and old backups sign in without a change', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const insert = (name) => db.prepare(`INSERT INTO oidc_providers (issuer_url, client_id, redirect_uris, token_endpoint_auth_method, id_token_signed_response_alg, is_active)
    VALUES (?, ?, '["http://127.0.0.1/cb"]', 'none', 'RS256', 1)`).run(issuerUrl(name), `client-${name}`).lastInsertRowid;
  const old = db.prepare('SELECT * FROM oidc_providers WHERE id = ?');
  assert.equal(await signIn(old.get(insert('restored')), 'ES256'), 'ES256');
  assert.equal(await signIn(old.get(insert('restoredrs')), 'RS256'), 'RS256');
});

const api = (method, path, body) => fetch(`${adminBase}${path}`, {
  method,
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
  body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const providerBody = (name, extra = {}) => ({
  issuer_url: issuerUrl(name), client_id: `admin-${name}-${Math.random()}`, client_secret: 's',
  redirect_uris: ['http://127.0.0.1/cb'], token_endpoint_auth_method: 'none', ...extra,
});

test('the admin API refuses an unknown algorithm with a 400 that says why', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const typo = await api('POST', '/providers', providerBody('es', { id_token_signed_response_alg: 'ES265' }));
  assert.equal(typo.status, 400);
  assert.match(typo.body.error, /id_token_signed_response_alg: "ES265" is not an ID token signing algorithm/);
  assert.equal((await api('POST', '/providers', providerBody('es', { id_token_signed_response_alg: 'none' }))).status, 400);
  // Missing fields are the admin's to fix too: 400, not a server error.
  assert.equal((await api('POST', '/providers', { client_id: 'x' })).status, 400);

  const chosen = await api('POST', '/providers', providerBody('both', { id_token_signed_response_alg: 'es256' }));
  assert.equal(chosen.status, 201);
  assert.equal(chosen.body.id_token_signed_response_alg, 'ES256');
  const unset = await api('POST', '/providers', providerBody('es'));
  assert.equal(unset.body.id_token_signed_response_alg, 'RS256');
  assert.equal(await signIn(db.prepare('SELECT * FROM oidc_providers WHERE id = ?').get(unset.body.id), 'ES256'), 'ES256');
  // The provider test shows the algorithm sign-in will expect.
  const tried = await api('POST', `/providers/${unset.body.id}/test`);
  assert.equal(tried.body.id_token_signed_response_alg, 'ES256');

  const bad = await api('PUT', `/providers/${chosen.body.id}`, { id_token_signed_response_alg: 'HS999' });
  assert.equal(bad.status, 400);
  assert.equal(db.prepare('SELECT id_token_signed_response_alg AS a FROM oidc_providers WHERE id = ?').get(chosen.body.id).a, 'ES256', 'nothing saved');
});

test('the edit form saving an older unknown value back unchanged still saves', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const made = await api('POST', '/providers', providerBody('es'));
  db.prepare("UPDATE oidc_providers SET id_token_signed_response_alg = 'auto' WHERE id = ?").run(made.body.id);
  const row = (await api('GET', '/providers')).body.providers.find((p) => p.id === made.body.id);
  const saved = await api('PUT', `/providers/${row.id}`, { ...row, display_name: 'Kanidm' });
  assert.equal(saved.status, 200);
  assert.equal(db.prepare('SELECT id_token_signed_response_alg AS a FROM oidc_providers WHERE id = ?').get(row.id).a, 'RS256');
});
