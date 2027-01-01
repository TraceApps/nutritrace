/**
 * server/routes/oidc.js — public OIDC endpoints.
 *
 * Mounted at /api/auth/oidc. CSRF middleware skips /api/auth/* so the
 * IdP redirect to /callback doesn't get blocked.
 */
import { Router } from 'express';
import { wrap } from '../logger.js';
import { logger } from '../logger.js';
import { signToken, sessionMaxAge, requireAuth, userMgmtActive, endRequestSession } from '../middleware/auth.js';
import { claimAnonymousData } from '../lib/claim-anonymous-data.js';
import { consumeLinkGrant, newLinkBinding, linkBindingMatches } from '../lib/link-grant.js';
import { sessionVersion } from '../lib/session-version.js';
import {
  listProviders, publicProvider, getProvider, getClient,
  generateAuthChecks, persistState, consumeState,
  resolveUser, applyAdminMapping, linkUser, unlinkUser, listUserLinks,
  isPasswordLoginEnabled, isValidAppChallenge, persistHandoff, consumeHandoff, appLinkTokenAllowed,
} from '../lib/oidc.js';
import db from '../db.js';
import { oidcReturnHash } from '../lib/oidc-return.js';
import { rememberAppLink, recentAppLink, sendAppLinkPage, newStarter, starterCookieName, isStarter } from '../lib/oidc-app-link.js';

const router = Router();

const _insecureCookies = process.env.INSECURE_COOKIES === '1' || process.env.INSECURE_COOKIES === 'true';
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax',
  maxAge:   30 * 24 * 60 * 60 * 1000,
  secure:   !_insecureCookies,
};
const LOGOUT_COOKIE = 'nt_oidc_logout';
// The browser a link was started in (lib/link-grant.js): only it finishes the link.
const LINK_COOKIE = 'nt_oidc_link';
// How long the browser a sign-in started in keeps its mark: the state's own
// ten minutes, plus the two its link is offered again for.
const STARTER_COOKIE_MS = 12 * 60 * 1000;
const MAX_STARTER_COOKIES = 8;
// Whether this request came over HTTPS, whatever INSECURE_COOKIES says: a
// server that allows plain HTTP at home is often reached over HTTPS too, and
// there the cookie gets the __Host- name no other site can plant.
const _overHttps = (req) => COOKIE_OPTS.secure
  || String(req.headers['x-forwarded-proto'] || req.protocol || '').split(',')[0].trim().toLowerCase() === 'https';
const _starterCookieOpts = (secure) => ({ ...COOKIE_OPTS, secure, path: '/' });

/** Choose a redirect URI for this provider that matches one of the configured ones. */
function _resolveRedirectUri(provider, req) {
  let configured = [];
  try { configured = JSON.parse(provider.redirect_uris || '[]'); } catch {}
  if (!configured.length) return null;
  // Prefer the one that matches the current request host; else fall back to first.
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const expectedOrigin = `${proto}://${host}`;
  const match = configured.find(u => typeof u === 'string' && u.startsWith(expectedOrigin));
  return match || configured[0];
}

/**
 * GET /api/auth/oidc/providers
 * Public — returns active providers + the password-login flag so the Login
 * page knows whether to render SSO buttons + the password form.
 */
router.get('/providers', wrap((req, res) => {
  const providers = listProviders({ activeOnly: true }).map(publicProvider);
  res.json({
    providers,
    enable_email_password_login: isPasswordLoginEnabled(),
  });
}));

/**
 * GET /api/auth/oidc/login/:providerId
 * Generates PKCE+state+nonce, persists, redirects to IdP.
 * Optional ?return=<hash-path> preserves the post-login destination.
 * Optional ?link=1&link_grant=<grant> starts the link-via-Profile flow: the
 * grant comes from POST /api/auth/two-step/link-grant (password, and code
 * when two-step sign-in is on), never from the session alone.
 */
