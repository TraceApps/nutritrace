/**
 * The single sign-on client (server/lib/oidc-client.js) keeps accepting the
 * setups people run at home, which openid-client 6 refuses or changes by
 * itself, and refuses forged tokens. The providers are stand-ins on
 * 127.0.0.1; nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { createRequire } from 'node:module';

let lib = null;
try {
  createRequire(new URL('../server/package.json', import.meta.url)).resolve('openid-client');
  lib = await import('../server/lib/oidc-client.js');
} catch (e) { if (e.code !== 'MODULE_NOT_FOUND' && e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }
const skip = lib ? false : 'server packages not installed';

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const SECRET = 'a-secret_with.marks~and more';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims, { alg = 'RS256', key = rsa.privateKey, secret = SECRET } = {}) {
  const input = `${b64({ alg, kid: 'k1' })}.${b64(claims)}`;
  const sig = alg === 'none' ? Buffer.alloc(0)
    : alg.startsWith('HS') ? crypto.createHmac(`sha${alg.slice(2)}`, secret).update(input).digest()
      : crypto.sign('sha256', Buffer.from(input), key);
  return `${input}.${sig.toString('base64url')}`;
}

// The provider: `idp` says how it behaves for the test at hand.
let idp = {};
let seen = {};
const server = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = req.url.split('?')[0];
  if (idp.password && path !== '/jwks' && path !== '/token' && req.headers.authorization !== `Basic ${Buffer.from(idp.password).toString('base64')}`) { res.writeHead(401); return res.end(); }
  const json = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (path.endsWith('/.well-known/openid-configuration')) {
    seen.discovery = path;
    return json({ issuer: `${base}/app/`, authorization_endpoint: `${base}/authorize?tenant=1`, token_endpoint: `${base}/token`, userinfo_endpoint: `${base}/userinfo`, jwks_uri: `${base}/jwks`, ...idp.metadata });
  }
  if (path === '/jwks') { seen.jwks = true; return json({ keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] }); }
  if (path === '/userinfo') {
    seen.bearer = req.headers.authorization;
    if (idp.userinfoJwt) { res.writeHead(200, { 'content-type': 'application/jwt' }); return res.end(idp.userinfoJwt); }
    return json({ sub: 'me', email: 'me@idp.example' });
  }
  if (path === '/token') {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.token = { form: new URLSearchParams(body), authorization: req.headers.authorization };
      if (idp.challenge) res.setHeader('www-authenticate', 'Basic realm="idp"');
      if (idp.tokenError) return json(idp.tokenError, idp.challenge ? 401 : 400);
      json({ access_token: 'at', token_type: 'Bearer', id_token: idp.idToken, ...idp.tokenExtra });
    });
    return;
  }
  json({}, 404);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
test.after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;
const claims = (extra = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return { iss: `${base}/app/`, aud: 'my-app_1.0', sub: 'me', nonce: 'n', iat: now, exp: now + 300, ...extra };
};
async function makeClient(options = {}, issuerUrl = `${base}/app/`) {
  seen = {};
  return lib.createClient(await lib.discover(issuerUrl), {
    issuerUrl, clientId: 'my-app_1.0', clientSecret: SECRET, authMethod: 'client_secret_post', idTokenAlg: 'RS256', ...options,
  });
}
const REDIRECT = 'https://notes.example:443/api/auth/oidc/callback/1?from=a';
const finish = (client, params = {}) => client.callback(REDIRECT, new URLSearchParams({ code: 'c', state: 's', ...params }), { state: 's', nonce: 'n', code_verifier: 'v'.repeat(43) });

test('issuer with or without the trailing slash, or as the full discovery address', { skip }, async () => {
  for (const url of [`${base}/app/`, `${base}/app`, `${base}/app/.well-known/openid-configuration`]) {
    idp = { idToken: jwt(claims()) };
    const client = await makeClient({}, url);
    assert.equal(seen.discovery, '/app/.well-known/openid-configuration', url);
    assert.equal((await finish(client)).claims().sub, 'me', url);
  }
});

test('the address people are sent to keeps the provider\'s own query and sends spaces as %20', { skip }, async () => {
  const href = await (await makeClient()).authorizationUrl({ redirect_uri: REDIRECT, scope: 'openid profile email', state: 'a+b', nonce: 'n', code_challenge: 'x', code_challenge_method: 'S256' });
  const url = new URL(href);
  assert.equal(url.searchParams.get('tenant'), '1');
  assert.equal(url.searchParams.get('client_id'), 'my-app_1.0');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(url.searchParams.get('state'), 'a+b');
  assert.match(href, /scope=openid%20profile%20email/);
});

test('the token request: the exact redirect URI, and each way of sending the secret', { skip }, async () => {
  idp = { idToken: jwt(claims()) };
  await finish(await makeClient());
  assert.equal(seen.token.form.get('redirect_uri'), REDIRECT);
  assert.equal(seen.token.form.get('code_verifier'), 'v'.repeat(43));
  assert.equal(seen.token.form.get('client_secret'), SECRET);

  await finish(await makeClient({ authMethod: 'client_secret_basic' }));
  assert.equal(Buffer.from(seen.token.authorization.split(' ')[1], 'base64').toString(), 'my-app_1.0:a-secret_with.marks~and+more');
  assert.equal(seen.token.form.get('client_secret'), null);

  await finish(await makeClient({ authMethod: 'client_secret_jwt' }));
  assert.ok(seen.token.form.get('client_assertion'));

  await finish(await makeClient({ authMethod: 'none', clientSecret: undefined }));
  assert.equal(seen.token.form.get('client_id'), 'my-app_1.0');
  assert.equal(seen.token.form.get('client_secret'), null);

  await assert.rejects(async () => finish(await makeClient({ clientSecret: undefined })), /client_secret_post client authentication method requires a client_secret/);
});

test('ID tokens signed with the client secret sign in, and a wrong secret does not', { skip }, async () => {
  for (const alg of ['HS256', 'HS384', 'HS512']) {
    idp = { idToken: jwt(claims(), { alg }) };
    assert.equal((await finish(await makeClient({ idTokenAlg: alg }))).claims().sub, 'me', alg);
    idp = { idToken: jwt(claims(), { alg, secret: 'wrong' }) };
    await assert.rejects(async () => finish(await makeClient({ idTokenAlg: alg })), /failed to validate JWT signature/, alg);
  }
  idp = { idToken: jwt(claims(), { alg: 'HS256', secret: '' }) };
  await assert.rejects(async () => finish(await makeClient({ idTokenAlg: 'HS256', clientSecret: undefined, authMethod: 'none' })), /failed to validate JWT signature/);
});

test('a forged or mismatched ID token is refused, and the log says why', { skip }, async () => {
  const refused = async (idToken, why, options) => {
    idp = { idToken };
    await assert.rejects(async () => finish(await makeClient(options)), why);
  };
  await refused(jwt(claims(), { key: other.privateKey }), /signature verification failed/i);
  await refused(jwt(claims(), { alg: 'none' }), /expected RS256, got: none/);
  await refused(jwt(claims(), { alg: 'HS256' }), /expected RS256, got: HS256/);
  await refused(jwt(claims({ iss: 'https://evil.example' })), /"iss".*expected http:.*got: https:\/\/evil\.example/);
  await refused(jwt(claims({ aud: 'someone-else' })), /"aud"/);
  await refused(jwt(claims({ azp: 'someone-else' })), /azp mismatch/);
  await refused(jwt(claims({ nonce: 'other' })), /nonce/);
  await refused(jwt(claims({ exp: 1000 })), /"exp"/);
  await refused(undefined, /id_token/);
});

test('answers from the provider that end the sign-in', { skip }, async () => {
  idp = { idToken: jwt(claims()) };
  await assert.rejects(async () => finish(await makeClient(), { state: 'other' }), /state/);
  await assert.rejects(async () => finish(await makeClient(), { error: 'access_denied', error_description: 'Not allowed' }), /access_denied: Not allowed/);
  await assert.rejects(async () => finish(await makeClient(), { iss: 'https://evil.example' }), /iss/);
  idp = { tokenError: { error: 'invalid_client', error_description: 'Bad secret' } };
  await assert.rejects(async () => finish(await makeClient()), /invalid_client: Bad secret/);
  idp.challenge = true;   // the usual answer to a wrong secret sent as Basic
  await assert.rejects(async () => finish(await makeClient({ authMethod: 'client_secret_basic' })), /invalid_client: Bad secret/);
});

test('a token answer with empty fields, a scope list or no token_type still signs in', { skip }, async () => {
  for (const tokenExtra of [{ scope: ['openid', 'email'] }, { scope: null, refresh_token: null, expires_in: null }, { refresh_token: '', scope: '' }, { token_type: undefined }]) {
    idp = { idToken: jwt(claims()), tokenExtra };
    assert.equal((await finish(await makeClient())).claims().sub, 'me', JSON.stringify(tokenExtra));
  }
});

test('at_hash is checked when the ID token has one', { skip }, async () => {
  const at_hash = crypto.createHash('sha256').update('at').digest().subarray(0, 16).toString('base64url');
  idp = { idToken: jwt(claims({ at_hash })) };
  assert.equal((await finish(await makeClient())).claims().sub, 'me');
  idp = { idToken: jwt(claims({ at_hash })), tokenExtra: { access_token: 'swapped' } };
  await assert.rejects(async () => finish(await makeClient()), /at_hash mismatch/);
});

test('an issuer URL with a password in it works, and the password stays out of errors', { skip }, async () => {
  const withPassword = `${base.replace('//', '//user:p%40ss@')}/app/`;
  idp = { password: 'user:p@ss' };
  assert.equal((await lib.discover(withPassword)).issuer, `${base}/app/`);
  idp = { password: 'user:other' };
  await assert.rejects(lib.discover(withPassword), (e) => /got: 401/.test(e.message) && !/p%40ss|p@ss/.test(e.message));
});

test('a provider address that already names a scope gets ours, once', { skip }, async () => {
  idp = { metadata: { authorization_endpoint: `${base}/authorize?scope=old&tenant=1` } };
  const url = new URL(await (await makeClient()).authorizationUrl({ redirect_uri: REDIRECT, scope: 'openid', state: 's', nonce: 'n' }));
  assert.deepEqual(url.searchParams.getAll('scope'), ['openid']);
  assert.equal(url.searchParams.get('tenant'), '1');
});

test('userinfo as JSON, or signed when the provider does that', { skip }, async () => {
  idp = {};
  assert.equal((await (await makeClient()).userinfo('at')).email, 'me@idp.example');
  assert.equal(seen.bearer, 'Bearer at');
  idp = { userinfoJwt: jwt({ sub: 'me', email: 'signed@idp.example' }) };
  assert.equal((await (await makeClient({ userinfoAlg: 'RS256' })).userinfo('at')).email, 'signed@idp.example');
  idp = { userinfoJwt: jwt({ sub: 'me' }, { key: other.privateKey }) };
  await assert.rejects(async () => (await makeClient({ userinfoAlg: 'RS256' })).userinfo('at'), /signature verification failed/i);
});

test('discovery that fails says what came back', { skip }, async () => {
  idp = { metadata: { issuer: undefined } };
  await assert.rejects(lib.discover(`${base}/app/`), /no OpenID Connect discovery document at http/);
  const closed = http.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => closed.once('listening', r));
  const { port } = closed.address();
  await new Promise((r) => closed.close(r));
  await assert.rejects(lib.discover(`http://127.0.0.1:${port}/`), /ECONNREFUSED/);
  await assert.rejects(lib.discover(`${base}/.well-known/nothing`), /expected 200 OK, got: 404/);
});

test('Microsoft\'s shared address: the issuer is filled in from each token', { skip }, async () => {
  const tid = '11111111-2222-3333-4444-555555555555';
  const metadata = { issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0', authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks` };
  const client = (issuerUrl) => lib.createClient(metadata, { issuerUrl, clientId: 'my-app_1.0', clientSecret: SECRET, authMethod: 'client_secret_post', idTokenAlg: 'RS256' });
  idp = { idToken: jwt(claims({ tid, iss: `https://login.microsoftonline.com/${tid}/v2.0` })) };
  for (const url of ['https://login.microsoftonline.com/common/v2.0', 'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration']) {
    assert.equal((await finish(client(url))).claims().sub, 'me', url);
  }
  idp = { idToken: jwt(claims({ tid, iss: 'https://login.microsoftonline.com/other/v2.0' })) };
  await assert.rejects(finish(client('https://login.microsoftonline.com/common/v2.0')), /"iss"/);
});
