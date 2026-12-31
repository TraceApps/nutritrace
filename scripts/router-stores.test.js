import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

test('the current location comes from src/lib/router.js, in step with the router', () => {
  const src = new URL('../src/', import.meta.url);
  for (const f of readdirSync(src, { recursive: true })) {
    if (!/\.(svelte|js)$/.test(f) || f === 'lib/router.js') continue;
    const m = readFileSync(new URL(f, src), 'utf8').match(/import [^;]*\{([^}]*)\} from 'svelte-spa-router'/);
    assert.doesNotMatch(m?.[1] || '', /\b(location|querystring|router)\b/, f);
  }
  // A listener of its own answers after the router, and pages then load twice.
  assert.doesNotMatch(readFileSync(new URL('lib/router.js', src), 'utf8'), /addEventListener/);
});
