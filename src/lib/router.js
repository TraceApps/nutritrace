/**
 * router.js: svelte-spa-router's current location and querystring as stores.
 *
 * The router keeps them in rune state, which `$location` in the app's
 * components can't follow. One store serves both, so a component never sees a
 * new querystring with the previous location. They change along with the
 * router itself: from a hashchange listener they came a moment later, and every
 * page loaded twice.
 */
import { derived, toStore } from 'svelte/store';
import { router } from 'svelte-spa-router';

const loc = toStore(() => router.loc);

export const location = derived(loc, ($loc) => $loc.location);
export const querystring = derived(loc, ($loc) => $loc.querystring);
