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
import { rememberAppLink, recentAppLink, sendAppLinkPage, _forgetAppLinks } from '../server/lib/oidc-app-link.js';

beforeEach(() => _forgetAppLinks());

function fakeRes() {
  const r = { headers: {}, code: 0, body: '' };
  r.set = (h) => { Object.assign(r.headers, h); return r; };
  r.status = (c) => { r.code = c; return r; };
  r.send = (b) => { r.body = b; return r; };
  return r;
}

test('the link a callback sent is there for the same callback, and only that one', () => {
  rememberAppLink('state-a', 'app://oidc-callback/?code=one');
  assert.equal(recentAppLink('state-a'), 'app://oidc-callback/?code=one');
  assert.equal(recentAppLink('state-b'), null);
  assert.equal(recentAppLink(''), null);
  assert.equal(recentAppLink(undefined), null);
});

test('it is kept two minutes, then forgotten', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  rememberAppLink('s', 'app://oidc-callback/?code=x');
  t.mock.timers.tick(119_000);
  assert.ok(recentAppLink('s'));
  t.mock.timers.tick(2_000);
  assert.equal(recentAppLink('s'), null);
});

test('at most 500 are kept; the oldest goes first', () => {
  for (let i = 0; i < 501; i++) rememberAppLink(`s${i}`, `app://oidc-callback/?code=${i}`);
  assert.equal(recentAppLink('s0'), null);
  assert.equal(recentAppLink('s1'), 'app://oidc-callback/?code=1');
  assert.equal(recentAppLink('s500'), 'app://oidc-callback/?code=500');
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
  assert.match(cb, /if \(!stored\) \{[\s\S]*?recentAppLink\(state\)[\s\S]*?sendAppLinkPage\(res, again, '[A-Za-z]+'\)[\s\S]*?Invalid or expired state/);
  // Every app link but the session one goes through toApp, which keeps it.
  const raw = [...cb.matchAll(/res\.redirect\(`[a-z]+:\/\/oidc-callback/g)];
  assert.equal(raw.length, 0, 'no app link bypasses toApp');
  assert.ok([...cb.matchAll(/toApp\(`[a-z]+:\/\/oidc-callback\/\?code=/g)].length === 1, 'the code link is kept');
  assert.match(cb, /let deepLink = `[a-z]+:\/\/oidc-callback\/\?token=/);
  assert.match(cb, /return res\.redirect\(deepLink\);/, 'the session link is sent once and not kept');
  assert.doesNotMatch(cb, /toApp\(deepLink\)/);
  assert.match(cb, /const toApp = \(link\) => \{ rememberAppLink\(state, link\); return res\.redirect\(link\); \};/, 'toApp keeps the link before redirecting');
});
