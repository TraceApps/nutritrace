/**
 * A Tandoor recipe's nutrition per serving (src/lib/tandoor-map.js), from
 * real Tandoor 2.7.9 responses (fixtures/tandoor-2.7.9.json).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tandoorNutrition, tandoorTypeKey, tandoorIngredients } from '../src/lib/tandoor-map.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/tandoor-2.7.9.json', import.meta.url), 'utf8'));
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-3, `${a} is not ${b}`);

test('nutrition worked out from the foods is for the whole recipe: divided by its servings', () => {
  const { nutrition, basis, missing } = tandoorNutrition(fx.recipes.food);
  assert.equal(basis, 'food');
  // 400 g tofu (144 kcal/100 g) + 30 g soy sauce (53 kcal/100 g) = 591.9 kcal, 2 servings.
  near(nutrition.calories, 295.95);
  near(nutrition.proteins, (69.2 + 2.43) / 2);
  near(nutrition.sodium, (56 + 1647.9) / 2);   // mg, as Tandoor and NutriTrace both keep it
  // Soy sauce has no fat value, but it has calories: nothing to name.
  assert.deepEqual(missing, []);
});

test('carbohydrate by difference (FDC 1005) becomes net carbs, as the USDA source does', () => {
  const { nutrition } = tandoorNutrition(fx.recipes.food);
  // (11.2 + 1.47) / 2 total, less (9.2 / 2) fiber.
  near(nutrition.carbohydrates, (11.2 + 1.47) / 2 - 9.2 / 2);
});

test('nutrition typed onto the recipe is per serving already', () => {
  const { nutrition, basis, missing } = tandoorNutrition(fx.recipes.recipe);
  assert.equal(basis, 'recipe');
  assert.equal(nutrition.calories, 210);
  assert.equal(nutrition.sugars, 25);          // Tandoor's sugar type is FDC 1063
  assert.equal(nutrition.carbohydrates, 31);   // 38 less 7 fiber
  assert.deepEqual(missing, []);
});

test('the recipe\'s own values win when an ingredient lacks one, as on Tandoor\'s page', () => {
  const both = { ...fx.recipes.food, properties: fx.recipes.recipe.properties };
  assert.equal(tandoorNutrition(both).basis, 'recipe');
  const complete = {
    ...both,
    food_properties: Object.fromEntries(Object.entries(fx.recipes.food.food_properties)
      .map(([k, v]) => [k, { ...v, missing_value: false }])),
  };
  assert.equal(tandoorNutrition(complete).basis, 'food');
});

test('a recipe with no nutrition at all gives none', () => {
  assert.deepEqual(tandoorNutrition(fx.recipes.none), { nutrition: {}, basis: null, missing: [] });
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

test('each ingredient carries the nutrition of its own amount; headings are skipped', () => {
  const rows = tandoorIngredients(fx.recipes.food);
  assert.deepEqual(rows.map(r => [r.name, r.portion, r.unit, r.quantity]),
    [['Tofu, extra firm', 400, 'g', 1], ['Soy sauce', 2, 'tbsp', 1]]);
  const [tofu, soy] = rows;
  near(tofu.nutrition.calories, 576);          // 400 g at 144 kcal/100 g
  near(tofu.nutrition.carbohydrates, 11.2 - 9.2);  // by difference, so net of its fiber
  near(tofu.nutrition.sodium, 56);
  // 2 tbsp is 30 g by Tandoor's own conversion, the unit the food's values are for.
  near(soy.nutrition.calories, 15.9);
  near(soy.nutrition.sodium, 1647.9);
  near(soy.nutrition.sugars, 0.12);
  // No fat value for soy sauce: left out, as Tandoor leaves it out of the total.
  assert.equal(soy.nutrition.fat, undefined);
});

test('the ingredients add up to the recipe\'s food_properties', () => {
  const rows = tandoorIngredients(fx.recipes.food);
  const sum = key => rows.reduce((t, r) => t + (r.nutrition[key] || 0), 0);
  const total = name => Object.values(fx.recipes.food.food_properties).find(p => p.name === name).total_value;
  near(sum('calories'), total('Calories'));
  near(sum('proteins'), total('Protein'));
  near(sum('sodium'), total('Sodium'));
  near(sum('fat'), total('Fat'));
});

test('an amount Tandoor cannot convert to the food\'s unit gives no values, and no amount shows as 1', () => {
  const recipe = structuredClone(fx.recipes.food);
  const [, , soy] = recipe.steps[0].ingredients;
  soy.conversions = soy.conversions.filter(c => c.unit === 'tbsp');
  soy.no_amount = true;
  const row = tandoorIngredients(recipe)[1];
  assert.deepEqual(row.nutrition, {});
  assert.equal(row.portion, 1);
  assert.equal(row.unit, '');
});

test('energy kept in both kcal and kJ counts once, on a food and on a recipe', () => {
  const kcal = { name: 'Calories', unit: 'kcal', fdc_id: 1008 };
  const kj = { name: 'Energy', unit: 'kJ', fdc_id: 1062 };
  const recipe = structuredClone(fx.recipes.food);
  for (const ing of recipe.steps[0].ingredients) {
    const own = ing.food?.properties?.find(p => p.property_type.fdc_id === 1008);
    if (own) ing.food.properties.unshift({ property_amount: own.property_amount * 4.184, property_type: kj });
  }
  near(tandoorIngredients(recipe)[0].nutrition.calories, 576);
  near(tandoorNutrition(recipe).nutrition.calories, 295.95);
  const typed = (...properties) => tandoorNutrition({ servings: 1, food_properties: {}, properties }).nutrition.calories;
  assert.equal(typed({ property_amount: 836.8, property_type: kj }, { property_amount: 200, property_type: kcal }), 200);
  // A kcal type nobody filled in doesn't hide the kJ value.
  near(typed({ property_amount: 0, property_type: kcal }, { property_amount: 836.8, property_type: kj }), 200);
});

test('ingredients Tandoor has no calories for are named, once each; one with no amount is not', () => {
  const recipe = structuredClone(fx.recipes.food);
  const egg = extra => ({ food: { name: 'Egg', properties: [] }, amount: 1, unit: null, conversions: [], order: 9, ...extra });
  recipe.steps[0].ingredients.push(egg(), egg(), egg({ food: { name: 'Salt', properties: [] }, no_amount: true, amount: 0 }));
  const { missing, nutrition } = tandoorNutrition(recipe);
  assert.deepEqual(missing, ['Egg']);
  near(nutrition.calories, 295.95);
});
