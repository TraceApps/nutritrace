/**
 * The Diary's macro goals and nutrient bars follow the day's calorie goal.
 *
 * A Dynamic goal (yesterday's burn) or Adaptive one arrives after the page
 * opens. Svelte reruns a `$:` line only for the variables it names, so a
 * helper that read `caloriesGoal` by itself left percent macros at the fixed
 * goal, and the bars never used the day's goal at all. Diary has no component
 * harness: the helper is run for real, the wiring is read from the source.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveGoalFor } from '../src/lib/goal-resolver.js';

const src = readFileSync(new URL('../src/routes/Diary.svelte', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const helper = src.match(/function _macroGoal\([^)]*\) \{[\s\S]*?\n {2}\}\n/)[0];
const every = v => ({ sharedGoal: true, isPercent: true, days: Array(7).fill(v), max: v });
const goals = { calories: { sharedGoal: true, max: 2000 }, proteins: every(30), carbohydrates: every(40), fat: every(30) };
const macroGoal = new Function('$goals', 'resolveGoalFor', `${helper}; return _macroGoal;`)(goals, resolveGoalFor);

test('percent macros convert against the calorie goal they are given', () => {
  assert.equal(macroGoal('proteins', '2026-12-23', 2650), 199);
  assert.equal(macroGoal('carbohydrates', '2026-12-23', 2650), 265);
  assert.equal(macroGoal('fat', '2026-12-23', 2650), 88);
  assert.equal(macroGoal('proteins', '2026-12-23', 2000), 150);
});

test('every use names the calorie goal, so it reruns when that changes', () => {
  assert.doesNotMatch(helper, /caloriesGoal/);
  const calls = [...src.matchAll(/(?<!function )_macroGoal\(([^)]*)\)/g)].map(m => m[1]);
  assert.ok(calls.length >= 5);
  for (const args of calls) assert.match(args, /\bcaloriesGoal\b/, args);
});

test('the nutrient bars use the day\'s goals, not the fixed one', () => {
  const bars = src.match(/\$: nutritionBarItems = \(\(\) => \{[\s\S]*?\n {2}\}\)\(\);/)[0];
  assert.match(bars, /n\.id === 'calories' \? caloriesGoalAdjusted : _macroGoal\(/);
  assert.doesNotMatch(bars, /resolveGoalFor\(\$goals\.calories/);
});
