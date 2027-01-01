/**
 * server/lib/oidc-client.js: the single sign-on client, on openid-client 6.
 *
 * openid-client 6 is stricter than 5 in ways that would lock out setups that
 * work, so this keeps what the app has always accepted:
 *   - http:// providers on a home network
 *   - an issuer URL that differs from the provider's own by a trailing
 *     slash, or that is the full /.well-known/ address
 *   - ID tokens signed with the client secret (HS256: Authentik with no
 *     signing key picked), which version 6 can't check
 *   - client_secret_basic with an ID or secret holding - _ . and the like,
 *     sent as they are: many providers don't decode them
 *   - the redirect URI sent to the token endpoint exactly as registered
 *   - a token answer with empty fields, a scope list or no token_type
 *   - an issuer URL with a user name and password in it
 * And it always checks the ID token's signature and at_hash, which version 6
 * leaves out by default when the token comes straight from the provider.
 *
 * Shared by the Trace apps: keep the copies identical.
 */
import crypto from 'crypto';
import { Agent, fetch as undiciFetch } from 'undici';
import * as oidc from 'openid-client';

// First sign-ins on a cold network (token, keys, userinfo) can pass 3s
// without anything being wrong.
const TIMEOUT_S = 10;

// Straight to the provider, never through HTTP_PROXY: it is usually on the
// same network, and sign-in has never gone through the proxy.
const direct = new Agent();
function directFetch(address, options) {
  const url = new URL(address);
  const headers = new Headers(options.headers);
  // fetch refuses an address with a password in it, and puts it in the error.
  if (url.username || url.password) {
    const pair = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    if (!headers.has('authorization')) headers.set('authorization', `Basic ${Buffer.from(pair).toString('base64')}`);
    url.username = url.password = '';
  }
  return undiciFetch(url, { ...options, headers, dispatcher: direct });
}

/** The token endpoint's answer, with what version 6 refuses put right. */
async function tokenFetch(address, options) {
  const res = await directFetch(address, options);
  if (options.method !== 'POST' || res.status !== 200) return res;
  const text = await res.text();
  let body = text;
  try {
    const json = JSON.parse(text);
    for (const k of ['scope', 'refresh_token', 'expires_in']) if (json[k] === null || json[k] === '') delete json[k];
    if (Array.isArray(json.scope)) json.scope = json.scope.join(' ');
    json.token_type ||= 'Bearer';
    body = JSON.stringify(json);
  } catch { /* not JSON: the library says so */ }
  return new Response(body, { status: 200, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
}

/** The provider's discovery document. */
export async function discover(issuerUrl) {
  const url = new URL(issuerUrl);
  if (!url.pathname.includes('/.well-known/')) {
    url.pathname = `${url.pathname.replace(/\/$/, '')}/.well-known/openid-configuration`;
  }
  let res;
  try {
    res = await directFetch(url, {
      headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_S * 1000),
    });
  } catch (e) { throw await explain(e); }
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Error(`expected 200 OK, got: ${res.status} from ${url.origin}${url.pathname}`);
  }
  const metadata = await res.json().catch(() => null);
  if (!metadata || typeof metadata.issuer !== 'string' || !URL.canParse(metadata.issuer)) {
    throw new Error(`no OpenID Connect discovery document at ${url.origin}${url.pathname}`);
  }
  return metadata;
}

// As version 5 sent it: version 6 also escapes - _ . ! ~ * ' ( ).
const formEncode = (v) => encodeURIComponent(v).replace(/%20/g, '+');

function clientAuth(method, clientSecret) {
  if (method === 'none') return oidc.None();
  if (!['client_secret_post', 'client_secret_basic', 'client_secret_jwt'].includes(method)) {
    throw new Error(`unsupported token_endpoint_auth_method ${method}`);
  }
  if (!clientSecret) throw new Error(`${method} client authentication method requires a client_secret`);
  if (method === 'client_secret_post') return oidc.ClientSecretPost(clientSecret);
  if (method === 'client_secret_jwt') return oidc.ClientSecretJwt(clientSecret);
  return (_as, client, _body, headers) => {
    const pair = `${formEncode(client.client_id)}:${formEncode(clientSecret)}`;
    headers.set('authorization', `Basic ${Buffer.from(pair).toString('base64')}`);
  };
}

/** HS256, HS384 and HS512: signed with the client secret. */
function checkSecretSignature(idToken, alg, clientSecret) {
  const at = idToken.lastIndexOf('.');
  const expected = crypto.createHmac(`sha${alg.slice(2)}`, clientSecret || '').update(idToken.slice(0, at)).digest();
  const actual = Buffer.from(idToken.slice(at + 1), 'base64url');
  if (!clientSecret || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    throw new Error('failed to validate JWT signature');
  }
}

/** at_hash ties the access token to the ID token. Optional, but never wrong. */
function checkAtHash({ access_token }, claims, alg) {
  if (claims.at_hash === undefined) return;
  const hash = crypto.createHash(alg === 'EdDSA' ? 'sha512' : `sha${alg.slice(-3)}`).update(access_token).digest();
  if (claims.at_hash !== hash.subarray(0, hash.length / 2).toString('base64url')) throw new Error('at_hash mismatch');
}

