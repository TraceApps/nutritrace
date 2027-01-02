/**
 * A recipe's total weight is worked out from its ingredients. Kilograms,
 * pounds, liters and fluid ounces weren't in that table and counted as 1 g
 * each, so a recipe with 1 kg of potatoes weighed about nothing, and logging
 * 100 g of it gave far too many calories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toGrams, recipeSaveFields } from '../src/lib/recipe-rollup.js';

test('every weight and volume unit counts as what it weighs', () => {
  assert.equal(toGrams(1, 'kg'), 1000);
  assert.equal(toGrams(1, 'l'), 1000);
  assert.equal(Math.round(toGrams(1, 'lb')), 454);
  assert.equal(Math.round(toGrams(10, 'fl oz')), 296);
  assert.equal(toGrams(500, 'mg'), 0.5);
  assert.equal(toGrams(1, 'KG'), 1000);
});

test('the amounts the editor always used are unchanged', () => {
  const was = { g: 1, ml: 1, oz: 28.35, cup: 240, tbsp: 15, tsp: 5, piece: 100, serving: 100, slice: 1, '': 1 };
  for (const [unit, grams] of Object.entries(was)) assert.equal(toGrams(2, unit), 2 * grams, unit);
});

test('a recipe with a kilogram in it is saved at its real size', () => {
  const r = recipeSaveFields({ items: [{ portion: 1, unit: 'kg' }, { portion: 200, unit: 'g' }], yields: '4' });
  assert.equal(r.portion, 300);
});

test('create_meal and update_meal use the same table', () => {
  const src = readFileSync(new URL('../server/lib/mcp/_meal-items.js', import.meta.url), 'utf8');
  assert.match(src, /import \{ toGrams \} from '..\/..\/..\/src\/lib\/recipe-rollup\.js'/);
  assert.doesNotMatch(src, /function toGrams/);
});
