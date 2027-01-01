/**
 * Talking to a server before the app is signed in to it: the Android app's
 * first run (routes/NativeSetup.svelte), Settings > Server Connection, and
 * the sign-in page (TraceApps/notetrace#36, the same as NoteTrace's).
 *
 * A sign-in proxy in front of the server (an Authentik or Authelia outpost,
 * Cloudflare Access) answers the app with its own web page, often with a
 * 200. That's never taken for the server, nor read as JSON ("Unexpected
 * token '<'"): it's said plainly. And when the server's sign-in options
 * can't be read, the screen says so and offers Retry, instead of quietly
 * showing a password form that may not work.
 */
import { get, writable } from 'svelte/store';
import { _ } from 'svelte-i18n';
import { healthNeedsSetup, setServerUrl, setAuthToken, setNativeMode, getServerUrl, getAuthToken } from './platform.js';
import { twoStepChallenge } from './two-step.js';

const WEB_PAGE = "Something other than NutriTrace answered with a web page: often a sign-in proxy (Authentik, Authelia, Cloudflare Access), or this isn't your server's address. Let the app reach /api on your server.";
const OPTIONS_FAILED = "Couldn't load this server's sign-in options. Retry, or sign in with your password if the server allows it.";
const CORS = "Your server answered, but the app can't read its answers: usually a reverse proxy in front of it removed the headers the app needs (CORS). Let the proxy pass NutriTrace's Access-Control-Allow-Origin header, or allow https://app.nutritrace.local in its CORS settings.";

/** A translated string, or the English one when i18n isn't loaded. */
function _say(key, english) {
  try {
    const t = get(_);
    const said = typeof t === 'function' ? t(key) : null;
    if (said && said !== key) return said;
  } catch { /* i18n not loaded */ }
  return english;
}

/** The error for a web page where the server's JSON should be. */
export function webPageError() {
  return Object.assign(new Error(_say('server_signin.web_page', WEB_PAGE)), { webPage: true });
}

/**
 * A reply that's neither the server's JSON nor a sign-in page: a gateway's
 * error page while the server restarts (502, 504, Cloudflare's 52x). That's
 * "can't reach the server", with the status kept for the log.
 */
function _unreachable(status) {
  return Object.assign(new Error(_say('native_setup.errors.unreachable', "Couldn't reach the server")), { status, unreachable: true });
}

// A web page with one of these is a sign-in proxy answering: an outpost
// that sends its sign-in page (after a redirect, or straight away with a
// 401 or 403), or the server's own page for an address that isn't its API.
// Anything else that isn't JSON is the server out of reach. The status is
// looked at before the body, everywhere.
const _proxyStatus = (s) => (s >= 200 && s < 300) || s === 401 || s === 403;

