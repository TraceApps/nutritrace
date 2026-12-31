/**
 * tandoor-map.js: a Tandoor recipe's nutrition per serving, in NutriTrace's
 * nutrients. Pure, so scripts/tandoor-map.test.js runs it without a Tandoor.
 *
 * Tandoor keeps nutrition as "properties" of types each space defines
 * (Calories, Protein, ...). Its defaults carry a USDA FoodData Central
 * nutrient id (fdc_id), which is how they are matched here; a type without
 * one is matched by its English name. A recipe has them two ways, and this
 * chooses between them the way Tandoor's own recipe page does
 * (vue3/src/components/display/PropertyView.vue):
 *   - food_properties, worked out from the ingredients' foods for the whole
 *     recipe (total_value), so divided by its servings;
 *   - properties, typed onto the recipe, per serving.
 * The foods' values, unless none of them has a value, or an ingredient
 * lacks one and the recipe has its own. A recipe with neither may still
 * carry Tandoor's older nutrition block (per serving).
 *
 * tandoorIngredients gives each ingredient its own share, worked out as
 * Tandoor works out food_properties, so the rows add up to them.
 */
import { NUTRIMENTS } from './nutrition.js';
import { USDA_NUTRIENT_MAP, USDA_ENERGY_IDS, USDA_KJ_ID } from './usda-map.js';

// Tandoor's own default sugar type uses FoodData Central's 1063 "Sugars,
// Total" (cookbook/integration/mealie1.py); USDA_NUTRIENT_MAP has 2000.
const FDC_EXTRA = { 1063: 'sugars' };
// "Carbohydrate, by difference": includes fiber, see mapUsdaFood.
const FDC_CARBS_BY_DIFFERENCE = 1005;

// Types without an fdc_id: Tandoor's default names and common variants.
const NAME_KEYS = {
  calories: 'calories', energy: 'calories', kcal: 'calories',
  protein: 'proteins', proteins: 'proteins',
  fat: 'fat', fats: 'fat', 'total fat': 'fat',
  carbohydrate: 'carbohydrates', carbohydrates: 'carbohydrates', carbs: 'carbohydrates',
  sugar: 'sugars', sugars: 'sugars',
  fiber: 'fiber', fibre: 'fiber', 'dietary fiber': 'fiber',
  sodium: 'sodium', salt: 'salt', cholesterol: 'cholesterol',
  'saturated fat': 'saturated-fat', 'trans fat': 'trans-fat',
};

const MASS = { kg: 1e3, g: 1, mg: 1e-3, mcg: 1e-6, 'µg': 1e-6, ug: 1e-6 };
const UNIT_OF = Object.fromEntries(NUTRIMENTS.map(n => [n.id, n.unit]));

const _num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const _round = v => Math.round(v * 10000) / 10000;

/** Which NutriTrace nutrient a Tandoor property type is, or null. */
export function tandoorTypeKey(type) {
  if (!type) return null;
  const fdc = Number(type.fdc_id);
  if (USDA_ENERGY_IDS.includes(fdc) || fdc === USDA_KJ_ID) return 'calories';
  const byId = USDA_NUTRIENT_MAP[fdc] || FDC_EXTRA[fdc];
  if (byId) return byId;
  return NAME_KEYS[String(type.name || '').trim().toLowerCase()] || null;
}

const _isKj = type => Number(type.fdc_id) === USDA_KJ_ID || String(type.unit || '').trim().toLowerCase() === 'kj';

/** An amount in the type's unit, in NutriTrace's unit for that nutrient. */
function _convert(amount, type, key) {
  if (key === 'calories') return _isKj(type) ? amount / 4.184 : amount;
  const from = String(type.unit || '').trim().toLowerCase();
  const to = (UNIT_OF[key] || 'g').toLowerCase();
  if (MASS[from] && MASS[to]) return amount * MASS[from] / MASS[to];
  return amount;
}

// Which of two types for the same nutrient is used: one matched by its
// FoodData Central id before one matched by name, and energy in kcal before
// energy in kJ (kcal ids in the order the USDA source takes them).
function _rank(type, key) {
  const fdc = Number(type.fdc_id);
  if (key !== 'calories') return USDA_NUTRIENT_MAP[fdc] || FDC_EXTRA[fdc] ? 0 : 1;
  if (_isKj(type)) return 9;
  const i = USDA_ENERGY_IDS.indexOf(fdc);
  return i >= 0 ? i : 8;
}

/**
 * NutriTrace's nutrients from [{ type, amount }]. A space can have two types
 * for one nutrient (energy in kcal and in kJ): they say the same thing
 * twice, so one is used, never their sum. A value above zero goes before a
 * zero, which may only mean nobody filled that type in.
 */