/**
 * openid-client 6 says "invalid response encountered" and keeps the reason in
 * `cause`. The log needs the reason ("invalid_client: ..."). Tokens
 * and claims other than the one that didn't match stay out of it.
 */
async function explain(e) {
  const parts = [];
  for (let err = e, i = 0; err && i < 4; err = err.cause, i++) {
    if (err instanceof Error) {
      const text = [err.message || err.code, err.error, err.error_description].filter(Boolean).join(': ');
      if (text && !parts.includes(text)) parts.push(text);
    }
    // A refusal whose reason is still unread in the body.
    const res = typeof err.clone === 'function' ? err : err.response;
    if (res && !res.bodyUsed && typeof res.json === 'function') {
      const body = await res.json().catch(() => null);
      if (typeof body?.error === 'string') parts.push([body.error, body.error_description].filter(Boolean).join(': '));
    }
    // Worded as before: the docs quote it.
    if (err.header?.alg && err.expected) return new Error(`unexpected JWT alg received, expected ${err.expected}, got: ${err.header.alg}`, { cause: e });
    if (!(err instanceof Error)) {
      const got = err.claims?.[err.claim] ?? (typeof err.status === 'number' ? err.status : undefined);
      if (err.expected !== undefined) parts.push(`expected ${err.expected}`);
      if (got !== undefined) parts.push(`got: ${got}`);
    }
  }
  return new Error(parts.join(', ') || 'unknown error', { cause: e });
}

/**
 * A client for one provider.
 *
 * @param {object} metadata  from discover()
 * @param {{ issuerUrl: string, clientId: string, clientSecret?: string,
 *   authMethod: string, idTokenAlg: string, userinfoAlg?: string }} options
 */
export function createClient(metadata, { issuerUrl, clientId, clientSecret, authMethod, idTokenAlg, userinfoAlg }) {
  const secretSigned = idTokenAlg.startsWith('HS');

  async function configure({ auth = oidc.None(), checkKeys = true } = {}) {
    // Microsoft's shared address names its issuer .../{tenantid}/..., filled
    // in from each token. Every other provider is held to the issuer in its
    // own document.
    const shared = metadata.issuer.includes('{tenantid}') && new URL(issuerUrl).origin === 'https://login.microsoftonline.com';
    const server = new URL(shared ? issuerUrl.split('/.well-known/')[0] : metadata.issuer);
    const config = await oidc.discovery(server, clientId, {
      id_token_signed_response_alg: idTokenAlg,
      ...(userinfoAlg ? { userinfo_signed_response_alg: userinfoAlg } : {}),
    }, auth, {
      [oidc.customFetch]: async () => Response.json(metadata),   // already fetched
      execute: [oidc.allowInsecureRequests, ...(checkKeys ? [oidc.enableNonRepudiationChecks] : [])],
      timeout: TIMEOUT_S,
    });
    config[oidc.customFetch] = tokenFetch;
    return config;
  }

  return {
    issuer: { metadata },

    async authorizationUrl(params) {
      const url = oidc.buildAuthorizationUrl(await configure(), params);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);   // once each, over any in the provider's address
      return url.href.replace(/\+/g, '%20');   // spaces, as before
    },

    /** Swaps the code in `params` for tokens. */
    async callback(redirectUri, params, { state, nonce, code_verifier }) {
      try {
        const auth = clientAuth(authMethod, clientSecret);
        const config = await configure({
          checkKeys: !secretSigned,
          auth: (as, client, body, headers) => {
            body.set('redirect_uri', redirectUri);
            return auth(as, client, body, headers);
          },
        });
        const url = new URL(redirectUri);
        url.search = new URLSearchParams(params).toString();
        const tokenSet = await oidc.authorizationCodeGrant(config, url, {
          expectedState: state, expectedNonce: nonce, pkceCodeVerifier: code_verifier, idTokenExpected: true,
        });
        if (secretSigned) checkSecretSignature(tokenSet.id_token, idTokenAlg, clientSecret);
        const claims = tokenSet.claims();
        checkAtHash(tokenSet, claims, idTokenAlg);
        const { azp } = claims;
        if (azp !== undefined && azp !== clientId) throw new Error(`azp mismatch, got: ${azp}`);
        return tokenSet;
      } catch (e) { throw await explain(e); }
    },

    /** The caller compares `sub` with the ID token's. */
    async userinfo(accessToken) {
      try { return await oidc.fetchUserInfo(await configure(), accessToken, oidc.skipSubjectCheck); }
      catch (e) { throw await explain(e); }
    },
  };
}

/** Fresh PKCE, state and nonce values for one sign-in. */
export async function newAuthChecks() {
  const codeVerifier = oidc.randomPKCECodeVerifier();
  return {
    codeVerifier,
    codeChallenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
    state: oidc.randomState(),
    nonce: oidc.randomNonce(),
  };
}
