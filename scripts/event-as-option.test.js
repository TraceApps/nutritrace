import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// `on:click={start}` calls start(event). When start's first parameter is an
// option, such as `start(waitForTap = false)`, the event turns the option on.
// Handlers that take the event name it e, ev, event or evt.
// Destructured options are fine: an event has none of those names.
test('no option parameter is filled by the event that calls the handler', () => {
  const files = readdirSync('src', { recursive: true }).filter(f => f.endsWith('.svelte'));
  assert.ok(files.length > 50);
  const bad = [];
  for (const f of files) {
    const text = readFileSync(`src/${f}`, 'utf8');
    for (const [, name] of text.matchAll(/\bon:?[a-z|:]+=\{([A-Za-z_$][\w$]*)\}/g)) {
      const def = text.match(new RegExp(`(?:function ${name.replace(/\$/g, '\\$')}\\s*\\(|(?:const|let) ${name.replace(/\$/g, '\\$')} = (?:async )?\\()\\s*([^)]*)`));
      const first = def?.[1].split(',')[0].trim();
      if (first && !/^(_?e|_?ev|_?evt|_?event)\b/.test(first) && !first.startsWith('{')) bad.push(`${f}: ${name}(${first})`);
    }
  }
  assert.deepEqual([...new Set(bad)], []);
});
