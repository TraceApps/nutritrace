/**
 * goal-resolver.js
 *
 * Resolve a goal entry to its numeric target. Split into two shapes:
 *
 *   resolveGoalFor(g, dateStr):
 *     Single-day resolver, used by Diary. Returns the target for the
 *     specific calendar date `dateStr` (YYYY-MM-DD). Per-weekday goals
 *     (sharedGoal === false with `days[]` populated) resolve to
 *     days[weekday]; shared goals fall through to max ?? min.
 *
 *   resolveRangeGoal(g):
 *     Range resolver, used by Statistics. Returns a single representative
 *     target for a period. Per-weekday goals resolve to the AVERAGE of
 *     days[] because Statistics summarises a range and a "vs goal" chip
 *     against the weekly PEAK is misleading (mixed-target users would
 *     read under-target days as on-target). Shared goals fall through.
 *
 * Bug context: #203. Goals.svelte's saveGoal() stores the weekly PEAK
 * in g.max / g.min even when sharedGoal === false, treating max/min as
 * an aggregate cache alongside the authoritative g.days[]. Every reader
 * that reached for `g.max ?? g.min` was silently seeing the peak, so
 * Diary's Remaining and Statistics' Goal line were wrong on every
 * non-peak weekday.
 */

/**
 * Resolve a goal entry to the target for one specific calendar date.
 * Returns a positive number, 0, or null when the entry has no usable
 * target. Never throws: bad input returns null and callers can fall
 * back to their own default (e.g. 2000 kcal).
 *
 * @param {object|null|undefined} g       Goal entry from the goals store.
 * @param {string|null|undefined} dateStr YYYY-MM-DD (local calendar date).
 * @returns {number|null}
 */