router.get('/login/:providerId', wrap(async (req, res) => {
  const provider = getProvider(req.params.providerId);
  if (!provider || !provider.is_active) return res.status(404).send('Provider not found');

  // Linking a provider (Profile > Linked Accounts) takes a grant bought with
  // a fresh check (lib/link-grant.js): a session alone, or any other token,
  // never links. A page on another site can't start it in this browser, and
  // a browser signed in as someone else can't take another account's grant.
  let linkTo = null;
  if (req.query.link === '1') {
    const site = req.get('sec-fetch-site');
    const refuse = (why) => {
      logger.warn(`[oidc] link refused: ${why}`);
      return res.status(403).send('Linking a provider needs a fresh check. Start it again from Profile, Linked Accounts.');
    };
    if (site === 'cross-site' || site === 'same-site') return refuse(`started from another site (${site})`);
    linkTo = consumeLinkGrant(req.query.link_grant);
    if (!linkTo) return refuse('no grant, or an expired, used or changed one');
    if (req.user?.id && req.user.id !== linkTo.id) return refuse('the grant is for another account');
  }

  const redirectUri = _resolveRedirectUri(provider, req);
  if (!redirectUri) return res.status(500).send('Provider has no redirect_uris configured');

  let client;
  try { client = await getClient(provider.id); }
  catch (e) {
    logger.warn(`[oidc] discovery failed for provider ${provider.id}: ${e?.message || e}`);
    return res.status(502).send('Could not reach identity provider');
  }

  const checks = generateAuthChecks();
  const linkMode = !!linkTo;
  let binding = null;
  if (linkMode) {
    binding = newLinkBinding();
    res.cookie(LINK_COOKIE, binding.value, { ...COOKIE_OPTS, maxAge: 15 * 60 * 1000 });
  }
  const isMobile = req.query.mobile === '1';
  // Newer Android builds send app_challenge so the deep link at the end can
  // carry a single-use code instead of the session token (see /handoff).
  const appChallenge = isMobile && isValidAppChallenge(req.query.app_challenge) ? req.query.app_challenge : null;
  const returnPath = typeof req.query.return === 'string' ? req.query.return.slice(0, 256) : '';
  // Marks this browser as the one the app's sign-in started in: only it is
  // offered the link back to the app a second time (lib/oidc-app-link.js).
  const starter = isMobile ? newStarter(checks.state, _overHttps(req)) : null;
  if (starter) {
    // Sign-ins started and never finished leave theirs behind for a few
    // minutes: past a handful, they go, so they can't pile up.
    const old = Object.keys(req.cookies || {}).filter((n) => /^(__Host-)?oidc_start_[A-Za-z0-9_-]{16}$/.test(n));
    if (old.length >= MAX_STARTER_COOKIES) for (const n of old) res.clearCookie(n, _starterCookieOpts(n.startsWith('__Host-')));
    res.cookie(starter.name, starter.value, { ..._starterCookieOpts(_overHttps(req)), maxAge: STARTER_COOKIE_MS });
  }
  persistState({
    providerId: provider.id,
    redirectUri,
    returnPath: linkMode ? (returnPath || '/profile') : returnPath,
    codeVerifier: checks.codeVerifier,
    state: checks.state,
    nonce: checks.nonce,
    mobile: isMobile,
    linkUserId: linkMode ? linkTo.id : null,
    linkBinding: binding ? binding.hash : null,
    appChallenge,
    starter: starter ? starter.hash : null,
  });

  const url = client.authorizationUrl({
    redirect_uri: redirectUri,
    scope: provider.scope,
    state: checks.state,
    nonce: checks.nonce,
    code_challenge: checks.codeChallenge,
    code_challenge_method: 'S256',
  });
  res.redirect(url);
}));

/**
 * GET /api/auth/oidc/callback/:providerId
 * GET /api/auth/oidc/callback
 * Validates state/nonce, exchanges code for tokens, mints nt_token, redirects.
 *
 * The provider ID in the path is optional: the state row already records
 * which provider the sign-in started with. Older docs gave the callback
 * without the ID (and at /api/oidc/callback, which index.js forwards here),
 * so registrations copied from them keep working.
 */
