/**
 * From cooktrace#114: Trace could log food but not see or change the Foods
 * library. get_foods lists it with ids; update_foods renames or tidies many
 * foods in one call, each saved whole with only the asked-for fields
 * changed (a partial save would clear its photo and categories).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');

test('Trace offers get_foods and update_foods, and runs them', () => {
  const chat = read('../src/lib/aiChat.js');
  assert.match(chat, /name: 'get_foods'/);
  assert.match(chat, /name: 'update_foods'/);
  const trace = read('../src/components/ai/Trace.svelte');
  const handler = trace.slice(trace.indexOf("case 'update_foods'"), trace.indexOf("case 'get_meals'"));
  assert.match(handler, /const food = await NtApi\.getFood\(id\);/, 'read whole');
  assert.match(handler, /\.\.\.food, \.\.\.patch,/, 'saved whole, with the change');
  assert.match(handler, /changed_fields:/, 'only the asked-for fields count as changed');
  const list = trace.slice(trace.indexOf("case 'get_foods'"), trace.indexOf("case 'update_foods'"));
  assert.match(list, /foldText\(/, 'search ignores accents');
});
