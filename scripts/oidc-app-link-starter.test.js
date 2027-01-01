/**
 * The link back to the app is offered again only to the browser that started
 * the sign-in.
 *
 * Since the callback offers the app's link a second time (oidc-app-link.js),
 * knowing a sign-in's state was enough to be shown its single-use code.
 * Someone who starts a sign-in from the app's address knows the state and
 * holds the secret the code is swapped with, so if another person opened the
 * provider's address from that sign-in, the starter could load the callback
 * again and take that person's session.
 *
 * Runs the real routes against a stand-in issuer. The same file in every
 * Trace app.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import http from 'node:http';
import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

const KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
function idToken(claims) {
  const input = `${b64({ alg: 'RS256', kid: 'k', typ: 'JWT' })}.${b64(claims)}`;
  return `${input}.${crypto.sign('sha256', Buffer.from(input), KEY.privateKey).toString('base64url')}`;
}
let nextIdToken = null;
const issuer = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${issuer.address().port}`;
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/.well-known/openid-configuration') {
    return res.end(JSON.stringify({
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks`,
      response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
    }));
  }
  if (req.url === '/token') return res.end(JSON.stringify({ access_token: 'at', token_type: 'Bearer', id_token: nextIdToken }));
  if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [{ ...KEY.publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }] }));
  res.writeHead(404); res.end();
});
await new Promise((r) => issuer.listen(0, '127.0.0.1', r));
const issuerUrl = `http://127.0.0.1:${issuer.address().port}`;

let db = null, dir = null, app = null, base = null, providerId = null;
const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
// Only a missing or unbuilt better-sqlite3 skips the cases; anything else going wrong fails them.
let built = true; try { serverRequire('better-sqlite3'); } catch { built = false; }
if (built) {
  dir = mkdtempSync(join(tmpdir(), 'oidc-starter-'));
  process.env.DB_PATH = join(dir, 'test.db');
  process.env.INSECURE_COOKIES = '1';
  db = (await import('../server/db.js')).default;
  const express = serverRequire('express');
  const cookieParser = serverRequire('cookie-parser');
  const auth = await import('../server/middleware/auth.js');
  const { default: routes } = await import('../server/routes/oidc.js');
  const server = express();
  server.use(express.json());
  server.use(cookieParser());
  server.use(auth.authenticate);
  server.use('/api/auth/oidc', routes);
  server.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  app = server.listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  base = `http://127.0.0.1:${app.address().port}`;
  for (const k of Object.keys(process.env)) if (/^OIDC_/.test(k)) delete process.env[k];
  Object.assign(process.env, {
    OIDC_PROVIDER_1_ISSUER: issuerUrl, OIDC_PROVIDER_1_CLIENT_ID: 'app', OIDC_PROVIDER_1_TOKEN_AUTH_METHOD: 'none',
    OIDC_PROVIDER_1_REDIRECT_URIS: `${base}/api/auth/oidc/callback`, OIDC_PROVIDER_1_AUTO_REGISTER: '1',
  });
  (await import('../server/lib/oidc-env.js')).seedOidcFromEnv();
  for (const k of Object.keys(process.env)) if (/^OIDC_/.test(k)) delete process.env[k];
  providerId = db.prepare('SELECT id FROM oidc_providers WHERE issuer_url = ?').get(issuerUrl).id;
}
test.after(() => { issuer.close(); app?.close(); try { db?.close(); } catch {} if (dir) rmSync(dir, { recursive: true, force: true }); });

/** A browser as far as these routes can tell: it keeps the cookies it is given. */
function browser({ https = false } = {}) {
  const jar = new Map(); const attrs = new Map();
  return {
    jar, attrs,
    async get(url) {
      // `https`: as a proxy in front of the server says when the page was opened over HTTPS.
      const headers = { ...(https ? { 'X-Forwarded-Proto': 'https' } : {}), ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) };
      const res = await fetch(url, { redirect: 'manual', headers });
      for (const c of res.headers.getSetCookie()) {
        attrs.set(c.slice(0, c.indexOf('=')), c);
        const [pair] = c.split(';'); const i = pair.indexOf('=');
        if (/max-age=0|expires=thu, 01 jan 1970/i.test(c)) jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
      return { status: res.status, location: res.headers.get('location'), body: await res.text() };
    },
  };
}
const appSecret = () => { const verifier = crypto.randomBytes(32).toString('base64url'); return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }; };

