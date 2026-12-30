/**
 * A name, username or address in a sentence shown with {@html} is escaped:
 * written as HTML, it could change the page.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { escapeHtml } from '../src/lib/escape-html.js';

test('markup in a name stays text', () => {
  assert.equal(escapeHtml(`<img src=x onerror="a('b')">&`), '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
});

test('no {@html} sentence takes a name or address as it is', () => {
  const src = new URL('../src/', import.meta.url);
  const bad = [];
  for (const f of readdirSync(src, { recursive: true }).filter((n) => n.endsWith('.svelte'))) {
    for (const [line] of readFileSync(new URL(f.replaceAll('\\', '/'), src), 'utf8').matchAll(/\{@html \$_\([^\n]*/g)) {
      const rest = line.replace(/escapeHtml\([^)]*\)/g, '');
      if (/values: \{[^\n]*(\b(email|username|prefillEmail)\b(?!:)|\.name\b)/.test(rest)) bad.push(`${f}: ${line}`);
    }
  }
  assert.deepEqual(bad, []);
});
