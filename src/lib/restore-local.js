/**
 * restore-local.js: put a backup or an export back into the Android app's
 * own database (no server).
 *
 * Restoring adds and brings back; it never takes away. What the backup has
 * comes back as it was then, what was made since stays: a food here already
 * is the same food (server/lib/import-match.js matchRows), so restoring
 * twice adds nothing, and a day keeps what was logged in it since. The
 * diary and the ingredients follow their food to its id here. Everything is
 * written in one transaction: all of it, or none and an error.
 */
import { getDb, dbInstallId } from './db-native.js';
import { matchRows, sourceFinder, relinkToHere, mergeEntries, mergeStats } from '../../server/lib/import-match.js';
import { foodCategoryFields } from './categories.js';
import { isGoalHistoryDate } from './goal-snapshot.js';

// What a backup has. Every other table is left out for the reason given in
// scripts/local-backup.test.js.
export const BACKUP_TABLES = ['foods', 'meals', 'diary', 'activity_log', 'fasts', 'wellness_data', 'workouts', 'goal_history'];
const SOFT_DELETED = new Set(['foods', 'meals', 'diary', 'activity_log', 'fasts']);
// Never from a backup: who the row belongs to, and what a server knew of it.
const OURS = new Set(['user_id', 'server_id', 'server_base', 'edit_times', 'sync_status', 'deleted_at']);

const query = async (sql, params = []) => (await (await getDb()).query(sql, params))?.values || [];
const parse = (v, def) => { if (typeof v !== 'string') return v ?? def; try { return JSON.parse(v) ?? def; } catch { return def; } };
const list = v => { const a = parse(v, []); return Array.isArray(a) ? a : []; };
const object = v => { const o = parse(v, {}); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; };
const cell = v => (v !== null && typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? (v ? 1 : 0) : v);

/** Every row the backup needs, by table, as the database has it. */
export async function readBackupRows() {
  const out = {};
  for (const t of BACKUP_TABLES) {
    out[t] = (await query(`SELECT * FROM ${t}${SOFT_DELETED.has(t) ? ' WHERE deleted_at IS NULL' : ''} ORDER BY id`))
      .map(({ server_base, edit_times, ...row }) => row);
  }
  return out;
}

/** The rows of an export, or of a backup from before format 2, which held
 *  them as the app shows them (imgUrl, lists, true and false). */
export function rowsFromExport({ foodList, foods = foodList, meals, recipes, diary, activity, fasts, wellness, workouts, goalHistory } = {}) {
  const all = v => (Array.isArray(v) ? v.filter(r => r && typeof r === 'object') : []);
  const picture = ({ imgUrl, ...r }) => ({ ...r, img_url: imgUrl || r.img_url || null });
  return {
    foods: all(foods).map(f => ({ ...picture(f), ...foodCategoryFields({ categories: parse(f.categories, null), category: f.category }) })),
    meals: [...all(meals).map(m => ({ ...picture(m), is_recipe: m.is_recipe ? 1 : 0 })), ...all(recipes).map(m => ({ ...picture(m), is_recipe: 1 }))],
    diary: all(diary).map(({ bodyStats, tombstones, ...d }) => ({ ...d, body_stats: d.body_stats ?? bodyStats ?? {} })),
    activity_log: all(activity), fasts: all(fasts), wellness_data: all(wellness), workouts: all(workouts), goal_history: all(goalHistory),
  };
}

/**
 * Restore `rows` (by table). `installs`: the ids of the phone the backup was
 * made on, when it says. Returns how many of each the backup had.
 */