async function handleCallback(req, res) {
  const params = new URLSearchParams(req.url.split('?')[1] || '');
  const state = params.get('state');
  if (!state) return res.status(400).send('Missing state');

  const stored = consumeState(state);
  if (!stored) {
    // The same callback again: a browser that didn't follow the redirect to
    // the app loads it a second time (Brave, #364). Offer the link it was
    // sent as a button instead of a dead end.
    // Only for the browser that started it: the state alone shows nothing.
    const again = recentAppLink(state, req.cookies?.[starterCookieName(state, _overHttps(req))]);
    if (again) return sendAppLinkPage(res, again, 'NutriTrace');
    return res.status(400).send('Invalid or expired state');
  }
  // Back to the app, kept for that second load by the browser the sign-in
  // started in (lib/oidc-app-link.js). Finished in another browser, it goes
  // through the once and nothing is kept.
  const fromStarter = isStarter(req.cookies?.[starterCookieName(state, _overHttps(req))], stored.starter);
  const toApp = (link) => { if (fromStarter) rememberAppLink(state, link, stored.starter); return res.redirect(link); };
  const providerId = req.params.providerId ?? stored.providerId;
  if (Number(stored.providerId) !== Number(providerId)) {
    return res.status(400).send('State / provider mismatch');
  }
  const provider = getProvider(providerId);
  if (!provider) return res.status(404).send('Provider not found');

  let tokenSet, claims;
  try {
    const client = await getClient(provider.id);
    const callbackParams = client.callbackParams(req);
    tokenSet = await client.callback(stored.redirectUri, callbackParams, {
      state,
      nonce: stored.nonce,
      code_verifier: stored.codeVerifier,
    });
    claims = tokenSet.claims();
    // Some IdPs only put email, name, username and groups in the userinfo
    // response (Authelia 4.39+ by default). Fill in what the ID token lacks;
    // the ID token wins where both have a value, and userinfo is ignored
    // unless it names the same subject.
    if (tokenSet.access_token && client.issuer?.metadata?.userinfo_endpoint) {
      try {
        const info = await client.userinfo(tokenSet.access_token);
        if (info && info.sub === claims.sub) claims = { ...info, ...claims };
      } catch (e) {
        logger.warn(`[oidc] userinfo failed for provider ${provider.id}: ${e?.message || e}`);
      }
    }
  } catch (e) {
    logger.warn(`[oidc] callback failed for provider ${provider.id}: ${e?.message || e}`);
    if (stored.mobile) return toApp(`nutritrace://oidc-callback/?error=callback_failed`);
    return _redirectToLogin(res, stored.returnPath, 'callback_failed');
  }

  // Branch: link flow (existing user) vs login flow
  if (stored.linkUserId) {
    // Only the browser that started the link finishes it: an address to the
    // provider sent to someone else can't link their identity to this account.
    const bound = linkBindingMatches(req.cookies?.[LINK_COOKIE], stored.linkBinding);
    res.clearCookie(LINK_COOKIE);
    if (!bound) {
      logger.warn(`[oidc] link refused: finished in another browser than the one it started in (provider ${provider.id})`);
      const msg = encodeURIComponent('Linking has to finish in the browser it started in. Start it again from Profile, Linked Accounts.');
      if (stored.mobile) return toApp(`nutritrace://oidc-callback/?error=${msg}`);
      return _redirectToLogin(res, stored.returnPath, msg);
    }
    try {
      linkUser(stored.linkUserId, provider.id, claims.sub, !!claims.email_verified);
    } catch (e) {
      const msg = encodeURIComponent(e?.message || 'link_failed');
      if (stored.mobile) return toApp(`nutritrace://oidc-callback/?error=${msg}`);
      return _redirectToLogin(res, stored.returnPath, msg);
    }
    if (stored.mobile) return toApp(`nutritrace://oidc-callback/?linked=1`);
    return _redirectToLogin(res, stored.returnPath, null, 'linked');
  }

  let result;
  try {
    result = resolveUser(provider, claims);
  } catch (e) {
    logger.info(`[oidc] resolveUser rejected for sub=${claims.sub}: ${e.message}`);
    const msg = encodeURIComponent(e.message);
    if (stored.mobile) return toApp(`nutritrace://oidc-callback/?error=${msg}`);
    return _redirectToLogin(res, stored.returnPath, msg);
  }
  applyAdminMapping(provider, result.user, claims);

  // First-user bootstrap: claim orphaned data (mirrors password /register).
  // Shares one helper with the password path so the two cannot drift — an
  // OIDC-first instance has exactly the same single-user data to adopt.
  if (result.created && db.prepare(`SELECT COUNT(*) AS n FROM users`).get().n === 1) {
    claimAnonymousData(result.user.id);
    db.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).run(result.user.id);
    result.user.role = 'admin';
    logger.info(`[oidc] first-user OIDC bootstrap: ${result.user.username} → admin`);
  }

  if (stored.mobile) {
    // Native (Capacitor) flow — Bearer token cannot be set as a cookie that
    // crosses back into the WebView. Hand the token off to the app via a
    // custom-scheme deep link; the in-app browser closes when the URL fires
    // and Android routes the launch intent to NutriTrace's appUrlOpen
    // listener (see src/App.svelte). id_token_hint + provider_id ride
    // along so the app can persist them locally for RP-initiated logout
    // later — the cookie-based path used by PWA doesn't reach the WebView's
    // separate cookie jar, so the client has to remember these itself.
    if (stored.appChallenge) {
      // Single-use code the app swaps for the token at POST /handoff.
      const code = persistHandoff({
        appChallenge: stored.appChallenge,
        userId: result.user.id,
        sv: sessionVersion(result.user.id),
        idTokenHint: tokenSet?.id_token,
        providerId: provider.id,
      });
      return toApp(`nutritrace://oidc-callback/?code=${encodeURIComponent(code)}`);
    }
    // Older app builds (no app_challenge) still get the token in the link,
    // said in the log, unless OIDC_APP_LINK_TOKEN=off (lib/oidc.js).
    if (!appLinkTokenAllowed()) {
      logger.warn(`[oidc] refused an older NutriTrace app's single sign-on for ${result.user.username} (id ${result.user.id}): it takes the session in the sign-in link, and OIDC_APP_LINK_TOKEN is off`);
      const msg = encodeURIComponent('Update NutriTrace to sign in with single sign-on.');
      return toApp(`nutritrace://oidc-callback/?error=${msg}`);
    }
    logger.warn(`[oidc] an older NutriTrace app signed ${result.user.username} (id ${result.user.id}) in with the session in the sign-in link. Update the app; OIDC_APP_LINK_TOKEN=off refuses this.`);
    const token = signToken(result.user);
    let deepLink = `nutritrace://oidc-callback/?token=${encodeURIComponent(token)}`;
    if (tokenSet?.id_token) {
      deepLink += `&id_token_hint=${encodeURIComponent(tokenSet.id_token)}`;
      deepLink += `&provider_id=${encodeURIComponent(provider.id)}`;
    }
    return res.redirect(deepLink);
  }
  res.cookie('nt_token', signToken(result.user), { ...COOKIE_OPTS, maxAge: sessionMaxAge() });
  // Save enough OIDC session context for RP-initiated logout later.
  if (tokenSet?.id_token) {
    res.cookie(LOGOUT_COOKIE, JSON.stringify({ providerId: provider.id, idTokenHint: tokenSet.id_token }), {
      ...COOKIE_OPTS,
      maxAge: sessionMaxAge(),
    });
  } else {
    res.clearCookie(LOGOUT_COOKIE);
  }
  return _redirectToLogin(res, stored.returnPath, null, 'ok');
}