export function resolveGoalFor(g, dateStr) {
  if (!g) return null;
  if (g.sharedGoal !== false) {
    return g.max ?? g.min ?? null;
  }
  if (Array.isArray(g.days) && g.days.length === 7 && dateStr) {
    // Parse as local midnight so getDay() reads the calendar weekday
    // the user sees on the date bar, not a UTC-shifted one that would
    // flip near midnight in negative-offset time zones.
    const d = new Date(`${dateStr}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      const v = g.days[d.getDay()];
      if (v != null) return v;
    }
  }
  return g.max ?? g.min ?? null;
}

/**
 * Resolve a goal entry to a single representative target for a date
 * range. Shared goals return the saved value (max ?? min). Per-weekday
 * goals return the AVERAGE of the seven days[] entries so a chart line
 * and "vs goal" delta reflect the typical target, not the weekly peak.
 *
 * @param {object|null|undefined} g Goal entry from the goals store.
 * @returns {number|null}
 */
export function resolveRangeGoal(g) {
  if (!g) return null;
  if (g.sharedGoal !== false) {
    return g.max ?? g.min ?? null;
  }
  if (Array.isArray(g.days) && g.days.length) {
    const vals = g.days
      .map(v => Number(v))
      .filter(v => Number.isFinite(v) && v > 0);
    if (vals.length) return vals.reduce((a, b) => a + b, 0) / vals.length;
  }
  return g.max ?? g.min ?? null;
}

/**
 * Macro goals flagged `isPercent` store a percentage of the calorie goal,
 * not grams. These helpers do that conversion in one place so every
 * surface shows the same number.
 *
 * percentGoalToGrams matches the formula Diary, Statistics and the Goals
 * list already use, rounded to whole grams. gramsGoalToPercent returns
 * a percentage that converts back to exactly the same grams.
 * Both return null when the inputs cannot produce a meaningful value,
 * so callers can leave the original number alone.
 */
export function percentGoalToGrams(pct, calGoal, density) {
  const p = Number(pct), c = Number(calGoal), d = Number(density);
  if (!Number.isFinite(p) || !Number.isFinite(c) || !(d > 0)) return null;
  return Math.round(c * p / 100 / d);
}

export function gramsGoalToPercent(grams, calGoal, density) {
  const g = Number(grams), c = Number(calGoal), d = Number(density);
  if (!Number.isFinite(g) || !(c > 0) || !(d > 0)) return null;
  // Use the fewest decimals (0 to 2) that still convert back to the same
  // whole grams, so 137 g at 1828 kcal reads as a clean 30 and switching
  // the unit on and off never drifts the target.
  const exact = g * d / c * 100;
  const wanted = Math.round(g);
  for (const places of [0, 1, 2]) {
    const f = 10 ** places;
    const pct = Math.round(exact * f) / f;
    if (percentGoalToGrams(pct, c, d) === wanted) return pct;
  }
  return Math.round(exact * 100) / 100;
}

/**
 * A macro goal's target in grams, whether it was saved as grams or as a
 * percentage of calories. Returns the stored value unchanged for gram
 * goals and for any stat without a calorie density.
 *
 * @param {object|null|undefined} g  Goal entry from the goals store.
 * @param {number} calGoal           Calorie goal to convert against.
 * @param {number|undefined} density kcal per gram (4 or 9).
 * @returns {number|null}
 */
export function macroGoalGrams(g, calGoal, density) {
  const raw = g?.max ?? g?.min ?? null;
  if (raw == null || !g.isPercent || !density) return raw;
  return percentGoalToGrams(raw, calGoal, density) ?? raw;
}

/**
 * The day's calorie and macro targets as numbers (grams for macros), the
 * way the Diary resolves them: per weekday when a goal varies by day, and a
 * percent macro turned into grams at that day's calorie target. Goals saved
 * as plain numbers (an older format) are read as they are. Used by the
 * goal.achieved webhook and by a coach's view of a client.
 *
 * @returns {{ calories: number|null, proteins: number|null, carbohydrates: number|null, fat: number|null }}
 */
export function dayTargets(goals, dateStr, { calories: caloriesNow } = {}) {
  const g = goals || {};
  const plain = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  // `calories` overrides the stored goal: the day's effective goal with
  // Dynamic or Adaptive (percent macros follow it, as in the Diary).
  const calories = caloriesNow ?? plain(g.calories) ?? resolveGoalFor(g.calories, dateStr) ?? null;
  const out = { calories };
  for (const [key, density] of [['proteins', 4], ['carbohydrates', 4], ['fat', 9]]) {
    const e = g[key];
    if (plain(e) !== null) { out[key] = e; continue; }
    const raw = e ? resolveGoalFor(e, dateStr) : null;
    out[key] = raw == null ? null : (e.isPercent ? (calories != null ? percentGoalToGrams(raw, calories, density) : null) : raw);
  }
  return out;
}

/** The order of a goal's `days` list: index 0 is Sunday, whatever the First Day of Week setting shows. */
export const WEEKDAY_ORDER = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Goals spelled out for an AI or API reader (#285): `days` is a bare list
 * of seven, which models read as Monday-first, and `max` is the week's
 * peak, not a day's target. Adds each per-weekday goal by named day and the
 * targets for `dateStr`, leaving the goals themselves untouched.
 *
 * `calories` states the day's effective calorie target when it isn't the
 * stored goal (Dynamic or Adaptive mode, or a past day read from goal
 * history); percent macros follow it, as they do in the Diary.
 */
export function describeGoals(goals, dateStr, { calories } = {}) {
  const g = goals || {};
  const byWeekday = {};
  for (const [key, e] of Object.entries(g)) {
    if (!e || typeof e !== 'object' || e.sharedGoal !== false || !Array.isArray(e.days) || e.days.length !== 7) continue;
    byWeekday[key] = Object.fromEntries(WEEKDAY_ORDER.map((day, i) => [day, e.days[i] ?? null]));
    if (e.isPercent) byWeekday[key].unit = 'percent_of_calories';
  }
  const d = dateStr ? new Date(`${dateStr}T00:00:00`) : null;
  const weekday = d && !Number.isNaN(d.getTime()) ? WEEKDAY_ORDER[d.getDay()] : null;
  return {
    weekday_order: WEEKDAY_ORDER,
    goals_by_weekday: byWeekday,
    today: weekday ? { date: dateStr, weekday, targets: dayTargets(g, dateStr, { calories }) } : null,
  };
}

/**
 * A goal's lower and upper targets for one date, in the units the day's
 * totals use (grams for macros, even when saved "As percent"). Per-weekday
 * goals put that weekday's value in min (a minimum goal) or max, instead of
 * the weekly peak cached there. Used by the goal-reached celebrations (#375).
 *
 * @param {object|null|undefined} g  Goal entry from the goals store.
 * @param {string} dateStr           YYYY-MM-DD.
 * @param {number} calGoal           Calorie goal percent goals convert against.
 * @param {number|undefined} density kcal per gram (4 or 9), if the stat has one.
 * @returns {{min: number|null, max: number|null}}
 */
export function goalBoundsFor(g, dateStr, calGoal, density) {
  let min = g?.min ?? null, max = g?.max ?? null;
  if (g && g.sharedGoal === false) {
    const day = resolveGoalFor(g, dateStr);
    if (day != null) [min, max] = g.isMin ? [day, null] : [null, day];
  }
  if (g?.isPercent && density) {
    if (min != null) min = percentGoalToGrams(min, calGoal, density) ?? min;
    if (max != null) max = percentGoalToGrams(max, calGoal, density) ?? max;
  }
  return { min, max };
}

/**
 * The calorie goal in effect: with Dynamic (yesterday's burn) or Adaptive
 * (TDEE) that figure times the factor, else (or with no figure) the fixed one.
 */
export function effectiveCalorieGoal(fixed, { mode, factor, caloriesOut, tdee }) {
  const base = mode === 'dynamic' ? caloriesOut : mode === 'adaptive' ? tdee : null;
  return base != null ? Math.round(base * factor) : fixed;
}

export const MACRO_DENSITY = { fat: 9, 'saturated-fat': 9, carbohydrates: 4, sugars: 4, proteins: 4 };
