/**
 * tandoorApi.js — Tandoor Recipes (self-hosted) integration
 * API: https://docs.tandoor.dev/ (the instance's own /docs/api/ lists it)
 * Auth: Bearer API token, made in Tandoor under Settings → API.
 *
 * All requests go through /api/tandoor/proxy (server/routes/tandoor.js),
 * like Mealie's. A recipe lands on the Recipes tab as a NutriTrace recipe,
 * as a CookTrace one does: its ingredients, each with its own nutrition
 * from Tandoor's properties (lib/tandoor-map.js).
 */
import { DB } from './db.js';
import { apiUrl, isNative, getServerUrl, getAuthToken } from './platform.js';
import { Nutrition } from './nutrition.js';
import { tandoorNutrition, tandoorIngredients } from './tandoor-map.js';

function _cfg() {
  const baseUrl = (DB.getSetting('tandoorBaseUrl', '') || '').replace(/\/$/, '');
  const token   = DB.getSetting('tandoorApiToken', '') || '';
  return { baseUrl, token };
}

async function _proxy(path) {
  const { baseUrl, token } = _cfg();
  if (!baseUrl || !token) return null;
  const csrf = !isNative ? localStorage.getItem('nt:csrf') : null;
  const res = await fetch(apiUrl('/api/tandoor/proxy'), {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(isNative && getServerUrl() && getAuthToken() ? { 'Authorization': `Bearer ${getAuthToken()}` } : {}),
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    },
    body: JSON.stringify({ baseUrl, token, path }),
  });
  if (!res.ok) return null;
  return res.json();
}

// The space's property types change rarely; one fetch per session.
let _typesFor = null;
let _types = null;

const Tandoor = {
  isConfigured() {
    const { baseUrl, token } = _cfg();
    return !!(baseUrl && token);
  },

  /** Search recipes by name. Returns a list of recipe overviews. */
  async search(query, page = 1) {
    return (await this.searchWithMeta(query, page, 10)).items;
  },

  /** Paginated search, the envelope Foods.svelte expects from OFF, USDA
      and Mealie. Tandoor answers { count, next, previous, results }. */
  async searchWithMeta(query, page = 1, perPage = 10) {
    if (!query) return { items: [], totalHits: 0, page, hasMore: false };
    try {
      const data = await _proxy(`/api/recipe/?query=${encodeURIComponent(query)}&page=${page}&page_size=${perPage}`);
      if (data == null) return { items: [], totalHits: 0, page, hasMore: false, failed: this.isConfigured() };
      const items = Array.isArray(data.results) ? data.results : [];
      const totalHits = typeof data.count === 'number' ? data.count : items.length;
      return { items, totalHits, page, hasMore: !!data.next };
    } catch(e) {
      console.error('[Tandoor] search failed:', e);
      return { items: [], totalHits: 0, page, hasMore: false, failed: true };
    }
  },

  /** A full recipe, with its properties and the ones its foods give. */
  async getRecipe(id) {
    if (id == null) return null;
    try {
      return await _proxy(`/api/recipe/${encodeURIComponent(id)}/`);
    } catch(e) {
      console.error('[Tandoor] getRecipe failed:', e);
      return null;
    }
  },

  /** The space's property types, for the FoodData Central id each one is. */
  async propertyTypes() {
    const { baseUrl } = _cfg();
    if (_types && _typesFor === baseUrl) return _types;
    const types = [];
    let page = 1;
    try {
      while (page <= 5) {
        const data = await _proxy(`/api/property-type/?page=${page}&page_size=100`);
        if (!data) break;
        types.push(...(Array.isArray(data.results) ? data.results : []));
        if (!data.next) break;
        page++;
      }
    } catch(e) {
      console.error('[Tandoor] property types failed:', e);
    }
    _types = types;
    _typesFor = baseUrl;
    return types;
  },

  /** Test the connection — true if the server can reach Tandoor with the token. */
  async testConnection() {
    try {
      const data = await _proxy('/api/recipe/?page=1&page_size=1');
      return data != null;
    } catch {
      return false;
    }
  },

  /** A recipe's picture, loaded by the browser directly (no CORS for <img>). */
  imageUrl(recipe) {
    const src = recipe?.image;
    if (!src) return '';
    if (/^https?:\/\//i.test(src)) return src;
    const { baseUrl } = _cfg();
    return baseUrl ? `${baseUrl}${src.startsWith('/') ? '' : '/'}${src}` : '';
  },

  /**
   * A full recipe as a NutriTrace recipe (is_recipe=1) for the MealEditor,
   * as CookTrace's are: its ingredients, each with its own nutrition
   * (tandoorIngredients), and nutrition for the whole recipe, which the
   * editor divides by servings on save. That is the ingredients' sum when
   * Tandoor works the recipe's out from its foods, else the values typed
   * onto the recipe, which are per serving (tandoorNutrition chooses as
   * Tandoor's own page does). source_app/source_external_id make a second
   * import update the first; source_url opens the recipe in Tandoor.
   */
  mapRecipe(recipe, propertyTypes = []) {
    const items = tandoorIngredients(recipe)
      .map(it => ({ ...it, nutrition: Nutrition.deriveSodiumSalt(it.nutrition) }));
    const servings = Number(recipe.servings) > 0 ? Number(recipe.servings) : 1;
    const { nutrition: perServing, basis } = tandoorNutrition(recipe, propertyTypes);
    const whole = basis === 'food'
      ? Nutrition.sum(items.map(it => Nutrition.calculate(it)))
      : Object.fromEntries(Object.entries(perServing).map(([k, v]) => [k, v * servings]));
    const { baseUrl } = _cfg();
    return {
      name:      recipe.name || 'Unnamed Recipe',
      imgUrl:    this.imageUrl(recipe),
      items,
      nutrition: Nutrition.deriveSodiumSalt(whole),
      servings,
      portion:   null,
      unit:      'g',
      source_app: 'tandoor',
      source_external_id: `recipe:${recipe.id}`,
      source_url: baseUrl && recipe.id != null ? `${baseUrl}/recipe/${recipe.id}` : null,
      _source:   'tandoor',
    };
  },
};

export { Tandoor };
