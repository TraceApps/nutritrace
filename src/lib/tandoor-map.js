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

/** An amount in the type's unit, in NutriTrace's unit for that nutrient. */
function _convert(amount, type, key) {
  const from = String(type.unit || '').trim().toLowerCase();
  if (key === 'calories') {
    const kj = Number(type.fdc_id) === USDA_KJ_ID || from === 'kj';
    return kj ? amount / 4.184 : amount;
  }
  const to = (UNIT_OF[key] || 'g').toLowerCase();
  if (MASS[from] && MASS[to]) return amount * MASS[from] / MASS[to];
  return amount;
}

/**
 * { nutrition, basis, incomplete } for a full recipe from GET /api/recipe/<id>/.
 * `propertyTypes` (GET /api/property-type/) gives food_properties their
 * fdc_id, which those entries do not carry. basis is 'food', 'recipe',
 * 'legacy' or null (no nutrition at all); incomplete is true when some
 * ingredient's food has no value (Tandoor shows the same warning).
 */
export function tandoorNutrition(recipe, propertyTypes = []) {
  const servings = _num(recipe?.servings) > 0 ? _num(recipe.servings) : 1;
  const types = new Map((propertyTypes || []).map(t => [Number(t.id), t]));
  const food = Object.values(recipe?.food_properties || {});
  const own = Array.isArray(recipe?.properties) ? recipe.properties : [];
  const foodHasValues = food.some(p => _num(p.total_value) > 0);
  const foodMissing = food.some(p => p.missing_value);
  const useOwn = own.length > 0 && (!foodHasValues || foodMissing);

  const nutrition = {};
  let carbsByDifference = false;
  const add = (type, amount) => {
    const key = tandoorTypeKey(type);
    if (!key || !Number.isFinite(amount)) return;
    nutrition[key] = _round((nutrition[key] || 0) + _convert(amount, type, key));
    if (key === 'carbohydrates' && Number(type.fdc_id) === FDC_CARBS_BY_DIFFERENCE) carbsByDifference = true;
  };

  let basis = null;
  if (useOwn) {
    basis = 'recipe';
    for (const p of own) add(p.property_type, _num(p.property_amount));
  } else if (foodHasValues) {
    basis = 'food';
    for (const p of food) {
      const type = { ...(types.get(Number(p.id)) || {}), name: p.name, unit: p.unit };
      add(type, _num(p.total_value) / servings);
    }
  } else if (recipe?.nutrition) {
    const n = recipe.nutrition;
    const legacy = { calories: n.calories, proteins: n.proteins, fat: n.fats, carbohydrates: n.carbohydrates };
    for (const [key, v] of Object.entries(legacy)) {
      if (Number.isFinite(_num(v))) nutrition[key] = _round(_num(v));
    }
    if (Object.keys(nutrition).length) basis = 'legacy';
  }

  _netCarbs(nutrition, carbsByDifference);
  return { nutrition, basis, incomplete: basis === 'food' && foodMissing };
}

// Net carbs, as NutriTrace stores them (mapUsdaFood does the same for 1005).
function _netCarbs(nutrition, carbsByDifference) {
  if (carbsByDifference && nutrition.fiber != null && nutrition.carbohydrates != null) {
    const net = Math.max(nutrition.carbohydrates - nutrition.fiber, nutrition.sugars || 0);
    nutrition.carbohydrates = _round(net);
  }
}

const _byOrder = (a, b) => (_num(a?.order) || 0) - (_num(b?.order) || 0);

/**
 * The recipe's ingredients as NutriTrace ingredient rows ({ name, portion,
 * unit, quantity: 1, nutrition }), each with the nutrition of its
 * own amount. Worked out as Tandoor works out food_properties
 * (cookbook/helper/property_helper.py): a food has its values per
 * properties_food_amount of properties_food_unit, and the conversions
 * Tandoor sends with each ingredient give the ingredient's amount in that
 * unit. food_values cannot be used here: they are per food, summed over
 * every ingredient using it. A value Tandoor cannot work out (no conversion
 * to the food's unit, or the food has none) is left out, as Tandoor leaves
 * it out of its total. Headings and lines with no food are skipped.
 */
export function tandoorIngredients(recipe) {
  const rows = [];
  for (const step of [...(recipe?.steps || [])].sort(_byOrder)) {
    for (const ing of [...(step?.ingredients || [])].sort(_byOrder)) {
      const food = ing?.food;
      if (!food || ing.is_header) continue;
      const basisUnit = food.properties_food_unit?.name;
      const basisAmount = _num(food.properties_food_amount);
      const conv = basisUnit
        ? (ing.conversions || []).find(c => c?.unit === basisUnit && Number.isFinite(_num(c.amount)))
        : null;
      const nutrition = {};
      let carbsByDifference = false;
      if (conv && basisAmount > 0) {
        for (const p of food.properties || []) {
          const type = p?.property_type;
          const key = tandoorTypeKey(type);
          const value = _num(p?.property_amount);
          if (!key || !Number.isFinite(value)) continue;
          nutrition[key] = _round((nutrition[key] || 0) + _convert(_num(conv.amount) / basisAmount * value, type, key));
          if (key === 'carbohydrates' && Number(type.fdc_id) === FDC_CARBS_BY_DIFFERENCE) carbsByDifference = true;
        }
        _netCarbs(nutrition, carbsByDifference);
      }
      const amount = _num(ing.amount);
      const counted = !ing.no_amount && amount > 0;
      rows.push({
        name: String(food.name || ing.original_text || '').slice(0, 200),
        portion: counted ? Math.round(amount * 1000) / 1000 : 1,
        unit: counted ? String(ing.unit?.name || '').slice(0, 16) : '',
        quantity: 1,
        nutrition,
      });
    }
  }
  return rows;
}
