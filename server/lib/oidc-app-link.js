/**
 * The sign-in link back to the Android app, offered again (nutritrace#364).
 *
 * A single sign-on from the app ends at the callback, which answers with a
 * redirect to <app>://oidc-callback/?code=... for the app to finish. Brave
 * (and maybe other browsers) doesn't always follow a redirect to an app's
 * link: it loads the callback a second time instead, a second or two later.
 * The callback's state is single-use, so that second load said "Invalid or
 * expired state" and the app never heard back.
 *
 * So the link each app callback sent is kept for a short while, by its state,
 * and the same callback asked again answers with a page holding that link as
 * a button: a tapped link opens the app in every browser. Only links safe to
 * show twice are kept: the single-use code (worthless without the secret the
 * app holds, see /handoff), an error and "linked". Never the older apps' link
 * that carries the session itself.
 *
 * The same file in NutriTrace, CookTrace, LiftTrace and NoteTrace.
 */
import crypto from 'node:crypto';

const KEEP_MS = 2 * 60 * 1000;
const MAX_KEPT = 500;
const _sent = new Map();   // sha256(state) -> { link, until }

const _key = (state) => crypto.createHash('sha256').update(String(state)).digest('base64url');

function _sweep(now) {
  for (const [k, v] of _sent) if (v.until <= now) _sent.delete(k);
}

/** Keep the link an app callback answered with, for the same callback asked again. */
export function rememberAppLink(state, link) {
  if (!state || !link) return;
  const now = Date.now();
  _sweep(now);
  // Oldest first in a Map: past the cap, the oldest goes.
  while (_sent.size >= MAX_KEPT) _sent.delete(_sent.keys().next().value);
  _sent.set(_key(state), { link, until: now + KEEP_MS });
}

/** The link the callback with this state answered with, while it's kept. */
export function recentAppLink(state) {
  if (!state) return null;
  const hit = _sent.get(_key(state));
  if (!hit) return null;
  if (hit.until <= Date.now()) { _sent.delete(_key(state)); return null; }
  return hit.link;
}

const _esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A small page with the link back to the app as a button. */
export function sendAppLinkPage(res, link, appName) {
  const name = _esc(appName);
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.status(200).send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open ${name}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f6fa;color:#1d2430;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:22rem;margin:1.5rem;padding:2rem 1.5rem;background:#fff;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,.08);text-align:center}
h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0 0 1.5rem;color:#5b6575}
a{display:block;padding:.85rem 1rem;border-radius:12px;background:#1d2430;color:#fff;text-decoration:none;font-weight:600}
@media (prefers-color-scheme:dark){body{background:#12151b;color:#e8ebf0}main{background:#1c2029;box-shadow:none}p{color:#a3acba}a{background:#e8ebf0;color:#12151b}}
</style></head>
<body><main><h1>Back to ${name}</h1><p>Your browser didn't open ${name} by itself. Tap the button to go back to it.</p>
<a href="${_esc(link)}">Open ${name}</a></main></body></html>`);
}

/** Tests only. */
export function _forgetAppLinks() { _sent.clear(); }
