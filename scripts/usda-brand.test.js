/**
 * USDA results show the brand on the package, not the company that owns it,
 * and a search that names a brand lists that brand's products first.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapUsdaFood, rankUsdaResults } from '../src/lib/usda-map.js';

const food = (description, dataType, brandName, brandOwner) => mapUsdaFood({ fdcId: 1, description, dataType, brandName, brandOwner, foodNutrients: [] });

test('the brand comes before its owner', () => {
  assert.equal(food('Almondmilk', 'Branded', 'Silk', 'Danone US LLC').brand, 'Silk');
  assert.equal(food('Popcorn', 'Branded', '', 'LesserEvil, LLC').brand, 'LesserEvil, LLC');
  assert.equal(food('Skyr', 'Branded', null, 'No Brand Owner supplied for New Zealand Data').brand, '');
  assert.equal(food('Milk', 'SR Legacy').brand, '');
});

test('a named brand goes first; other searches keep the curated foods on top', () => {
  const list = [
    food('Store almond milk', 'Branded', 'Store', 'X'), food('Silk Unsweetened Almondmilk', 'Branded', 'Silk', 'Danone US LLC'),
    food('Almond milk, unsweetened', 'Foundation'), food('SILK Unsweetened, soymilk', 'SR Legacy'),
  ];
  const names = (q) => rankUsdaResults(list, q).map(f => f.name);
  assert.deepEqual(names('silk almond milk'),
    ['Silk Unsweetened Almondmilk', 'Almond milk, unsweetened', 'SILK Unsweetened, soymilk', 'Store almond milk']);
  assert.deepEqual(names('almond milk'),
    ['Almond milk, unsweetened', 'SILK Unsweetened, soymilk', 'Store almond milk', 'Silk Unsweetened Almondmilk']);
});