/** Text to JSON, or null when it isn't a JSON object. */
function _parse(text) {
  try {
    const j = JSON.parse(text);
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

function _json(status, data) {
  if (data && typeof data === 'object') return data;
  if (data == null || (typeof data === 'string' && !data.trim())) return {};
  const j = typeof data === 'string' ? _parse(data) : null;
  if (j) return j;
  if (_proxyStatus(Number(status) || 0)) throw webPageError();
  console.warn('[server-signin] not the server\'s JSON, status', status);
  throw _unreachable(status);
}

/**
 * The JSON a server answered, from a CapacitorHttp reply ({ status, data }),
 * which hands back text for anything it doesn't take for JSON. An empty body
 * is {}. Whatever the status, the server's own JSON comes back for the
 * caller to judge; a web page is a sign-in proxy or the server out of reach.
 */
export function serverJson(res) {
  return _json(res?.status, res?.data);
}

/** The same for a fetch() Response. */
export async function responseJson(res) {
  return _json(res.status, await res.text());
}

// CapacitorHttp through lib/native-http.js, replaceable in tests.
let _httpImpl = null;
async function _http() {
  if (_httpImpl) return _httpImpl;
  const { NativeHttp } = await import('./native-http.js');
  return NativeHttp;
}
export function _useHttpForTests(http) { _httpImpl = http; }

const _ok = (res) => res.status >= 200 && res.status < 300;

/**
 * The error for a reply the server's JSON says failed: its own error (a 5xx,
 * or 429 when busy) is the server answering; anything else, or nothing to
 * read, is it out of reach.
 */
export function statusError(status, data) {
  const own = data && typeof data === 'object' && Object.keys(data).length > 0 && (status >= 500 || status === 429);
  return own ? Object.assign(new Error(`server error ${status}`), { status, serverError: true }) : _unreachable(status);
}

/**
 * Why the server couldn't be read, one word every screen turns into its line,
 * so a sign-in page says one reason: 'cors' (the app's pages can't read a
 * server the phone reaches, notetrace#48), 'proxy' (something in front answered
 * with a page), 'server_error' (the server's own error), 'unreachable' (no
 * answer, too slow, or a gateway's error page), or 'options' (any other
 * reply that couldn't be read).
 */
export function serverProblem(e) {
  if (e?.cors) return 'cors';
  if (e?.webPage) return 'proxy';
  if (e?.serverError) return 'server_error';
  if (e?.unreachable || e instanceof TypeError || e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'unreachable';
  return 'options';
}

/**
 * Whether this is a NutriTrace server the app can sign in to: throws with
 * code 'needs_setup' (a fresh install), a web page error (something else
 * answered), or "can't reach" otherwise.
 */
export async function checkServer(url) {
  const http = await _http();
  const res = await http.get({ url: `${url}/api/health` });
  if (healthNeedsSetup(res)) throw Object.assign(new Error('Server needs setup'), { code: 'needs_setup' });
  serverJson(res);
  if (!_ok(res)) throw _unreachable(res.status);
}

// ── What the app's own pages can read (TraceApps/notetrace#48) ─────────
// Sign-in and the server checks above go through Android's HTTP stack,
// where CORS doesn't apply; everything after goes through the WebView
// (https://app.nutritrace.local), where it does. A reverse proxy that drops
// the server's Access-Control-Allow-Origin (Cosmos Cloud's header hardening
// does by default) lets sign-in through, then refuses every answer after
// it: the app opened on the sign-in page again, or looked offline for good.

/** The error for a server the app's pages can't read. */
export function corsError() {
  return Object.assign(new Error(_say('server_signin.cors', CORS)), { cors: true });
}

/**
 * Whether the app's pages can read this server's answers: true, false (the
 * request was refused, the CORS case), or null (no answer in time: can't
 * tell). Asks /api/health as the app does, with credentials and a header
 * that needs the browser's preflight, so a proxy that breaks either is
 * caught. Only meaningful in the app, after its native request got through.
 */
export async function pagesCanRead(url, { waitMs = 5000, fetchImpl = globalThis.fetch } = {}) {
  try {
    await fetchImpl(`${url}/api/health`, {
      credentials: 'include',
      // Not a simple request, so the browser sends its preflight first; a
      // header every server version allows (from TraceApps/notetrace#48).
      headers: { 'Content-Type': 'application/json' },
      // A WebView older than AbortSignal.timeout waits instead.
      ...(typeof AbortSignal?.timeout === 'function' ? { signal: AbortSignal.timeout(waitMs) } : {}),
    });
    return true;
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return null;
    return false;
  }
}

/**
 * The same check, as an error to throw: corsError() when the pages can't
 * read a server whose native answer just came through.
 */
export async function checkPagesCanRead(url, opts) {
  if (await pagesCanRead(url, opts) === false) throw corsError();
}

/**
 * Which ways the server offers to sign in: { providers, passwordLoginEnabled,
 * status } (status: the whole /api/auth/status answer). Throws when they
 * can't be read (no answer, an error, a web page), so the screen can say so
 * and offer Retry. A server from before SSO says nothing about it: password only.
 */
export async function discoverSignIn(url) {
  const http = await _http();
  let res;
  // No answer at all (the server off, no network, too slow): out of reach.
  try { res = await http.get({ url: `${url}/api/auth/status` }); } catch (e) {
    throw Object.assign(_unreachable(0), { cause: e });
  }
  const data = serverJson(res);
  if (!_ok(res)) {
    console.warn('[server-signin] sign-in options: status', res.status);
    throw statusError(res.status, data);
  }
  return {
    providers: Array.isArray(data?.oidc?.providers) ? data.oidc.providers : [],
    passwordLoginEnabled: data?.oidc?.enable_email_password_login !== false,
    status: data,
  };
}

/** What a sign-in options error says on screen: a web page or a proxy stripping CORS as such, else that they couldn't be loaded. */
export function optionsErrorText(e) {
  return e?.webPage || e?.cors ? e.message : _say('server_signin.options_failed', OPTIONS_FAILED);
}

/**
 * Username and password sign-in: the server's { token, user }. When the
 * account uses two-step sign-in (#222), the error carries `twoStep`
 * ({ kind, pendingToken }) for components/two-step/TwoStepChallenge.svelte.
 */
export async function passwordSignIn(url, username, password) {
  const http = await _http();
  const res = await http.post({
    url: `${url}/api/auth/login`,
    headers: { 'Content-Type': 'application/json' },
    data: { username, password },
  });
  const body = serverJson(res);
  if (!_ok(res) || !body.token) {
    const err = new Error(body.error || _say('native_setup.errors.login_failed', 'Login failed'));
    const twoStep = twoStepChallenge(body);
    if (twoStep) err.twoStep = twoStep;
    throw err;
  }
  return body;
}

/** The account a token signs in as, asked of a server the app isn't connected to yet. */
export async function accountFor(url, token) {
  const http = await _http();
  const res = await http.get({ url: `${url}/api/auth/me`, headers: { Authorization: `Bearer ${token}` } });
  const data = serverJson(res);
  if (!_ok(res) || !data.user) throw new Error(data.error || 'Sign-in failed');
  return data.user;
}

/**
 * Ends a session at its server (POST /api/auth/logout, which lists it in
 * server/lib/ended-sessions.js), for the ways of leaving that only dropped
 * it from this device: Disconnect, and a Connect given up part way. A copy
 * of the token stops working too. Best effort and never in the way:
 * offline, or with a server that doesn't answer in a few seconds, leaving
 * goes on and the session runs out on its own. True when the server said ok.
 */
export async function endServerSession(url, token, { waitMs = 4000 } = {}) {
  if (!url || !token || token === 'local') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  let timer = null;
  try {
    const http = await _http();
    const sent = Promise.resolve(http.post({
      url: `${url}/api/auth/logout`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      data: {},
      connectTimeout: waitMs,
      readTimeout: waitMs,
    }));
    sent.catch(() => {}); // an answer after the wait is nobody's to handle
    const res = await Promise.race([sent, new Promise((r) => { timer = setTimeout(() => r(null), waitMs); })]);
    return !!res && _ok(res);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The SSO sign-in page for the app's browser hand-off (lib/oidc-app-handoff.js). */
export async function ssoSignInUrl(url, providerId) {
  const { appChallengeParam } = await import('./oidc-app-handoff.js');
  return `${url}/api/auth/oidc/login/${providerId}?mobile=1&return=${encodeURIComponent('#/')}${await appChallengeParam()}`;
}

/** Opens the server's SSO sign-in in the in-app browser; it comes back through the app's deep link. */
export async function openSsoSignIn(url, providerId) {
  const { Browser } = await import('@capacitor/browser');
  await Browser.open({ url: await ssoSignInUrl(url, providerId), presentationStyle: 'popover' });
}

// ── The sign-in options on Settings > Server Connection ───────────────
/**
 * The options for whatever address is in the field, as a store:
 * { state: '' | 'checking' | 'ok' | 'failed', providers, passwordLoginEnabled, error, url }.
 * Typing clears them at once (no buttons for the address that was there),
 * and an answer for an address that's gone is dropped. A host half typed
 * isn't an error: a failure while typing shows nothing, and is said when
 * the field is left or on Retry.
 */
export function createSignInOptions({ discover = discoverSignIn, delay = 700 } = {}) {
  const blank = { state: '', providers: [], passwordLoginEnabled: true, error: '', url: '' };
  const store = writable(blank);
  let timer = null;
  let asked = 0;
  let target = '';
  const clean = (raw) => String(raw || '').trim().replace(/\/$/, '');
  // While typing, only an address that looks whole (a dot in the host, or
  // localhost or an IP); once the field is left, any http(s) address
  // (a name on the home network, like http://nas:3001).
  const looksWhole = (url) => /^https?:\/\/([^\s/.]+\.[^\s/]*[^\s/.]|localhost|[\d.]+)(:\d+)?(\/|$)/i.test(url);
  const isAddress = (url) => /^https?:\/\/[^\s/]+/i.test(url);

  async function load(url, quiet) {
    const mine = ++asked;
    store.set({ ...blank, state: 'checking', url });
    try {
      const found = await discover(url);
      if (mine !== asked) return;
      store.set({ ...blank, state: 'ok', url, providers: found.providers, passwordLoginEnabled: found.passwordLoginEnabled });
    } catch (e) {
      if (mine !== asked) return;
      if (quiet) { store.set({ ...blank, url }); return; }
      store.set({ ...blank, state: 'failed', url, error: optionsErrorText(e) });
    }
  }

  return {
    subscribe: store.subscribe,
    /** The field changed: clear what's shown, and look the address up once typing settles. */
    typed(raw) {
      clearTimeout(timer);
      asked++;
      target = clean(raw);
      store.set(blank);
      if (looksWhole(target)) timer = setTimeout(() => load(target, true), delay);
    },
    /** The field was left: look it up now, and say if that fails. */
    left(raw) {
      clearTimeout(timer);
      target = clean(raw);
      const now = get(store);
      if (!isAddress(target)) { asked++; store.set(blank); return; }
      if (now.url === target && (now.state === 'ok' || now.state === 'checking' || now.state === 'failed')) return;
      load(target, false);
    },
    retry() { clearTimeout(timer); if (target) load(target, false); },
    stop() { clearTimeout(timer); asked++; },
  };
}

// ── SSO from Settings > Server Connection ─────────────────────────────
// The phone is still in local mode while the browser is open, so the deep
// link that comes back (App.svelte) can't take the token for the app's own
// server: it hands it to Server Connection, which moves the phone's data
// over exactly as a password sign-in does. Kept in storage for the time a
// sign-in takes, so a cold start from the link still knows where it was going.
const PENDING = 'nt:ssoConnect';
const PENDING_FOR_MS = 30 * 60 * 1000;

export function rememberSsoConnect(url) {
  try { localStorage.setItem(PENDING, JSON.stringify({ url, at: Date.now() })); } catch { /* storage unavailable */ }
}

/** The server a Settings SSO sign-in is for, if one was started in the last half hour. */
export function pendingSsoConnect() {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING) || 'null');
    if (p?.url && Date.now() - (p.at || 0) < PENDING_FOR_MS) return p;
    if (p) localStorage.removeItem(PENDING);
  } catch { /* none */ }
  return null;
}

export function forgetSsoConnect() {
  try { localStorage.removeItem(PENDING); } catch { /* storage unavailable */ }
}

/** { url, token, idTokenHint, providerId } from the deep link, for Server Connection to finish. */
export const ssoConnectResult = writable(null);

/**
 * What to do with a nutritrace://oidc-callback link.
 *   { do: 'error' }                  the server said why sign-in failed
 *   { do: 'redeem', server }         swap the single-use code (server: null = the app's own)
 *   { do: 'token' }                  a bare token (a server from before the code hand-off)
 *   { do: 'refuse' }                 a bare token nobody here asked for, or for a Settings sign-in
 *   { do: 'none' }
 * `connecting`: the pending Settings sign-in, if any; `challengeSent`: the
 * app asked for a code (lib/oidc-app-handoff.js). A bare token is taken
 * only where it's the only way an older server signs in: never for a
 * Settings sign-in that asked for a code, where any app could hand over a
 * token of its own and have the phone's data go to that account.
 */
export function ssoCallbackAction({ code, token, error, connecting, challengeSent }) {
  if (error) return { do: 'error' };
  if (code) return { do: 'redeem', server: connecting?.url || null };
  // A bare token (a server from before the code) only answers a sign-in
  // this app started from its own sign-in page: never one nobody started
  // (any app can send this link, with its own account's token), and never
  // a Settings sign-in, which takes only the code it asked for.
  if (token) return !connecting && challengeSent ? { do: 'token' } : { do: 'refuse' };
  return { do: 'none' };
}

/**
 * The whole decision for an SSO deep link, so App.svelte only acts on it:
 *   { to: 'settings', url, token, idTokenHint, providerId }  Server Connection finishes it
 *   { to: 'app', token, idTokenHint, providerId }            the app signs itself in (first run, after Log Out)
 *   { to: 'refused' }   a bare token where a code was asked for
 *   { to: 'failed', message }  the code couldn't be swapped
 *   { to: 'error' } / { to: 'none' }
 * A Settings sign-in never falls through to the app's own sign-in: the
 * phone is in local mode and its data hasn't moved yet.
 * deps: { nativeMode, challengeSent, redeem(code, server) }.
 */
export async function routeSsoCallback({ code, token, error, idTokenHint = null, providerId = null }, { nativeMode, challengeSent, redeem }) {
  const connecting = nativeMode === 'local' ? pendingSsoConnect() : null;
  const action = ssoCallbackAction({ code, token, error, connecting, challengeSent });
  if (connecting && action.do !== 'none') forgetSsoConnect();
  if (action.do === 'error') return { to: 'error' };
  if (action.do === 'none') return { to: 'none' };
  if (action.do === 'refuse') return { to: 'refused' };
  if (action.do === 'redeem') {
    try {
      const data = await redeem(code, action.server);
      token = data.token;
      idTokenHint = data.id_token_hint || null;
      providerId = data.provider_id != null ? String(data.provider_id) : null;
    } catch (e) {
      return { to: 'failed', message: e?.message || 'Sign-in failed' };
    }
  }
  if (!token) return { to: 'failed', message: 'Sign-in failed' };
  return connecting
    ? { to: 'settings', url: connecting.url, token, idTokenHint, providerId }
    : { to: 'app', token, idTokenHint, providerId };
}

const LOGOUT_HINT = 'nt:oidc_logout_hint';

/**
 * The SSO session Log Out also ends ({ providerId, idTokenHint }), or none:
 * a password sign-in or Disconnect clears it, so an old hint never goes to
 * another server.
 */
export function keepSsoLogoutHint(hint) {
  try {
    if (hint?.providerId && hint?.idTokenHint) localStorage.setItem(LOGOUT_HINT, JSON.stringify(hint));
    else localStorage.removeItem(LOGOUT_HINT);
  } catch { /* storage unavailable */ }
}

/**
 * Stop using this server: the app is local until a server is connected
 * again in Settings > Server Connection, and what's on the phone becomes
 * its own (lib/local-account.js). Disconnect there and "Use a different
 * server" on the sign-in page (notetrace#48) both do this; the caller reloads.
 */
export async function leaveServer() {
  // The session ends at the server too, not only on this device
  // (endServerSession above: best effort, offline it is skipped).
  await endServerSession(getServerUrl(), getAuthToken());
  setServerUrl(null);
  setAuthToken(null);
  setNativeMode('local');
  // The cached account and its flags go too, so the local branch of
  // loadAuthState runs cleanly after the reload.
  try {
    localStorage.removeItem('wl:userId');
    localStorage.removeItem('nt:cachedUser');
    localStorage.removeItem('nt:cachedUserMgmt');
    localStorage.removeItem('nt:csrf');
  } catch { /* storage unavailable */ }
  keepSsoLogoutHint(null); // this server's SSO session isn't the next one's
  // Open screens show disconnected before the reload.
  try {
    const { currentUser, userMgmtActive } = await import('../stores/auth.js');
    currentUser.set(null);
    userMgmtActive.set(false);
  } catch { /* not loaded */ }
  // The data on the phone is the phone's own now (local mode), and goes
  // to whichever account it's connected to next.
  try {
    const { setLocalOwner } = await import('./local-account.js');
    await setLocalOwner();
  } catch {}
}