function _nutrients(values) {
  const best = {};
  for (const { type, amount } of values) {
    const key = tandoorTypeKey(type);
    if (!key || !Number.isFinite(amount)) continue;
    const rank = _rank(type, key) + (amount > 0 ? 0 : 100);
    if (!best[key] || rank < best[key].rank) best[key] = { type, amount, rank };
  }
  const nutrition = Object.fromEntries(Object.entries(best)
    .map(([key, { type, amount }]) => [key, _round(_convert(amount, type, key))]));
  // Net carbs, as NutriTrace stores them (mapUsdaFood does the same for 1005).
  if (Number(best.carbohydrates?.type.fdc_id) === FDC_CARBS_BY_DIFFERENCE && nutrition.fiber != null) {
    nutrition.carbohydrates = _round(Math.max(nutrition.carbohydrates - nutrition.fiber, nutrition.sugars || 0));
  }
  return nutrition;
}

/**
 * { nutrition, basis, missing } for a full recipe from GET /api/recipe/<id>/:
 * nutrition per serving; basis 'food', 'recipe', 'legacy' or null (none at
 * all); missing, for 'food', the names of the ingredients Tandoor has no
 * calories for, which the total is therefore short of.
 */
export function tandoorNutrition(recipe) {
  const servings = _num(recipe?.servings) > 0 ? _num(recipe.servings) : 1;
  const food = Object.values(recipe?.food_properties || {});
  const own = Array.isArray(recipe?.properties) ? recipe.properties : [];
  const foodHasValues = food.some(p => _num(p.total_value) > 0);
  const nutrition = {};

  if (own.length > 0 && (!foodHasValues || food.some(p => p.missing_value))) {
    const values = own.map(p => ({ type: p.property_type, amount: _num(p.property_amount) }));
    return { nutrition: _nutrients(values), basis: 'recipe', missing: [] };
  }
  if (foodHasValues) {
    const missing = new Set();
    for (const ing of _lines(recipe)) {
      const values = _ingredientNutrition(ing);
      for (const [key, v] of Object.entries(values)) nutrition[key] = (nutrition[key] || 0) + v;
      if (values.calories == null && _counted(ing) && ing.food.name) missing.add(ing.food.name);
    }
    for (const key of Object.keys(nutrition)) nutrition[key] = _round(nutrition[key] / servings);
    return { nutrition, basis: 'food', missing: [...missing] };
  }
  const n = recipe?.nutrition || {};
  for (const [key, v] of Object.entries({ calories: n.calories, proteins: n.proteins, fat: n.fats, carbohydrates: n.carbohydrates })) {
    if (Number.isFinite(_num(v))) nutrition[key] = _round(_num(v));
  }
  return { nutrition, basis: Object.keys(nutrition).length ? 'legacy' : null, missing: [] };
}

const _byOrder = (a, b) => (_num(a?.order) || 0) - (_num(b?.order) || 0);

/** The recipe's ingredients in order, without headings and lines with no food. */
function _lines(recipe) {
  return [...(recipe?.steps || [])].sort(_byOrder)
    .flatMap(step => [...(step?.ingredients || [])].sort(_byOrder))
    .filter(ing => ing?.food && !ing.is_header);
}

const _counted = ing => !ing.no_amount && _num(ing.amount) > 0;

/**
 * An ingredient's nutrition for its own amount, worked out as Tandoor works
 * out food_properties (cookbook/helper/property_helper.py): a food has its
 * values per properties_food_amount of properties_food_unit, and the
 * conversions Tandoor sends with each ingredient give the ingredient's
 * amount in that unit. food_values cannot be used here: they are per food,
 * summed over every ingredient using it. A value Tandoor cannot work out (no
 * conversion to the food's unit, or the food has none) is left out, as
 * Tandoor leaves it out of its total.
 */
function _ingredientNutrition({ food, conversions }) {
  const unit = food.properties_food_unit?.name;
  const per = _num(food.properties_food_amount);
  const conv = unit && (conversions || []).find(c => c?.unit === unit && Number.isFinite(_num(c.amount)));
  if (!conv || !(per > 0)) return {};
  return _nutrients((food.properties || []).map(p => ({
    type: p?.property_type, amount: _num(conv.amount) / per * _num(p?.property_amount),
  })));
}

/**
 * The recipe's ingredients as NutriTrace ingredient rows ({ name, portion,
 * unit, quantity: 1, nutrition }), each with the nutrition of its own amount.
 */
export function tandoorIngredients(recipe) {
  return _lines(recipe).map(ing => ({
    name: String(ing.food.name || ing.original_text || '').slice(0, 200),
    portion: _counted(ing) ? Math.round(_num(ing.amount) * 1000) / 1000 : 1,
    unit: _counted(ing) ? String(ing.unit?.name || '').slice(0, 16) : '',
    quantity: 1,
    nutrition: _ingredientNutrition(ing),
  }));
}
