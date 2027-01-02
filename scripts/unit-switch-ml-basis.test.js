/**
 * Switching a food's unit from grams to ounces kept its calories when the
 * food's nutrition is per 100 ml. Open Food Facts serves a product labeled
 * per 100 ml as "100 g" with nutrition_basis 'ml', so the add sheet opened
 * on 100 g; 100 oz then showed the calories of 100 g, and 4 oz 4/100 of
 * them. The Diary's edit sheet did the same (diary items carry the basis).
 *
 * Grams and milliliters met with no density, so scaleFactor fell through
 * to the bare ratio of the two numbers. Before nutrition_basis (rc.50) it
 * bridged them with 1 ml ≈ 1 g, and the add sheet's warning still says it
 * does. It does again; a density still wins when the food has one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scaleFactor, canScale, servingInBase, nutritionForPortion } from '../src/lib/units.js';

const near = (got, want, msg) => assert.ok(Math.abs(got - want) < 1e-9, `${msg}: ${got}, want ${want}`);

// As mapOffProduct imports a product labeled per 100 ml.
const drink = { portion: 100, unit: 'g', nutrition_basis: 'ml' };
// A saved drink, served in milliliters.
const kombucha = { portion: 473, unit: 'ml', nutrition_basis: 'ml' };

test('grams to ounces on a per-100 ml food converts the amount', () => {
  near(scaleFactor(100, 'g', 100, 'oz', drink), 28.3495, '100 g -> 100 oz');
  near(scaleFactor(100, 'g', 4, 'oz', drink), 4 * 28.3495 / 100, '100 g -> 4 oz');
  near(scaleFactor(100, 'g', 1, 'lb', drink), 4.53592, '100 g -> 1 lb');
});

test('milliliters to a mass unit, and back, on a per-100 ml food', () => {
  near(scaleFactor(473, 'ml', 8, 'oz', kombucha), 8 * 28.3495 / 473, '473 ml -> 8 oz');
  near(scaleFactor(8, 'oz', 473, 'ml', kombucha), 473 / (8 * 28.3495), '8 oz -> 473 ml');
  // Volume to volume never needed the bridge.
  near(scaleFactor(473, 'ml', 8, 'fl oz', kombucha), 8 * 29.574 / 473, '473 ml -> 8 fl oz');
});

test('a per-100 g food picked in a volume unit bridges the same way', () => {
  const rice = { portion: 100, unit: 'g', nutrition_basis: 'g' };
  near(scaleFactor(100, 'g', 250, 'ml', rice), 2.5, '100 g -> 250 ml');
  near(scaleFactor(100, 'g', 1, 'cup', rice), 2.36588, '100 g -> 1 cup');
});

test('a household unit on a per-100 ml food with no density: its grams, as milliliters', () => {
  const soda = { ...drink, alt_units: [{ abbr: 'can', grams: 355 }] };
  near(scaleFactor(1, 'can', 100, 'g', soda), 100 / 355, '1 can -> 100 g');
  near(scaleFactor(100, 'g', 2, 'can', soda), 710 / 100, '100 g -> 2 cans');
});

test('the answer matches servingInBase, which the Per 100 column uses', () => {
  for (const [portion, unit] of [[4, 'oz'], [1, 'lb'], [250, 'ml'], [2, 'tbsp']]) {
    const want = servingInBase(portion, unit, drink).amount / servingInBase(100, 'g', drink).amount;
    near(scaleFactor(100, 'g', portion, unit, drink), want, `100 g -> ${portion} ${unit}`);
  }
});

test('a density still wins over the 1 ml ≈ 1 g bridge', () => {
  const oil = { portion: 100, unit: 'ml', nutrition_basis: 'ml', density_g_ml: 0.92 };
  near(scaleFactor(100, 'ml', 92, 'g', oil), 1, '100 ml of oil is 92 g');
  const honey = { portion: 100, unit: 'g', nutrition_basis: 'g', density_g_ml: 1.42 };
  near(scaleFactor(100, 'g', 1, 'tbsp', honey), 14.787 * 1.42 / 100, '1 tbsp of honey');
});

test('units with no weight still take the plain ratio', () => {
  near(scaleFactor(100, 'g', 2, 'piece', drink), 2 / 100, '100 g -> 2 pieces');
  near(scaleFactor(1, 'serving', 3, 'serving', drink), 3, '1 -> 3 servings');
});

test('canScale still calls the bridge a guess, so a saved food is not rewritten on it', () => {
  assert.equal(canScale('g', 'ml', drink), false);
  assert.equal(canScale('can', 'ml', { ...drink, alt_units: [{ abbr: 'can', grams: 355 }] }), false);
  assert.equal(canScale('ml', 'oz', kombucha), false);
  assert.equal(canScale('g', 'oz', { nutrition_basis: 'g' }), true);
  assert.equal(canScale('ml', 'g', { nutrition_basis: 'ml', density_g_ml: 1.03 }), true);
});

test('weight to weight is exact on a per-100 ml food, so Trace can log it in ounces', () => {
  assert.equal(canScale('g', 'oz', drink), true);
  assert.equal(canScale('can', 'oz', { ...drink, alt_units: [{ abbr: 'can', grams: 355 }] }), true);
  const juice = { ...drink, nutrition: { calories: 45 } };
  near(nutritionForPortion(juice, 4, 'oz').calories, 45 * 4 * 28.3495 / 100, '4 oz of juice');
  assert.equal(canScale('g', 'piece', drink), false);
});
