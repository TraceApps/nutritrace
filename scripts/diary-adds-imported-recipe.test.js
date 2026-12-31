/**
 * Adding a recipe from another app to the diary adds it. The diary's picker
 * is the Foods page in pick mode, and picking a CookTrace recipe there used
 * to open the import editor, whose Save only saved it to the recipes: you
 * had to import a recipe, then pick your copy, before it could be logged.
 * Now picking one in the diary imports it as the editor would save it
 * untouched (or uses the copy imported before) and logs it the way a saved
 * recipe is logged. Picking one anywhere else is still the import: the
 * editor opens. All lists an imported recipe once, as the copy.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/routes/Foods.svelte', import.meta.url), 'utf8');
const fn = src.slice(src.indexOf('async function _pickExternalRecipe('), src.indexOf('// Pull a single CookTrace pantry row'));

test('in the diary, an external recipe is added; elsewhere the import editor opens', () => {
  assert.match(fn, /if \(!pickMode\) return openMealEditor\(mapped, true\);/);
  // The copy imported before, by its source, else a new one saved as the editor would.
  assert.match(fn, /list\.find\(r => r\.source_app === mapped\.source_app\s*&& r\.source_external_id === mapped\.source_external_id\)/);
  // Read again before a copy is made: saving over one the screen didn't know of would undo its changes.
  assert.match(fn, /let mine = copyIn\(localRecipes\) \|\| copyIn\(await NtApi\.getRecipes\(\)\);/);
  assert.match(fn, /await NtApi\.createMeal\(importedRecipeToSave\(mapped\)\)/);
  // Then logged as a saved recipe is: one serving, or the quantity prompt.
  assert.match(fn, /return pickFood\(mine\);/);
  assert.match(src, /await _pickExternalRecipe\(CookTrace\.mapRecipe\(full\)\);/);
  assert.doesNotMatch(src, /const mapped = CookTrace\.mapRecipe\(full\);\s*openMealEditor\(mapped, true\);/);
});

test('All lists a recipe imported before once, as the copy', () => {
  assert.match(src, /\$: _importedKeys = new Set\(localRecipes\s*\.filter\(r => r\.source_app && r\.source_external_id\)\s*\.map\(r => `\$\{r\.source_app\}:\$\{r\.source_external_id\}`\)\);/);
  assert.match(src, /\(cooktraceResults \|\| \[\]\)\.filter\(item => !_importedKeys\.has\(`cooktrace:recipe:\$\{item\.id\}`\)\)/);
});

test('Tandoor\'s recipes are picked the same way', () => {
  assert.match(src, /const \{ _missing, \.\.\.mapped \} = Tandoor\.mapRecipe\(full\);[\s\S]{0,600}await _pickExternalRecipe\(mapped\);/);
  assert.match(src, /\(tandoorResults \|\| \[\]\)\.filter\(item => !_importedKeys\.has\(`tandoor:recipe:\$\{item\.id\}`\)\)/);
});