export async function restoreRows(rows, { installs = null } = {}) {
  const install = await dbInstallId();
  const columns = {}, here = {}, statements = [];
  for (const t of BACKUP_TABLES) {
    // Only this version's columns: a backup from another version may have others.
    columns[t] = new Map((await query(`PRAGMA table_info(${t})`)).map(c => [c.name, c]));
    here[t] = await query(`SELECT * FROM ${t} ORDER BY id`);
  }
  const rowsOf = t => (Array.isArray(rows[t]) ? rows[t].filter(r => r && typeof r === 'object') : []);
  // A null where this version wants a value: its default.
  const values = (t, row, skip = OURS) => Object.entries(row).filter(([k, v]) =>
    columns[t].has(k) && !skip.has(k) && v !== undefined && !(v === null && columns[t].get(k).notnull));
  const insert = (t, row) => {
    const set = [...values(t, row), ['user_id', 1], ...(columns[t].has('sync_status') ? [['sync_status', 'pending']] : [])];
    statements.push({ statement: `INSERT INTO ${t} (${set.map(([k]) => k).join(', ')}) VALUES (${set.map(() => '?').join(', ')})`, values: set.map(([, v]) => cell(v)) });
  };
  const update = (t, id, row) => {
    const set = values(t, row).filter(([k]) => k !== 'id');
    if (columns[t].has('deleted_at')) set.push(['deleted_at', null]);
    if (columns[t].has('sync_status')) set.push(['sync_status', 'pending']);
    statements.push({ statement: `UPDATE ${t} SET ${set.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`, values: [...set.map(([, v]) => cell(v)), id] });
  };
  const counts = {};

  // ── Foods, meals and recipes ──────────────────────────────────────────
  const at = new Map(); // backup row -> { id, server_id } here
  const matched = new Map();
  for (const t of ['foods', 'meals']) {
    const wanted = rowsOf(t).map(r => ({ ...r, name: String(r.name ?? ''), visibility: 'private' }));
    rows = { ...rows, [t]: wanted };
    const live = here[t].filter(h => !h.deleted_at);
    const { pairs } = matchRows(t, wanted, live);
    // One deleted since comes back as itself.
    const again = matchRows(t, wanted.filter(r => !pairs.has(r)), here[t].filter(h => h.deleted_at));
    for (const [r, h] of again.pairs) pairs.set(r, h);
    const taken = new Set(here[t].map(h => h.id));
    let next = Math.max(0, ...here[t].map(h => h.id), ...wanted.map(r => Number(r.id) || 0),
      Number((await query(`SELECT seq FROM sqlite_sequence WHERE name = ?`, [t]))[0]?.seq) || 0);
    for (const r of wanted) {
      const h = pairs.get(r);
      if (h) { matched.set(r, h); at.set(r, { id: h.id, server_id: h.server_id ?? null }); continue; }
      const id = Number.isInteger(r.id) && r.id > 0 && !taken.has(r.id) ? r.id : ++next;
      taken.add(id);
      at.set(r, { id, server_id: null });
    }
  }
  const find = sourceFinder(rows, installs);
  const rowHere = { foods: new Map(here.foods.map(h => [h.id, h])), meals: new Map(here.meals.map(h => [h.id, h])) };
  const name = r => String(r?.name ?? '').trim().toLowerCase();
  // Of a food that isn't in the backup (deleted before it): the phone's own
  // id stays only when it names that food here; a server's says nothing here.
  const keep = it => {
    if (typeof it.food_server_id === 'number' || typeof it.server_id === 'number') return true;
    const h = rowHere[it.is_recipe ? 'meals' : 'foods'].get(it.id);
    return !!h && name(h) === name(it);
  };
  const linkItem = r => { const h = at.get(r); return { id: h.id, food_server_id: h.server_id, ...(h.server_id == null ? { food_device: install } : {}) }; };
  const linkIngredient = (r, it) => {
    const h = at.get(r);
    return { id: h.id, server_id: h.server_id, ...('food_server_id' in it ? { food_server_id: h.server_id } : {}), ...(h.server_id == null ? { food_device: install } : {}) };
  };
  for (const t of ['foods', 'meals']) {
    for (const r of rows[t]) {
      const row = { ...r, id: at.get(r).id };
      if (t === 'meals') row.items = relinkToHere(list(r.items), { find, link: linkIngredient, keep });
      const h = matched.get(r);
      if (!h) { insert(t, row); continue; }
      row.usage_count = Math.max(Number(h.usage_count) || 0, Number(r.usage_count) || 0);
      row.last_used_at = [h.last_used_at, r.last_used_at].filter(Boolean).sort().pop() ?? null;
      // A picture here is not given up for none.
      if (!r.img_url) delete row.img_url;
      delete row.created_at;
      update(t, h.id, row);
    }
  }
  counts.foods = rows.foods.length;
  counts.recipes = rows.meals.filter(m => m.is_recipe).length;
  counts.meals = rows.meals.length - counts.recipes;

  // ── Diary ─────────────────────────────────────────────────────────────
  const dayHere = new Map(here.diary.map(d => [d.date, d]));
  const days = new Map();
  for (const d of rowsOf('diary')) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.date))) continue;
    // An export could hold one date twice (scripts/import-repeat.test.js).
    const same = days.get(d.date);
    days.set(d.date, same ? { ...same, ...d, items: mergeEntries(list(same.items), list(d.items)), water: mergeEntries(list(same.water), list(d.water)) } : d);
  }
  counts.diary = days.size;
  for (const d of days.values()) {
    const { id: _id, ...day } = d;
    day.items = relinkToHere(list(d.items), { find, link: linkItem, keep });
    day.water = list(d.water);
    day.body_stats = object(d.body_stats);
    for (const e of [...day.items, ...day.water]) {
      if (e?.uuid) statements.push({ statement: `DELETE FROM diary_tombstones WHERE date = ? AND uuid = ?`, values: [d.date, e.uuid] });
    }
    const h = dayHere.get(d.date);
    if (!h) { insert('diary', day); continue; }
    if (h.deleted_at) {
      // Nothing of the deleted day comes back with it.
      update('diary', h.id, { notes: null, notes_updated_at: null, completed_at: null, completed_meals: null, ...day });
      continue;
    }
    day.items = mergeEntries(list(h.items), day.items);
    day.water = mergeEntries(list(h.water), day.water);
    day.body_stats = mergeStats(object(h.body_stats), day.body_stats);
    if (!String(day.notes ?? '').trim()) { delete day.notes; delete day.notes_updated_at; }
    if (!day.completed_at) delete day.completed_at;
    const slots = [...new Set([...list(h.completed_meals), ...list(day.completed_meals)])].sort((a, b) => a - b);
    day.completed_meals = slots.length ? slots : null;
    update('diary', h.id, day);
  }

  // ── Activities and fasts ──────────────────────────────────────────────
  const activities = rowsOf('activity_log').filter(a => a.date && a.name)
    .map(a => ({ ...a, name: String(a.name).slice(0, 80), kcal: Math.max(0, Math.round(Number(a.kcal) || 0)) }));
  const { pairs: done } = matchRows('activity', activities, here.activity_log.filter(a => !a.deleted_at));
  for (const r of activities) {
    const { id: _id, ...a } = r;
    if (done.has(r)) update('activity_log', done.get(r).id, a); else insert('activity_log', a);
  }
  counts.activity = activities.length;

  const fastHere = new Map(here.fasts.filter(f => !f.deleted_at).map(f => [f.start_at, f]));
  let running = here.fasts.some(f => !f.deleted_at && !f.end_at);
  counts.fasts = 0;
  for (const { id: _id, ...f } of rowsOf('fasts')) {
    if (!f.start_at) continue;
    const h = fastHere.get(f.start_at);
    // One running here and finished in the backup ends as it did there. A
    // running one isn't added beside the one running here.
    if (h && !h.end_at && f.end_at) { update('fasts', h.id, f); running = false; }
    if (!h && !f.end_at && running) continue;
    counts.fasts++;
    if (h) continue;
    insert('fasts', { ...f, goal_hours: Number(f.goal_hours) || 16 });
    fastHere.set(f.start_at, f);
    if (!f.end_at) running = true;
  }

  // ── Wearable data and goal days: one row per key ──────────────────────
  const indexes = {};
  const index = (t, key) => (indexes[t] ||= new Map(here[t].map(h => [key.map(k => h[k]).join('\n'), h])));
  const upsert = (t, key, { id: _id, ...row }) => {
    const known = index(t, key), k = key.map(c => row[c]).join('\n'), h = known.get(k);
    if (!h) { insert(t, row); known.set(k, {}); } else if (h.id != null) update(t, h.id, row);
  };
  counts.wellness = 0;
  for (const w of rowsOf('wellness_data')) {
    if (!w.date || !w.metric_type) continue;
    const row = { ...w, source: w.source || 'health_connect' };
    counts.wellness++;
    // A day still being read has newer numbers here than the backup had.
    const h = index('wellness_data', ['date', 'source', 'metric_type']).get([row.date, row.source, row.metric_type].join('\n'));
    if (h && String(h.synced_at || '').replace('T', ' ') > String(row.synced_at || '').replace('T', ' ')) continue;
    upsert('wellness_data', ['date', 'source', 'metric_type'], row);
  }
  counts.workouts = 0;
  for (const w of rowsOf('workouts')) {
    if (!w.date || w.source_id == null) continue;
    const row = { ...w, source: w.source || 'fitbit', source_id: String(w.source_id) };
    if (!row.gps_data) delete row.gps_data;
    upsert('workouts', ['source', 'source_id'], row);
    counts.workouts++;
  }
  counts.goal_history = 0;
  for (const g of rowsOf('goal_history')) {
    if (!isGoalHistoryDate(String(g.effective_date || ''))) continue;
    const changed_at = g.changed_at || new Date().toISOString();
    upsert('goal_history', ['effective_date'], { ...g, snapshot: g.snapshot ?? {}, changed_at, updated_at: g.updated_at || changed_at, source: g.source || 'backup' });
    counts.goal_history++;
  }

  if (statements.length) await (await getDb()).executeSet(statements);
  return counts;
}
