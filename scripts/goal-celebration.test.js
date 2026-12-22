/**
 * #375: what checkGoals() actually notifies for percent macro goals. The app
 * modules that need Capacitor, a server or Vite are stubbed.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const data = (src) => ({ url: `data:text/javascript,${encodeURIComponent(src)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './platform.js') return data('export const isNative = false; export const resolveAssetUrl = (u) => u;');
    if (specifier === './api.js') return data('export const NtApi = { get: async (p) => globalThis.apiGet(p), post: async () => ({ fired: true }) };');
    if (specifier === '@capacitor/local-notifications') return data('export const LocalNotifications = {};');
    return next(specifier, context);
  },
  load(url, context, next) {
    const out = next(url, context);
    if (!url.includes('/src/lib/notifications.js')) return out;
    return { ...out, source: String(out.source).replace('import.meta.env.DEV', 'false') };
  },
});

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};
const sent = [];
globalThis.window = globalThis;
globalThis.Notification = class { static permission = 'granted'; constructor(title, { body }) { sent.push(body); } };
beforeEach(() => { store.clear(); sent.length = 0; });

const set = (key, value) => store.set(`wl_${key}`, JSON.stringify(value));
const goals = {
  calories: { sharedGoal: true, max: 2200 },
  proteins: { sharedGoal: true, max: 40, isPercent: true },
};
let run = 0;

// A fresh module each time, so one case's "already celebrated" doesn't carry over.
async function check(protein, { values = { proteins: protein }, use = goals } = {}) {
  set('notifGoalCelebrations', true);
  store.delete('_celebratedToday');
  const { checkGoals } = await import(`../src/lib/notifications.js?run=${++run}`);
  sent.length = 0;
  await checkGoals(use, values);
  return sent;
}

test('fixed mode: 40% of 2200 kcal fires at 220 g protein, not at 40 g', async () => {
  let reads = 0;
  globalThis.apiGet = () => { reads++; };
  assert.deepEqual(await check(40), []);
  assert.deepEqual(await check(219), []);
  assert.match((await check(220))[0], /target: 220\)/);
  assert.equal(reads, 0, 'nothing to read in fixed mode');
});

for (const [mode, factor, reply, grams] of [
  ['adaptive', 1, { ready: true, tdee: 3000 }, 300],
  ['dynamic', 1.2, { calories_out: 2500 }, 300],
  ['adaptive', 1, { ready: false }, 220],
]) {
  test(`${mode} mode (${JSON.stringify(reply)}): protein fires at ${grams} g`, async () => {
    set('calorieGoalMode', mode);
    set('calorieGoalFactor', factor);
    globalThis.apiGet = async () => reply;
    assert.deepEqual(await check(grams - 1), []);
    assert.match((await check(grams))[0], new RegExp(`target: ${grams}\\)`));
  });
}

for (const [mode, factor, reply, kcal] of [
  ['adaptive', 1, { ready: true, tdee: 3000 }, 3000],
  ['adaptive', 0.8, { ready: true, tdee: 2000 }, 1600],
  ['dynamic', 1.2, { calories_out: 2500 }, 3000],
  ['adaptive', 1, { ready: false }, 2200],
  ['fixed', 1, null, 2200],
]) {
  test(`${mode} mode (${JSON.stringify(reply)}): calories fire at ${kcal}, both notifications`, async () => {
    set('calorieGoalMode', mode);
    set('calorieGoalFactor', factor);
    set('notifCalorieGoal', true);
    let reads = 0;
    globalThis.apiGet = async () => { reads++; return reply; };
    const target = kcal.toLocaleString();
    assert.deepEqual(await check(0, { values: { calories: kcal - 1 } }), []);
    const said = await check(0, { values: { calories: kcal } });
    assert.equal(said.length, 2);
    assert.ok(said[0].includes(`target: ${target})`), said[0]);
    assert.ok(said[1].includes(`daily target is ${target} kcal`), said[1]);
    if (mode === 'fixed') assert.equal(reads, 0, 'nothing to read in fixed mode');
    // Saved as a minimum: the same figure, one notification.
    const min = await check(0, { values: { calories: kcal }, use: { calories: { sharedGoal: true, isMin: true, min: 2200 } } });
    assert.equal(min.length, 1);
    assert.ok(min[0].includes(`target: ${target})`), min[0]);
  });
}

test('dynamic mode after a day with no burn: a figure of 0 is no goal, so nothing fires', async () => {
  set('calorieGoalMode', 'dynamic');
  set('notifCalorieGoal', true);
  globalThis.apiGet = async () => ({ calories_out: 0 });
  assert.deepEqual(await check(0, { values: { calories: 300, proteins: 20 } }), []);
});

test('once calories are celebrated, a save reads no figure for them', async () => {
  set('calorieGoalMode', 'adaptive');
  set('notifGoalCelebrations', true);
  let reads = 0;
  globalThis.apiGet = async () => { reads++; return { ready: true, tdee: 2000 }; };
  const { checkGoals } = await import(`../src/lib/notifications.js?run=${++run}`);
  const use = { calories: goals.calories };
  await checkGoals(use, { calories: 2000 });
  await checkGoals(use, { calories: 2100 });
  assert.equal(reads, 1);
  assert.equal(sent.length, 1);
});
