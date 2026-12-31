import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

// Svelte 5 compat shim — keep treating the codebase as Svelte 4.
// `componentApi: 4` makes `new App({ target })` in main.js work
// (Svelte 5's new default expects `mount(App, ...)` from 'svelte'
// instead). `runes: false` forces every file into legacy reactive
// mode regardless of script content, so the compiler doesn't
// auto-promote `$:` reactives in App.svelte to `$effect()` calls
// that fire during component construction and throw `effect_orphan`
// — that throw was surfacing to the user as the "Database Error"
// fallback in main.js (the catch was catching App's synchronous
// throw, NOT a real DB failure).
//
// `compatibility.componentApi` lives INSIDE `compilerOptions`, not
// as a sibling top-level key. (Hit that the first time around.)
//
// To migrate a single component to runes later, add
// `<svelte:options runes />` to that file.
// Svelte 5.64 started marking Svelte 4 syntax as deprecated, one notice per
// `on:click`, `class:` and `use:` in the app (about 2,000 a build). They say
// nothing is wrong, only that this syntax will go one day, and they bury the
// warnings that matter. Listed by name so a new kind still shows up.
const SVELTE4_SYNTAX_NOTICES = new Set([
  'legacy_mode_deprecated', 'options_deprecated_component_api', 'event_directive_deprecated',
  'class_directive_deprecated', 'action_deprecated', 'slot_element_deprecated', 'slot_attribute_deprecated',
  'svelte_fragment_deprecated', 'svelte_component_deprecated', 'script_context_deprecated',
]);

export default {
  preprocess: vitePreprocess(),
  compilerOptions: {
    runes: false,
    compatibility: { componentApi: 4 },
    warningFilter: warning => !SVELTE4_SYNTAX_NOTICES.has(warning.code),
  },
  vitePlugin: {
    // The router is written with runes.
    dynamicCompileOptions({ filename }) {
      if (filename.includes('/node_modules/svelte-spa-router/')) return { runes: true };
    },
  },
};