router.get('/callback/:providerId', wrap(handleCallback));
router.get('/callback', wrap(handleCallback));

/**
 * POST /api/auth/oidc/handoff  { code, verifier }
 * The Android app swaps the single-use code from the deep link, plus the
 * secret whose hash it sent as app_challenge, for its session token.
 */
router.post('/handoff', wrap((req, res) => {
  const data = consumeHandoff(req.body?.code, req.body?.verifier);
  const user = data ? db.prepare('SELECT * FROM users WHERE id = ?').get(data.userId) : null;
  // Signed out everywhere since the code was made (a password change, Sign
  // Out Everywhere): the code went with the rest.
  if (!user || sessionVersion(user.id) !== data.sv) return res.status(400).json({ error: 'Sign-in expired. Please try again.' });
  res.json({ token: signToken(user), id_token_hint: data.idTokenHint, provider_id: data.providerId });
}));

function _redirectToLogin(res, returnPath, error, ok) {
  const basePath = (process.env.BASE_URL || '').replace(/\/$/, '');
  // Always come back through the SPA root + hash so svelte-spa-router can route.
  res.redirect(`${basePath}/#${oidcReturnHash(returnPath, error, ok)}`);
}

/**
 * POST /api/auth/oidc/logout
 * Best-effort RP-initiated logout. Always clears the local cookie; tries to
 * redirect to the IdP's end_session_endpoint when available.
 */
