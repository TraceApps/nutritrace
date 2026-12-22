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
async function check(protein) {
  set('notifGoalCelebrations', true);
  const { checkGoals } = await import(`../src/lib/notifications.js?run=${++run}`);
  store.delete('_celebratedToday');
  sent.length = 0;
  await checkGoals(goals, { proteins: protein });
  return sent;
}

test('fixed mode: 40% of 2200 kcal fires at 220 g protein, not at 40 g', async () => {
  globalThis.apiGet = () => assert.fail('nothing to read in fixed mode');
  assert.deepEqual(await check(40), []);
  assert.deepEqual(await check(219), []);
  assert.match((await check(220))[0], /target: 220\)/);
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
