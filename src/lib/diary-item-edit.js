// Changing one diary item that is already logged: its portion, servings or
// meal. Shared by Trace's edit_diary_entry (src/components/ai/Trace.svelte)
// and the MCP tool of the same name (server/lib/mcp/tools/edit-diary-entry.js),
// so both scale a portion by the same rules. The Docker image copies this file
// for the server.
//
// A new portion keeps the item's unit and scales its stored nutrition with
// it, as the Diary's edit sheet does for a portion in the same unit
// (scaleFactor in units.js is newPortion / oldPortion then, alt_units or
// not). An item whose nutrition doesn't follow its portion refuses a new one
// instead of saving a change that leaves the day's totals as they were.

/**
 * The item's nutrition at a new portion in its own unit.
 * @returns { nutrition } or { error } saying why the portion can't change
 */
export function scaledToPortion(item, portion) {
  if (!Number.isFinite(portion) || portion <= 0) return { error: 'portion must be a positive number.' };
  // A split recipe's totals come from _splitItems (Nutrition.calculate sums
  // them and ignores the top-level nutrition).
  if (Array.isArray(item._splitItems) && item._splitItems.length > 0) {
    return { error: 'This recipe is split into its ingredients, so its portion doesn\'t set its nutrition. Change the ingredients in the Diary, or delete it and log it again.' };
  }
  // Older items keep their nutriments as top-level fields, not in `nutrition`.
  const nutrition = item.nutrition && typeof item.nutrition === 'object' ? item.nutrition : null;
  if (!nutrition || !Object.keys(nutrition).length) {
    return { error: 'This entry keeps no nutrition to scale. Delete it and log it again with the right portion.' };
  }
  const was = Number(item.portion);
  if (!Number.isFinite(was) || was <= 0) {
    return { error: 'This entry has no portion to scale from. Delete it and log it again with the right portion.' };
  }
  const factor = portion / was;
  return {
    nutrition: Object.fromEntries(
      Object.entries(nutrition).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * factor * 100) / 100 : v])
    ),
  };
}

/**
 * The item after Trace's edit_diary_entry.
 * @param item      the diary item as stored
 * @param patch     { portion?, quantity?, meal? }; at least one
 * @param mealCount how many meals the user has; meal must be below it
 * @returns { item } with the changed item, or { error } saying what was refused
 */
export function applyDiaryItemPatch(item, patch, mealCount) {
  if (!item) return { error: 'That entry is no longer in the diary.' };
  const has = (k) => patch?.[k] !== undefined && patch[k] !== null;
  if (!has('portion') && !has('quantity') && !has('meal')) {
    return { error: 'Nothing to change: pass portion, quantity or meal.' };
  }
  const next = { ...item };
  const quick = item.type === 'quick_calories';

  if (has('meal')) {
    const meal = Number(patch.meal);
    if (!Number.isInteger(meal) || meal < 0 || meal >= mealCount) {
      return { error: `meal must be one of the meal indexes in YOUR MEALS (0 to ${mealCount - 1}).` };
    }
    next.meal = meal;
  }
  if (has('quantity')) {
    const quantity = Number(patch.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) return { error: 'quantity must be a positive number.' };
    if (quick) return { error: 'A Quick Calories entry has no servings. Delete it and log the right amount instead.' };
    next.quantity = quantity;
  }
  if (has('portion')) {
    if (quick) return { error: 'A Quick Calories entry has no portion. Delete it and log the right amount instead.' };
    const portion = Number(patch.portion);
    const scaled = scaledToPortion(item, portion);
    if (scaled.error) return scaled;
    next.portion = portion;
    next.nutrition = scaled.nutrition;
  }
  return { item: next };
}

/**
 * An entry as Trace reports it before and after a change, or once deleted:
 * the meal by name, so a confirmation can't name the wrong one, and enough
 * to log it again.
 */
export function describeDiaryItem(item, mealNames = []) {
  if (!item) return null;
  const meal = item.meal ?? 0;
  const out = {
    name: item.name,
    meal,
    meal_name: mealNames[meal] || `Meal ${meal + 1}`,
    calories: Math.round((Number(item.nutrition?.calories) || 0) * (item.quantity || 1)),
  };
  if (item.brand) out.brand = item.brand;
  if (item.type !== 'quick_calories') {
    out.portion = item.portion;
    out.unit = item.unit;
    out.quantity = item.quantity || 1;
  }
  return out;
}