router.post('/logout', wrap(async (req, res) => {
  const raw = req.cookies?.[LOGOUT_COOKIE];
  // The app asks here first and /api/auth/logout after: by then a browser's
  // cookie is gone, so the session ends here too (lib/ended-sessions.js).
  endRequestSession(req);
  res.clearCookie('nt_token');
  res.clearCookie(LOGOUT_COOKIE);

  // Native clients can't reach the LOGOUT_COOKIE jar set in the Custom Tabs
  // browser, so they POST the same id_token_hint + providerId they were
  // handed at login time. Body wins when present; otherwise fall back to
  // the cookie (PWA path).
  let saved = null;
  if (req.body?.idTokenHint && req.body?.providerId) {
    saved = { idTokenHint: String(req.body.idTokenHint), providerId: req.body.providerId };
  } else if (raw) {
    try { saved = JSON.parse(raw); } catch {}
  }
  if (!saved?.providerId) return res.json({ ok: true });

  const provider = getProvider(saved.providerId);
  if (!provider || !provider.is_active) return res.json({ ok: true });

  try {
    const client = await getClient(provider.id);
    const endSessionEndpoint = client.issuer?.metadata?.end_session_endpoint;
    if (!endSessionEndpoint) return res.json({ ok: true });

    // Mobile (Capacitor) returns to the app via the same deep-link scheme
    // used by the OIDC login callback. The user must register
    // `nutritrace://oidc-callback` as a Post Logout Redirect URI at the IdP
    // (alongside the equivalent HTTPS root URL for PWA). The IdP redirects
    // to this URI after destroying the session; App.svelte's appUrlOpen
    // listener catches the deep link and closes the Capacitor browser.
    const isMobile = req.query?.mobile === '1' || req.query?.mobile === 'true';
    let postLogoutRedirectUri;
    if (isMobile) {
      postLogoutRedirectUri = 'nutritrace://oidc-callback';
    } else {
      const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
      const host = req.headers['x-forwarded-host'] || req.get('host');
      const basePath = (process.env.BASE_URL || '').replace(/\/$/, '');
      postLogoutRedirectUri = `${proto}://${host}${basePath}/`;
    }

    const logoutUrl = new URL(endSessionEndpoint);
    logoutUrl.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
    if (saved.idTokenHint) logoutUrl.searchParams.set('id_token_hint', saved.idTokenHint);

    return res.json({ ok: true, logoutUrl: logoutUrl.toString() });
  } catch (e) {
    logger.warn(`[oidc] logout failed for provider ${saved.providerId}: ${e?.message || e}`);
    return res.json({ ok: true });
  }
}));

/**
 * POST /api/auth/oidc/unlink/:linkId  (authenticated user only)
 * Removes a user_oidc_links row. Refuses to strand a user.
 */
router.post('/unlink/:linkId', requireAuth, wrap((req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  try {
    unlinkUser(req.user.id, Number(req.params.linkId));
    res.json({ ok: true, links: listUserLinks(req.user.id) });
  } catch (e) {
    res.status(400).json({ error: e?.message || 'Unlink failed' });
  }
}));

/**
 * GET /api/auth/oidc/links  (authenticated user only)
 * List the linked providers for the Profile page.
 */
router.get('/links', requireAuth, wrap((req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ links: listUserLinks(req.user.id) });
}));

export default router;
