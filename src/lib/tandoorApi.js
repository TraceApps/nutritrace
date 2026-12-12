/**
 * tandoorApi.js — Tandoor Recipes (self-hosted) integration
 * API: https://docs.tandoor.dev/ (the instance's own /docs/api/ lists it)
 * Auth: Bearer API token, made in Tandoor under Settings → API.
 *
 * All requests go through /api/tandoor/proxy (server/routes/tandoor.js),
 * like Mealie's. A recipe lands as one food per serving, as a Mealie
 * recipe does; its nutrition comes from Tandoor's properties
 * (lib/tandoor-map.js).
 */
import { DB } from './db.js';
import { apiUrl, isNative, getServerUrl, getAuthToken } from './platform.js';
import { Nutrition } from './nutrition.js';
import { tandoorNutrition } from './tandoor-map.js';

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
   * A full Tandoor recipe as the app's food: one serving, as a Mealie
   * recipe lands (portion=100, unit='serving', so diary qty = servings).
   */
  mapRecipe(recipe, propertyTypes = []) {
    const { nutrition } = tandoorNutrition(recipe, propertyTypes);
    let brand = '';
    if (recipe.source_url) {
      try { brand = new URL(recipe.source_url).hostname.replace(/^www\./, ''); } catch {}
    }
    return {
      name:      recipe.name || 'Unnamed Recipe',
      brand,
      portion:   100,
      unit:      'serving',
      quantity:  1,
      imgUrl:    this.imageUrl(recipe),
      dateTime:  new Date().toISOString(),
      categories: [],
      _source:   'tandoor',
      _tandoorId: recipe.id,
      nutrition: Nutrition.deriveSodiumSalt(nutrition),
    };
  },
};

export { Tandoor };
