/**
 * Sign-in provider logos on the Android app's setup screen and Settings,
 * Server Connection, are placed on the server being signed in to
 * (src/lib/provider-logo.js), not the saved one, which there is none of or
 * a previous one. The same test is in all four Trace apps.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { providerLogo } from '../src/lib/provider-logo.js';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('a logo on the server being signed in to gets that server, and nothing else changes', () => {
  const server = 'https://trace.example.com';
  assert.equal(providerLogo(server, '/uploads/logo.png'), 'https://trace.example.com/uploads/logo.png');
  assert.equal(providerLogo(server + '/', 'uploads/logo.png'), 'https://trace.example.com/uploads/logo.png');
  assert.equal(providerLogo('https://trace.example.com/notes/', '/uploads/logo.png'), 'https://trace.example.com/notes/uploads/logo.png', 'a server under a path');
  assert.equal(providerLogo(server, 'https://idp.example.com/logo.svg'), 'https://idp.example.com/logo.svg');
  assert.equal(providerLogo(server, '/icons/sso/authentik.svg'), '/icons/sso/authentik.svg', 'the preset icons ship in the app');
  const svg = 'data:image/svg+xml;base64,PHN2Zy8+';
  assert.equal(providerLogo(server, svg), svg, 'a data: logo as it is');
  assert.equal(providerLogo(server, ''), '');
  assert.equal(providerLogo(server, null), '');
  assert.equal(providerLogo('', '/uploads/logo.png'), '/uploads/logo.png', 'no server: as it is');
});

test('a plain-HTTP server goes through the app on Android, as every server picture does', () => {
  // Off Android (this test) the address is as it is; on Android the shared
  // rewrite (server-media.js, tested in server-media.test.js) applies.
  assert.equal(providerLogo('http://192.168.1.20:3000', '/uploads/logo.png'), 'http://192.168.1.20:3000/uploads/logo.png');
  const src = read('../src/lib/provider-logo.js');
  assert.match(src, /return serverMediaUrl\(base \+/);
  assert.match(src, /return serverMediaUrl\(logo\)/);
});

test('the setup screen and Server Connection use it; nothing builds a logo by hand', () => {
  assert.match(read('../src/routes/NativeSetup.svelte'), /<img src=\{providerLogo\(validatedUrl, p\.logo_url\)\}/);
  const files = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.svelte')) files.push(p);
    }
  };
  walk(new URL('../src', import.meta.url).pathname);
  let serverConnection = 0;
  for (const f of files) {
    const s = readFileSync(f, 'utf8');
    const beforeSignIn = /NativeSetup|ServerConnection|Settings\.svelte$/.test(f);
    for (const m of s.matchAll(/<img src=\{([^}]*\.logo_url[^}]*)\}/g)) {
      const expr = m[1];
      if (/^providerLogo\(/.test(expr)) { if (/ServerConnection|Settings\.svelte$/.test(f)) serverConnection++; continue; }
      // Screens shown only with a server saved (sign-in, profile, sign-in settings) use the shared resolver.
      assert.match(expr, /^resolveAssetUrl\([\w.]*logo_url\)$/, `${f}: ${expr}`);
      assert.ok(!beforeSignIn, `${f}: a logo shown before the server is saved must use providerLogo`);
    }
  }
  assert.ok(serverConnection >= 1, 'Settings, Server Connection uses providerLogo');
});

test('shared copies match the other Trace apps', () => {
  assert.equal(createHash('sha256').update(read('../src/lib/provider-logo.js')).digest('hex'),
    '3b4b8a68ab50d13a21aaebcbc277824419ca0855cddb515ce2f9f1a5076f0c33');
});
