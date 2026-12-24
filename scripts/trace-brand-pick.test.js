/**
 * Trace offers Open Food Facts candidates by name and brand, and logs the one
 * asked for by brand and name: several brands share "Unsweetened Almond Milk".
 * The picking lines are lifted out of Trace.svelte and run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { foldText } from '../src/lib/search-text.js';
import { offBrandName } from '../src/lib/off-brands.js';

const src = readFileSync(new URL('../src/components/ai/Trace.svelte', import.meta.url), 'utf8');
const cut = (from, to) => { const a = src.indexOf(from); assert.ok(a > 0, from); return src.slice(a, src.indexOf(to, a)); };
const setup = cut('const _norm = s => foldText(s).trim();', 'let localFoods = [];');
const local = cut('const _plain = s =>', 'if (exactLocal.length === 1)');
const off = cut('const exactOff = ', 'const pickedOff');
const run = (foodQuery, localFoods, offHits) => new Function('foldText', 'offBrandName', 'foodQuery', 'localFoods', 'offHits',
  `${setup}\n${local}\n${off}\nreturn { exactLocal, exactOff };`)(foldText, offBrandName, foodQuery, localFoods, offHits);

const kirkland = { name: 'Unsweetened Almond Milk', brand: 'Kirkland' };
const silk = { name: 'Unsweetened Almond Milk', brand: 'Silk' };

test('brand and name pick that brand', () => {
  assert.equal(run('silk unsweetened almond milk', [], [kirkland, silk]).exactOff, silk);
});
test('the bare name still picks the first with that name', () => {
  assert.equal(run('Unsweetened Almond Milk', [], [kirkland, silk]).exactOff, kirkland);
});
test('a food saved before is found by brand and name, not saved twice', () => {
  assert.deepEqual(run('Silk Unsweetened Almond Milk', [kirkland, silk], []).exactLocal, [silk]);
});
test('also when it was saved with the brand as the index writes it', () => {
  const old = { name: 'Unsweetened Almond Milk', brand: 'xx:silk' };
  assert.deepEqual(run('Silk Unsweetened Almond Milk', [old], []).exactLocal, [old]);
});
test('a product named exactly so goes before a brand and name that add up to it', () => {
  const named = { name: 'Organic Milk', brand: 'Farm' };
  assert.equal(run('organic milk', [], [{ name: 'Milk', brand: 'Organic' }, named]).exactOff, named);
});
test('Trace is told to answer with the brand', () => {
  assert.match(src, /call log_food again with its brand followed by its exact name/);
  assert.match(src, /then call log_food again with its brand followed by its name/);
});
