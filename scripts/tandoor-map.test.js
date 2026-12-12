/**
 * A Tandoor recipe's nutrition per serving (src/lib/tandoor-map.js), from
 * real Tandoor 2.7.9 responses (fixtures/tandoor-2.7.9.json).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tandoorNutrition, tandoorTypeKey } from '../src/lib/tandoor-map.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/tandoor-2.7.9.json', import.meta.url), 'utf8'));
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-3, `${a} is not ${b}`);

test('nutrition worked out from the foods is for the whole recipe: divided by its servings', () => {
  const { nutrition, basis, incomplete } = tandoorNutrition(fx.recipes.food, fx.property_types);
  assert.equal(basis, 'food');
  // 400 g tofu (144 kcal/100 g) + 30 g soy sauce (53 kcal/100 g) = 591.9 kcal, 2 servings.
  near(nutrition.calories, 295.95);
  near(nutrition.proteins, (69.2 + 2.43) / 2);
  near(nutrition.sodium, (56 + 1647.9) / 2);   // mg, as Tandoor and NutriTrace both keep it
  // Soy sauce has no fat value: Tandoor flags it, and so does the result.
  assert.equal(incomplete, true);
});

test('carbohydrate by difference (FDC 1005) becomes net carbs, as the USDA source does', () => {
  const { nutrition } = tandoorNutrition(fx.recipes.food, fx.property_types);
  // (11.2 + 1.47) / 2 total, less (9.2 / 2) fiber.
  near(nutrition.carbohydrates, (11.2 + 1.47) / 2 - 9.2 / 2);
});

test('nutrition typed onto the recipe is per serving already', () => {
  const { nutrition, basis, incomplete } = tandoorNutrition(fx.recipes.recipe, fx.property_types);
  assert.equal(basis, 'recipe');
  assert.equal(nutrition.calories, 210);
  assert.equal(nutrition.sugars, 25);          // Tandoor's sugar type is FDC 1063
  assert.equal(nutrition.carbohydrates, 31);   // 38 less 7 fiber
  assert.equal(incomplete, false);
});

test('the recipe\'s own values win when an ingredient lacks one, as on Tandoor\'s page', () => {
  const both = { ...fx.recipes.food, properties: fx.recipes.recipe.properties };
  assert.equal(tandoorNutrition(both, fx.property_types).basis, 'recipe');
  const complete = {
    ...both,
    food_properties: Object.fromEntries(Object.entries(fx.recipes.food.food_properties)
      .map(([k, v]) => [k, { ...v, missing_value: false }])),
  };
  assert.equal(tandoorNutrition(complete, fx.property_types).basis, 'food');
});

test('a recipe with no nutrition at all gives none', () => {
  assert.deepEqual(tandoorNutrition(fx.recipes.none, fx.property_types), { nutrition: {}, basis: null, incomplete: false });
});

test('Tandoor\'s older nutrition block is read when nothing else is there', () => {
  const r = { ...fx.recipes.none, nutrition: { calories: '420', proteins: '12', fats: '18', carbohydrates: '50' } };
  assert.deepEqual(tandoorNutrition(r).nutrition, { calories: 420, proteins: 12, fat: 18, carbohydrates: 50 });
});

test('types are matched by FDC id, then by name; units are converted', () => {
  assert.equal(tandoorTypeKey({ fdc_id: 1093, name: 'Natrium' }), 'sodium');
  assert.equal(tandoorTypeKey({ fdc_id: null, name: ' Dietary Fiber ' }), 'fiber');
  assert.equal(tandoorTypeKey({ fdc_id: null, name: 'Mood' }), null);
  const r = {
    servings: 1, food_properties: {}, nutrition: null,
    properties: [
      { property_amount: 1.2, property_type: { name: 'Sodium', unit: 'g', fdc_id: 1093 } },
      { property_amount: 836.8, property_type: { name: 'Energy', unit: 'kJ', fdc_id: 1062 } },
    ],
  };
  const { nutrition } = tandoorNutrition(r);
  near(nutrition.sodium, 1200);
  near(nutrition.calories, 200);
});
