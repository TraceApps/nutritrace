// The sample data: a month of meals, water and weight, a food list, meals and
// recipes, and wellness as a watch would sync it. Dates are counted from
// today, so the demo never looks old. Pictures are public domain.
import { getDb, dbUpsertWellness, dbUpsertWorkoutLocal } from '../src/lib/db-native.js';
import { snapshotScoresLocal } from '../src/lib/wellness-scores-local.js';
import { recipeSaveFields } from '../src/lib/recipe-rollup.js';
import { NtApiNative as api } from './api-local.js';
import { FOODS, DAYS, MEALS } from './samples.js';

const PICTURES = import.meta.glob('./img/*.webp', { eager: true, query: '?url', import: 'default' });
const picture = name => PICTURES[`./img/${name}.webp`] || '';
const NUTRIENTS = ['calories', 'proteins', 'carbohydrates', 'fat', 'fiber', 'sugars', 'sodium'];
const LAST = 29; // days before today
const pad = n => String(n).padStart(2, '0');
function day(back) {
  const d = new Date(); d.setDate(d.getDate() - back);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function at(back, hour, minute = 5) {
  const d = new Date(); d.setDate(d.getDate() - back); d.setHours(hour, minute, 0, 0);
  return d.toISOString();
}

function saveSettings() {
  const settings = {
    localUserName: 'Alex Rivera', gender: 'male', dob: '1990-04-12', setupComplete: true, weightUnit: 'lb',
    goals: { calories: { max: 2200 }, proteins: { min: 150 }, carbohydrates: { max: 240 }, fat: { max: 75 }, fiber: { min: 30 } },
    waterGoalMl: 2500, wellnessEnabled: true, fitbitEnabled: true, fitbitSyncMode: 'manual', workoutsEnabled: true, quickLogEnabled: true,
  };
  for (const [key, value] of Object.entries(settings)) localStorage.setItem(`wl_${key}`, JSON.stringify(value));
}

export async function seed() {
  saveSettings();

  const foods = {};
  for (const [name, portion, ...rest] of FOODS) {
    const per100 = Object.fromEntries(NUTRIENTS.map((k, i) => [k, rest[i]]));
    const row = await api.createFood({ name, portion, unit: 'g', nutrition: scaled(per100, portion), imgUrl: rest[7] ? picture(rest[7]) : '' });
    foods[name] = { ...row, per100 };
  }
  let n = 0;
  const item = (name, grams) => ({
    id: foods[name].id, name, portion: grams, unit: 'g', quantity: 1, imgUrl: foods[name].imgUrl || '',
    nutrition: scaled(foods[name].per100, grams), uuid: `demo-${++n}`,
  });

  for (const [name, servings, photo, list] of MEALS) {
    const items = list.map(([food, grams]) => item(food, grams));
    const totals = Object.fromEntries(NUTRIENTS.map(k => [k, Math.round(items.reduce((s, i) => s + i.nutrition[k], 0) * 10) / 10]));
    await api.createMeal({
      name, items, nutrition: totals, imgUrl: photo ? picture(photo) : '', is_recipe: !!servings,
      ...(servings ? recipeSaveFields({ items, amount: '', yields: servings, unit: 'g', rollup: null, totals }) : {}),
    });
  }

  for (let back = LAST; back >= 0; back--) {
    // Portions vary a little, so the charts aren't flat. Today has no dinner yet.
    const more = 1.1 + ((back * 37) % 25) / 100;
    const items = DAYS[back % DAYS.length].flatMap((list, meal) => (back === 0 && meal === 2 ? [] : list.map(([name, grams]) => (
      { ...item(name, Math.round(grams * more)), meal, addedAt: at(back, [7, 12, 19, 15][meal]) }))));
    const water = [[500, '7:40 AM'], [750, '11:15 AM'], [500, '2:30 PM'], ...(back ? [[500, '6:45 PM']] : [])]
      .map(([amount, time], i) => ({ amount, time, uuid: `demo-water-${back}-${i}` }));
    const lb = 184.6 - (LAST - back) * 0.12 + ((back * 13) % 7) / 10;
    await api.saveDiaryDate(day(back), { items, water, body_stats: { weight: Math.round(lb * 45.359237) / 100 }, notes: '' });
  }

  for (let back = LAST; back >= 0; back--) {
    const k = (back * 29) % 17;
    const metrics = {
      steps: 8200 + k * 310, distance_km: Math.round((6.1 + k * 0.23) * 100) / 100, floors: 8 + (k % 6), active_minutes: 62 + k * 3,
      calories_out: 2580 + k * 31, active_zone_minutes: 24 + (k % 9) * 3, resting_hr: 58 + (k % 4), hrv_daily_rmssd: 41 + (k % 7),
      spo2_avg: 96 + (k % 3) * 0.5, respiratory_rate: Math.round((14.2 + (k % 5) * 0.2) * 10) / 10, vo2_max: 44,
      sleep_duration_min: 415 + (k % 8) * 9, sleep_efficiency: 91 + (k % 5), sleep_deep_min: 68 + (k % 6) * 3, sleep_rem_min: 92 + (k % 7) * 3,
      sleep_light_min: 230 + (k % 5) * 5, sleep_wake_min: 34 + (k % 4) * 3, sleep_start_min: 1395 + (k % 5) * 6, sleep_end_min: 395 + (k % 6) * 5, sleep_score: 80 + (k % 9),
    };
    for (const [metric_type, value] of Object.entries(metrics)) await dbUpsertWellness(day(back), 'fitbit', metric_type, value);
    if (back % 3 === 0) {
      await dbUpsertWorkoutLocal({
        source: 'fitbit', source_id: `demo-${back}`, date: day(back), activity_type: back % 2 ? 'Walk' : 'Run', activity_name: back % 2 ? 'Walk' : 'Run',
        start_time: at(back, 6, 30), duration_ms: (28 + k) * 60000, distance_km: 4 + k / 10, calories: 260 + k * 8, avg_hr: 132 + k, max_hr: 158 + k, steps: 4200 + k * 90,
      });
    }
  }
  for (let back = 7; back >= 0; back--) await snapshotScoresLocal(day(back));

  await api.createActivity({ date: day(0), name: 'Walk', kcal: 186, duration_min: 42, distance: '3.4', source: 'manual' });
  await (await getDb()).save();
}

function scaled(per100, grams) {
  return Object.fromEntries(Object.entries(per100).map(([k, v]) => {
    const amount = v * grams / 100;
    return [k, k === 'calories' || k === 'sodium' ? Math.round(amount) : Math.round(amount * 10) / 10];
  }));
}
