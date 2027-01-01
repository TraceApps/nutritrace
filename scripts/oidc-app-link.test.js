/**
 * Single sign-on from the Android app through a browser that doesn't follow
 * the redirect to the app (Brave, nutritrace#364): the browser loads the
 * callback a second time, and the single-use state made that a dead end
 * ("Invalid or expired state"). The same callback asked again now answers
 * with a page holding the link it was sent, as a button.
 *
 * The same file in NutriTrace, CookTrace, LiftTrace and NoteTrace.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rememberAppLink, recentAppLink, sendAppLinkPage, newStarter, starterCookieName, isStarter, _forgetAppLinks } from '../server/lib/oidc-app-link.js';

beforeEach(() => _forgetAppLinks());

function fakeRes() {
  const r = { headers: {}, code: 0, body: '' };
  r.set = (h) => { Object.assign(r.headers, h); return r; };
  r.status = (c) => { r.code = c; return r; };
  r.send = (b) => { r.body = b; return r; };
  return r;
}

test('the link a callback sent is there for the same callback from the browser that started it, and only that', () => {
  const me = newStarter('state-a', true);
  rememberAppLink('state-a', 'app://oidc-callback/?code=one', me.hash);
  assert.equal(recentAppLink('state-a', me.value), 'app://oidc-callback/?code=one');
  assert.equal(recentAppLink('state-b', me.value), null);
  assert.equal(recentAppLink('', me.value), null);
  assert.equal(recentAppLink(undefined, me.value), null);
  // The state alone, or someone else's cookie, shows nothing.
  assert.equal(recentAppLink('state-a'), null);
  assert.equal(recentAppLink('state-a', ''), null);
  assert.equal(recentAppLink('state-a', me.hash), null);
  assert.equal(recentAppLink('state-a', newStarter('state-a', true).value), null);
});

test('a link from a callback that did not come from the starting browser is not kept', () => {
  rememberAppLink('s', 'app://oidc-callback/?code=x');
  rememberAppLink('s', 'app://oidc-callback/?code=x', null);
  rememberAppLink('s', 'app://oidc-callback/?code=x', '');
  const me = newStarter('s', true);
  assert.equal(recentAppLink('s', me.value), null);
});

test('the starting browser\'s cookie: one per sign-in, __Host- over HTTPS, checked by its hash', () => {
  const a = newStarter('state-a', true); const b = newStarter('state-b', true);
  assert.match(a.name, /^__Host-oidc_start_[A-Za-z0-9_-]{16}$/);
  assert.notEqual(a.name, b.name);
  assert.equal(a.name, starterCookieName('state-a', true));
  assert.match(starterCookieName('state-a', false), /^oidc_start_[A-Za-z0-9_-]{16}$/);
  assert.ok(!a.name.includes('state-a'), 'the name does not give the state away');
  assert.notEqual(a.value, newStarter('state-a', true).value);
  assert.ok(isStarter(a.value, a.hash));
  assert.ok(!isStarter(b.value, a.hash));
  assert.ok(!isStarter(a.hash, a.hash));
  for (const bad of [undefined, null, '', 5, {}]) { assert.ok(!isStarter(bad, a.hash)); assert.ok(!isStarter(a.value, bad)); }
});

test('it is kept two minutes, then forgotten', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const me = newStarter('s', true);
  rememberAppLink('s', 'app://oidc-callback/?code=x', me.hash);
  t.mock.timers.tick(119_000);
  assert.ok(recentAppLink('s', me.value));
  t.mock.timers.tick(2_000);
  assert.equal(recentAppLink('s', me.value), null);
});

test('at most 500 are kept; the oldest goes first', () => {
  const me = newStarter('any', true);
  for (let i = 0; i < 501; i++) rememberAppLink(`s${i}`, `app://oidc-callback/?code=${i}`, me.hash);
  assert.equal(recentAppLink('s0', me.value), null);
  assert.equal(recentAppLink('s1', me.value), 'app://oidc-callback/?code=1');
  assert.equal(recentAppLink('s500', me.value), 'app://oidc-callback/?code=500');
});

test('the page holds the link as a button, escaped, and nothing else can run or load', () => {
  const res = fakeRes();
  sendAppLinkPage(res, 'app://oidc-callback/?error=a"b<c>&d', 'Some<App>');
  assert.equal(res.code, 200);
  assert.match(res.body, /<a href="app:\/\/oidc-callback\/\?error=a&quot;b&lt;c&gt;&amp;d">Open Some&lt;App&gt;<\/a>/);
  assert.doesNotMatch(res.body, /<script/i);
  assert.match(res.headers['Content-Security-Policy'], /default-src 'none'/);
  assert.match(res.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
});

test('the callback offers it again, and never the older apps\' link that carries the session', () => {
  const src = readFileSync(new URL('../server/routes/oidc.js', import.meta.url), 'utf8');
  const cb = src.slice(src.indexOf('async function handleCallback'));
  assert.match(cb, /if \(!stored\) \{[\s\S]*?recentAppLink\(state, req\.cookies\?\.\[starterCookieName\(state, _overHttps\(req\)\)\]\)[\s\S]*?sendAppLinkPage\(res, again, '[A-Za-z]+'\)[\s\S]*?Invalid or expired state/);
  // Every app link but the session one goes through toApp, which keeps it.
  const raw = [...cb.matchAll(/res\.redirect\(`[a-z]+:\/\/oidc-callback/g)];
  assert.equal(raw.length, 0, 'no app link bypasses toApp');
  assert.ok([...cb.matchAll(/toApp\(`[a-z]+:\/\/oidc-callback\/\?code=/g)].length === 1, 'the code link is kept');
  assert.match(cb, /let deepLink = `[a-z]+:\/\/oidc-callback\/\?token=/);
  assert.match(cb, /return res\.redirect\(deepLink\);/, 'the session link is sent once and not kept');
  assert.doesNotMatch(cb, /toApp\(deepLink\)/);
  assert.match(cb, /const fromStarter = isStarter\(req\.cookies\?\.\[starterCookieName\(state, _overHttps\(req\)\)\], stored\.starter\);/, 'the callback checks it came from the starting browser');
  assert.match(cb, /const toApp = \(link\) => \{ if \(fromStarter\) rememberAppLink\(state, link, stored\.starter\); return res\.redirect\(link\); \};/, 'toApp keeps the link, for the starting browser only, before redirecting');
});
