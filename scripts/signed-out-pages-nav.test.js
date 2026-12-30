/**
 * The pages someone opens signed out, from an email or a link (Forgot
 * Password, Reset Password, Accept Invite), show no app menus, as the sign-in
 * screen doesn't: the bottom tab bar showed on them, with the app's tabs to a
 * person who isn't signed in (nutritrace#368).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8');

test('the signed-out pages are the ones that skip the sign-in screen', () => {
  const list = /const AUTH_BYPASS = \[([^\]]*)\]/.exec(app);
  assert.ok(list, 'AUTH_BYPASS is defined');
  for (const page of ['/forgot-password', '/reset-password', '/accept-invite']) {
    assert.match(list[1], new RegExp(`'${page}'`), page);
  }
  assert.match(app, /needsLogin = .*!AUTH_BYPASS\.includes\(\$location\)/);
});

test('no app menus on them', () => {
  for (const name of ['showNav']) {
    const rule = new RegExp(`\\$: ${name}\\s*=([^;]*);`).exec(app);
    assert.ok(rule, `${name} is a reactive rule`);
    assert.match(rule[1], /!AUTH_BYPASS\.includes\(\$location\)/, `${name} hides the menus on the signed-out pages`);
  }
});