/** Starts a sign-in the way the Android app does; answers with the provider's address and its state. */
async function start(who, challenge) {
  const r = await who.get(`${base}/api/auth/oidc/login/${providerId}?mobile=1&app_challenge=${challenge}`);
  assert.equal(r.status, 302);
  const to = new URL(r.location);
  return { state: to.searchParams.get('state'), nonce: to.searchParams.get('nonce') };
}
/** The provider signs `sub` in and sends the browser back to the callback. */
async function finish(who, { state, nonce }, sub) {
  const now = Math.floor(Date.now() / 1000);
  nextIdToken = idToken({ iss: issuerUrl, aud: 'app', sub, nonce, email: `${sub}@example.com`, email_verified: true, preferred_username: sub, iat: now, exp: now + 300 });
  return who.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(state)}`);
}
const handoff = async (code, verifier) => {
  const r = await fetch(`${base}/api/auth/oidc/handoff`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, verifier }) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const codeIn = (text) => /oidc-callback\/\?code=([A-Za-z0-9_-]+)/.exec(text || '')?.[1] || null;

test('the browser that started a sign-in is offered its link again (Brave, #364)', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const phone = browser(); const secret = appSecret();
  const s = await start(phone, secret.challenge);
  const first = await finish(phone, s, 'sam');
  assert.equal(first.status, 302);
  assert.ok(codeIn(first.location), 'the first load redirects to the app with a code');
  const again = await phone.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(s.state)}`);
  assert.equal(again.status, 200);
  assert.equal(codeIn(again.body), codeIn(first.location), 'the second load shows the same link as a button');
  const swapped = await handoff(codeIn(again.body), secret.verifier);
  assert.equal(swapped.status, 200);
  assert.ok(swapped.body.token);
});

test('someone else who knows the state is not shown the link, and gets no session', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  // The starter begins a sign-in and keeps the secret; another person opens
  // the provider's address from it and signs in as themselves.
  const starter = browser(); const secret = appSecret();
  const s = await start(starter, secret.challenge);
  const other = browser();
  const first = await finish(other, s, 'kim');
  assert.equal(first.status, 302);
  // The starter loads the callback again: with the cookies it was given at
  // the start, and with none at all.
  for (const who of [starter, browser()]) {
    const again = await who.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(s.state)}`);
    assert.equal(again.status, 400, 'no page with the link');
    assert.equal(codeIn(again.body), null);
    assert.match(again.body, /Invalid or expired state/);
  }
  // Nor does the other person's own second load show it: their browser never started it.
  const theirs = await other.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(s.state)}`);
  assert.equal(theirs.status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'kim'").get().n, 1, 'the sign-in itself went through for its own browser');
});

test('a cookie copied under another sign-in\'s name does not open it', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const a = browser(); const b = browser();
  const sa = await start(a, appSecret().challenge);
  const sb = await start(b, appSecret().challenge);
  await finish(b, sb, 'alex');
  // a's cookie value under b's cookie name
  const [nameA, valueA] = [...a.jar][0]; const [nameB] = [...b.jar][0];
  assert.notEqual(nameA, nameB, 'each sign-in has a cookie of its own');
  const thief = browser(); thief.jar.set(nameB, valueA);
  const again = await thief.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(sb.state)}`);
  assert.equal(again.status, 400);
  void sa;
});

test('two sign-ins started in one browser both keep their link', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const phone = browser();
  const s1 = await start(phone, appSecret().challenge);
  const s2 = await start(phone, appSecret().challenge);
  const f1 = await finish(phone, s1, 'jordan');
  const f2 = await finish(phone, s2, 'jordan');
  for (const [s, f] of [[s1, f1], [s2, f2]]) {
    const again = await phone.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(s.state)}`);
    assert.equal(again.status, 200);
    assert.equal(codeIn(again.body), codeIn(f.location));
  }
});

test('over HTTPS the cookie has a name no other site can plant, even where plain HTTP is allowed', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const phone = browser({ https: true }); const secret = appSecret();
  const s = await start(phone, secret.challenge);
  const [name] = [...phone.jar][0];
  assert.match(name, /^__Host-oidc_start_[A-Za-z0-9_-]{16}$/);
  assert.match(phone.attrs.get(name), /; Secure/i);
  assert.match(phone.attrs.get(name), /; Path=\//i);
  assert.doesNotMatch(phone.attrs.get(name), /; Domain=/i);
  const first = await finish(phone, s, 'sam');
  const again = await phone.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(s.state)}`);
  assert.equal(again.status, 200);
  assert.equal(codeIn(again.body), codeIn(first.location));

  // The starter knows their own cookie's value, and plants it in another
  // person's browser under the plain name (all a neighboring site can set).
  // That person's sign-in keeps nothing, so the starter is shown nothing.
  const starter = browser({ https: true });
  const s2 = await start(starter, appSecret().challenge);
  const [hostName, value] = [...starter.jar][0];
  const other = browser({ https: true });
  other.jar.set(hostName.replace(/^__Host-/, ''), value);
  assert.equal((await finish(other, s2, 'kim')).status, 302);
  const replay = await starter.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(s2.state)}`);
  assert.equal(replay.status, 400);
  assert.equal(codeIn(replay.body), null);
});

test('sign-ins started and never finished do not pile up cookies', async (t) => {
  if (!db) return t.skip('better-sqlite3 is not built for this Node');
  const phone = browser();
  for (let i = 0; i < 30; i++) await start(phone, appSecret().challenge);
  assert.ok(phone.jar.size <= 9, `${phone.jar.size} cookies kept`);
  // The newest sign-in still works from start to second load.
  const s = await start(phone, appSecret().challenge);
  const first = await finish(phone, s, 'alex');
  const again = await phone.get(`${base}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(s.state)}`);
  assert.equal(codeIn(again.body), codeIn(first.location));
});
