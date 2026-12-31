/**
 * Trace could log a food but not fix one. Logged from Open Food Facts at its
 * 100 g basis, a 22 g snack pack went in at 500 kcal; Trace saw the mistake,
 * but with no tool to change an entry it could only ask the user to edit it.
 *
 * edit_diary_entry changes an entry's portion, servings or meal, and
 * delete_diary_entry removes one, both found by the entry's uuid (get_diary
 * now returns it as entry_id). A new portion scales by the rules MCP's
 * edit_diary_entry uses (src/lib/diary-item-edit.js, shared).
 *
 * The rules, then the real diary store over an in-memory NtApi with the two
 * calls every transport has (getDiaryDate / saveDiaryDate), then Trace's
 * handler run from Trace.svelte itself.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TOOLS } from '../src/lib/aiChat.js';
import { applyDiaryItemPatch, describeDiaryItem, scaledToPortion } from '../src/lib/diary-item-edit.js';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const trace = read('../src/components/ai/Trace.svelte');
const en = JSON.parse(read('../src/i18n/en.json'));
const MEALS = ['Breakfast', 'Lunch', 'Dinner', 'Snacks'];

const oreo = () => ({
  uuid: 'u-1', meal: 3, name: 'oreo snack pack', brand: 'Handi-Snacks', portion: 100, unit: 'g', quantity: 1,
  nutrition: { calories: 500, fat: 21.43, proteins: 3.57, carbohydrates: 71.43 },
});
const quick = () => ({ uuid: 'q', type: 'quick_calories', name: 'Quick Calories', meal: 0, nutrition: { calories: 200 } });

// ── The rules ──────────────────────────────────────────────────────────────

test('a new portion scales the nutrition and keeps the unit', () => {
  const { item, error } = applyDiaryItemPatch(oreo(), { portion: 22 }, 4);
  assert.equal(error, undefined);
  assert.equal(item.portion, 22);
  assert.equal(item.unit, 'g');
  assert.equal(item.nutrition.calories, 110);
  assert.equal(item.nutrition.fat, 4.71);
  assert.equal(item.uuid, 'u-1', 'still the same entry');
});

test('servings and meal change without touching nutrition', () => {
  const { item } = applyDiaryItemPatch(oreo(), { quantity: 2, meal: 1 }, 4);
  assert.equal(item.quantity, 2);
  assert.equal(item.meal, 1);
  assert.deepEqual(item.nutrition, oreo().nutrition);
  assert.deepEqual(describeDiaryItem(item, MEALS), {
    name: 'oreo snack pack', meal: 1, meal_name: 'Lunch', calories: 1000,
    brand: 'Handi-Snacks', portion: 100, unit: 'g', quantity: 2,
  });
});

test('refused changes say why', () => {
  assert.match(applyDiaryItemPatch(oreo(), {}, 4).error, /Nothing to change/);
  assert.match(applyDiaryItemPatch(oreo(), { portion: 0 }, 4).error, /positive/);
  assert.match(applyDiaryItemPatch(oreo(), { quantity: -1 }, 4).error, /positive/);
  assert.match(applyDiaryItemPatch(oreo(), { meal: 4 }, 4).error, /YOUR MEALS \(0 to 3\)/);
  assert.match(applyDiaryItemPatch(oreo(), { meal: 1.5 }, 4).error, /YOUR MEALS/);
  assert.match(applyDiaryItemPatch(null, { portion: 1 }, 4).error, /no longer/);

  assert.match(applyDiaryItemPatch(quick(), { portion: 50 }, 4).error, /Quick Calories/);
  assert.match(applyDiaryItemPatch(quick(), { quantity: 2 }, 4).error, /Quick Calories/);
  assert.equal(applyDiaryItemPatch(quick(), { meal: 2 }, 4).item.meal, 2, 'a Quick Calories entry can still move');
  assert.deepEqual(describeDiaryItem(quick(), MEALS), { name: 'Quick Calories', meal: 0, meal_name: 'Breakfast', calories: 200 });

  assert.match(scaledToPortion({ ...oreo(), _splitItems: [{ name: 'a' }] }, 50).error, /split/);
  assert.match(scaledToPortion({ ...oreo(), nutrition: {} }, 50).error, /no nutrition/);
  assert.match(scaledToPortion({ ...oreo(), portion: null }, 50).error, /no portion/);
});

test('MCP edit_diary_entry and the Docker image use the shared rules', () => {
  const mcp = read('../server/lib/mcp/tools/edit-diary-entry.js');
  assert.ok(mcp.includes("from '../../../../src/lib/diary-item-edit.js'"));
  assert.ok(mcp.includes('scaledToPortion(original, patch.portion)'));
  assert.ok(read('../Dockerfile').includes('COPY src/lib/diary-item-edit.js /src/lib/diary-item-edit.js'));
});

// ── The diary store, over an in-memory API ─────────────────────────────────

console.debug = () => {};
async function loadStore(seed) {
  const days = new Map(Object.entries(structuredClone(seed)));
  const saves = [];
  globalThis.__ntEditTest = {
    async getDiaryDate(date) { return structuredClone(days.get(date) || { date, items: [], body_stats: {}, water: [] }); },
    async saveDiaryDate(date, data) {
      saves.push({ date, data: structuredClone(data) });
      // The server's per-day merge: items by uuid, deleted_uuids remove, an
      // item only left out of the list stays.
      const gone = new Set(data.deleted_uuids?.items || []);
      const sent = data.items || [];
      const sentIds = new Set(sent.map(it => it.uuid));
      const kept = (days.get(date)?.items || []).filter(it => !gone.has(it.uuid) && !sentIds.has(it.uuid));
      const day = { ...structuredClone(data), date, items: [...kept, ...structuredClone(sent)].filter(it => !gone.has(it.uuid)) };
      delete day.deleted_uuids;
      days.set(date, day);
      return structuredClone(day);
    },
  };
  const stub = (body) => JSON.stringify(`data:text/javascript,${encodeURIComponent(body)}`);
  const swaps = {
    "'svelte/store'": JSON.stringify(import.meta.resolve('svelte/store')),
    "'../lib/api.js'": stub('export const NtApi = new Proxy({}, { get: (_, k) => globalThis.__ntEditTest[k] });'),
    "'../lib/nutrition.js'": stub('export const Nutrition = { sum: () => ({}), calculate: () => ({}) };'),
    "'../lib/db.js'": stub('export const DB = { getSetting: (k, d) => d }; export const localDateStr = () => \'2026-12-30\';'),
    "'../lib/platform.js'": stub('export const isNative = false; export const resolveAssetUrl = u => u; export const getServerUrl = () => \'\';'),
    "'../lib/server-media.js'": stub('export const serverMediaSource = u => u;'),
    "'../lib/image-address.js'": stub('export const ownUploadPath = u => u; export const phoneFileAddress = u => u;'),
    "'./settings.js'": stub('export const regionalSetting = (k, d) => d;'),
    "'../lib/item-source.js'": stub('export const itemSourceRef = () => null;'),
    "'../lib/catalog-kind.js'": stub('export const countsUseHere = () => false; export const markCatalogItemUsed = async () => {};'),
    "'../lib/diary-copy.js'": JSON.stringify(String(new URL('../src/lib/diary-copy.js', import.meta.url))),
  };
  let src = read('../src/stores/diary.js');
  for (const [from, to] of Object.entries(swaps)) {
    assert.ok(src.includes(`from ${from}`), `diary.js still imports ${from}`);
    src = src.split(`from ${from}`).join(`from ${to}`);
  }
  const store = await import(`data:text/javascript,${encodeURIComponent(src)}#${Math.random()}`);
  const get = (s) => { let v; s.subscribe(x => v = x)(); return v; };
  return { store, days, saves, get };
}

const DAY = '2026-12-29';
const seed = () => ({ [DAY]: { date: DAY, body_stats: {}, water: [], notes: 'keep me', items: [
  { uuid: 'a', meal: 0, name: 'Oats', portion: 40, unit: 'g', quantity: 1, nutrition: { calories: 150 } },
  oreo(),
] } });
const patch = (p) => (item) => applyDiaryItemPatch(item, p, 4);

test('the store edits the item with that uuid on the day asked, even after another device changed the day', async () => {
  const { store, days, get } = await loadStore(seed());
  store.currentDate.set(DAY);
  await store.loadEntry(DAY);
  // Another device logs something first, so the oreo is no longer where this copy had it.
  days.get(DAY).items.unshift({ uuid: 'z', meal: 1, name: 'Apple', portion: 1, unit: 'piece', quantity: 1, nutrition: { calories: 95 } });

  const res = await store.editDiaryItemByUuid(DAY, 'u-1', patch({ portion: 22 }));
  assert.equal(res.before.portion, 100);
  assert.equal(res.after.portion, 22);
  const oreoNow = days.get(DAY).items.find(it => it.uuid === 'u-1');
  assert.equal(oreoNow.nutrition.calories, 110);
  assert.ok(oreoNow.updatedAt, 'stamped, so the edit wins the merge');
  assert.deepEqual(days.get(DAY).items.map(it => it.name), ['Apple', 'Oats', 'oreo snack pack'], 'nothing else changed');
  assert.equal(days.get(DAY).notes, 'keep me');
  assert.equal(get(store.currentEntry).items.find(it => it.uuid === 'u-1').portion, 22, 'the Diary on screen shows it');
});

test('a refused or missing edit saves nothing', async () => {
  const { store, days, saves } = await loadStore(seed());
  assert.match((await store.editDiaryItemByUuid(DAY, 'u-1', patch({ meal: 9 }))).error, /YOUR MEALS/);
  assert.match((await store.editDiaryItemByUuid(DAY, 'nope', patch({ portion: 5 }))).error, /No entry with that entry_id/);
  assert.match((await store.deleteDiaryItemByUuid(DAY, 'nope')).error, /No entry with that entry_id/);
  assert.match((await store.editDiaryItemByUuid(DAY, '', patch({ portion: 5 }))).error, /entry_id required/);
  assert.equal(saves.length, 0);
  assert.equal(days.get(DAY).items.find(it => it.uuid === 'u-1').portion, 100);
});

test('the store deletes by naming the uuid, so the server merge drops it', async () => {
  const { store, days, saves } = await loadStore(seed());
  const res = await store.deleteDiaryItemByUuid(DAY, 'u-1');
  assert.equal(res.removed.name, 'oreo snack pack');
  assert.deepEqual(saves.at(-1).data.deleted_uuids.items, ['u-1']);
  assert.deepEqual(days.get(DAY).items.map(it => it.uuid), ['a']);
});

// ── Trace ──────────────────────────────────────────────────────────────────

test('Trace offers both tools, labels their steps, and get_diary gives entry ids', () => {
  const names = TOOLS.map(t => t.name);
  for (const n of ['edit_diary_entry', 'delete_diary_entry']) {
    assert.ok(names.includes(n));
    assert.deepEqual(TOOLS.find(t => t.name === n).parameters.required, ['entry_id']);
    assert.ok(en.trace_steps[n], `${n} has a step label`);
    assert.ok(trace.includes(`case '${n}'`), `${n} is handled`);
  }
  assert.ok(/entry_id: it\.uuid \|\| null/.test(trace), 'get_diary returns each entry\'s uuid as entry_id');
  const rules = trace.slice(trace.indexOf('FIXING A LOGGED ENTRY'), trace.indexOf('LOGGING QUICK CALORIES — When'));
  assert.match(rules, /Only change or delete an entry when the user asked you to, or agreed/);
  assert.match(rules, /set portion to that weight \(portion=22\) and leave quantity at 1/);
  assert.match(rules, /entry_id is null can't be changed here/);
});

// The handler from Trace.svelte, the diary store stubbed out.
function handler() {
  const open = "        case 'edit_diary_entry':\n        case 'delete_diary_entry': {";
  const i = trace.indexOf(open);
  assert.ok(i >= 0);
  const end = trace.indexOf("\n        case 'log_quick_calories': {", i);
  const body = trace.slice(i + open.length, end).replace(/\}\s*$/, '')
    .replace("const { editDiaryItemByUuid, deleteDiaryItemByUuid } = await import('../../stores/diary.js');", '');
  return (ctx) => new Function('ctx', `with (ctx) { return (async () => {${body}\n})(); }`)(ctx);
}

test('the handler reports before and after with meal names, and refuses an entry with no id', async () => {
  const day = [oreo()];
  const calls = [];
  const find = (uuid) => day.findIndex(it => it.uuid === uuid);
  const ctx = {
    applyDiaryItemPatch, describeDiaryItem,
    localDateStr: () => '2026-12-30',
    mealNames: { get: () => MEALS },
    editDiaryItemByUuid: async (date, uuid, p) => {
      calls.push(date);
      const i = find(uuid);
      if (i < 0) return { error: 'No entry with that entry_id on that day.' };
      const res = p(day[i]);
      if (res.error) return { error: res.error };
      const before = day[i];
      day[i] = res.item;
      return { before, after: res.item };
    },
    deleteDiaryItemByUuid: async (date, uuid) => {
      calls.push(date);
      const i = find(uuid);
      return i < 0 ? { error: 'No entry' } : { removed: day.splice(i, 1)[0] };
    },
  };
  const run = handler();

  const moved = await run({ ...ctx, name: 'edit_diary_entry', args: { entry_id: 'u-1', portion: 22, meal: 1 } });
  assert.equal(moved.ok, true);
  assert.equal(moved.date, '2026-12-30', 'today when no date is given');
  assert.deepEqual([moved.before.calories, moved.before.meal_name], [500, 'Snacks']);
  assert.deepEqual([moved.after.calories, moved.after.meal_name], [110, 'Lunch']);

  assert.match((await run({ ...ctx, name: 'edit_diary_entry', args: { entry_id: null, portion: 22 } })).error, /no entry_id, so it can't be changed here/);
  assert.match((await run({ ...ctx, name: 'edit_diary_entry', args: { entry_id: 'u-1', meal: 7 } })).error, /YOUR MEALS/);

  const removed = await run({ ...ctx, name: 'delete_diary_entry', args: { entry_id: 'u-1', date: '2026-12-29' } });
  assert.equal(removed.ok, true);
  assert.deepEqual([removed.deleted.name, removed.deleted.brand, removed.deleted.meal_name], ['oreo snack pack', 'Handi-Snacks', 'Lunch']);
  assert.equal(calls.at(-1), '2026-12-29');
  assert.equal(day.length, 0);
});
