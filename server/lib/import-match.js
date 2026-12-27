/**
 * import-match.js: which rows of a backup or export are already here, and
 * which food, meal or recipe of it each diary item and ingredient came from.
 *
 * Shared by the server's JSON import (routes/data.js) and the Android app
 * without a server (src/lib/restore-local.js). Rows come back under other
 * ids than they had, so whatever names one by its old id has to follow it;
 * left as it was, it names another food, or none.
 */
const norm = s => String(s ?? '').trim().toLowerCase();
const parsed = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
const num = v => (v == null || v === '' ? null : Number(v));

// Stored as "2026-10-01 08:00:00" (UTC) or as an ISO time.
function instant(s) {
  if (!s) return null;
  const t = String(s).replace(' ', 'T');
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t}Z`);
  return Number.isFinite(ms) ? ms : null;
}

// Two rows with the same content: the same text here.
function nutritionText(v) {
  const n = parsed(v) || {};
  return JSON.stringify(Object.keys(n).filter(k => k !== '_derived' && n[k] != null && n[k] !== '').sort().map(k => [k, typeof n[k] === 'object' ? n[k] : String(n[k])]));
}
const CONTENT = {
  foods: r => [norm(r.name), norm(r.brand), num(r.portion ?? 100), r.unit || 'g', r.barcode || '', nutritionText(r.nutrition)],
  meals: r => [norm(r.name), num(r.portion ?? 100), r.unit || 'g', nutritionText(r.nutrition),
    ...(Array.isArray(parsed(r.items)) ? parsed(r.items) : []).map(i => [norm(i?.name), num(i?.portion), i?.unit || '', num(i?.quantity ?? 1)])],
  activity: r => [r.date, norm(r.name), Math.round(Number(r.kcal) || 0), num(r.duration_min), r.distance == null ? '' : String(r.distance)],
};

/**
 * Pair the rows of a backup with the ones here, one to one, the surest
 * first: from the same source (a CookTrace recipe), made at the same moment
 * under the same name (many foods share one: an import makes them at once),
 * the same row of a server, renamed since, then the same content (a copy an
 * older import made with its own time). `here` must not hold deleted rows the import should bring back.
 * Returns { pairs: Map(row -> row here), copies: rows paired by content alone
 * (nothing to bring back), sameSource: whether the backup was made on this
 * very database, so its ids are ids here }.
 */
export function matchRows(kind, rows, here) {
  const pairs = new Map(), used = new Set();
  const copies = new Set();
  let sameId = 0, otherId = 0, otherServer = 0;
  const phones = rows.some(r => 'server_id' in r) || here.some(r => 'server_id' in r);
  const type = r => (kind === 'meals' ? `${r.is_recipe ? 1 : 0}|` : kind === 'activity' ? `${r.date}|` : '');
  // How many rows each side made at that moment (and under that name).
  const counted = (list, of) => list.reduce((m, r) => m.set(of(r), (m.get(of(r)) || 0) + 1), new Map());
  const onlyOne = of => { const a = counted(rows, of), b = counted(here, of); return r => a.get(of(r)) === 1 && b.get(of(r)) === 1; };
  const made = r => instant(r.created_at);
  const madeNamed = r => `${type(r)}${made(r)}\n${norm(r.name)}`;
  const nameOnce = onlyOne(madeNamed), timeOnce = onlyOne(r => type(r) + made(r));
  // Not between two servers: their ids say nothing about each other.
  const serverId = r => ('server_id' in r ? r.server_id : phones ? r.id : null);
  const passes = [
    r => (r.source_app && r.source_external_id ? `${r.source_app}\n${r.source_external_id}` : null),
    r => (made(r) != null && serverId(r) != null ? `${madeNamed(r)}\n${serverId(r)}` : null),
    r => (made(r) != null && r.id != null ? `${madeNamed(r)}\n${norm(r.brand)}\n${r.id}` : null),
    r => (made(r) != null ? `${madeNamed(r)}\n${norm(r.brand)}` : null),
    r => (made(r) != null && nameOnce(r) ? madeNamed(r) : null),
    r => (serverId(r) != null ? `${serverId(r)}\n${norm(r.name)}` : null),
    // Renamed since: by its id, which means another row in another database.
    // Rows of one name under two ids say it is one; then only a row made at
    // a moment of its own.
    r => (made(r) != null && serverId(r) != null && (timeOnce(r) || !otherServer) ? `${made(r)}\n${serverId(r)}` : null),
    r => (made(r) != null && r.id != null && (timeOnce(r) || !otherId) ? `${made(r)}\n${r.id}` : null),
    r => JSON.stringify(CONTENT[kind](r)),
  ];
  const byTime = new Set([1, 2, 3, 4, 6, 7]);
  passes.forEach((keyOf, pass) => {
    const at = new Map();
    for (const h of here) {
      if (used.has(h)) continue;
      const k = keyOf(h);
      if (k == null) continue;
      if (at.has(type(h) + k)) at.get(type(h) + k).push(h); else at.set(type(h) + k, [h]);
    }
    for (const r of rows) {
      if (pairs.has(r)) continue;
      const k = keyOf(r);
      const h = k == null ? null : at.get(type(r) + k)?.shift();
      if (!h) continue;
      pairs.set(r, h);
      used.add(h);
      if (pass === passes.length - 1) copies.add(r);
      if (!byTime.has(pass)) continue;
      if (r.id === h.id) sameId++; else otherId++;
      if (serverId(r) != null && serverId(h) != null && serverId(r) !== serverId(h)) otherServer++;
    }
  });
  return { pairs, copies, sameSource: sameId > 0 && !otherId };
}

/**
 * Finds the backup's own food, meal or recipe a diary item or ingredient
 * names. A server's rows carry its id in `id`; a phone's carry the phone's
 * in `id` and the server's in `server_id` (null: never went up).
 * `installs`: the ids of the phone the backup was made on, when it says.
 */
export function sourceFinder({ foods = [], meals = [] }, installs = null) {
  const pool = rows => {
    const byServer = new Map(), byPhone = new Map();
    for (const r of rows) {
      if (!r || r.id == null && r.server_id == null) continue;
      const phone = 'server_id' in r;
      const server = phone ? r.server_id : r.id;
      if (server != null) byServer.set(Number(server), r);
      if (phone && r.id != null) byPhone.set(Number(r.id), r);
    }
    return { byServer, byPhone };
  };
  const pools = { foods: pool(foods), meals: pool(meals) };
  return it => {
    const { byServer, byPhone } = pools[it.is_recipe ? 'meals' : 'foods'];
    const same = r => (r && norm(r.name) === norm(it.name) ? r : null);
    const server = typeof it.food_server_id === 'number' ? it.food_server_id : typeof it.server_id === 'number' ? it.server_id : null;
    if (server != null) return byServer.get(server) || null;
    if (typeof it.id !== 'number') return null;
    const unsent = it.food_server_id === null || ('server_id' in it && it.server_id == null);
    // A phone's own id: that phone's row, or by name when it isn't said which phone.
    if (it.food_device && installs) return installs.has(it.food_device) ? byPhone.get(it.id) || null : null;
    if (unsent) return same(byPhone.get(it.id));
    if (byPhone.size) return same(byPhone.get(it.id)) || same(byServer.get(it.id));
    return byServer.get(it.id) || null;
  };
}

/**
 * The items with every id pointing at the rows here. `find`: sourceFinder's.
 * `link(row, item)`: the ids to put on an item of that backup row. `keep(item)`:
 * whether the ids of an item of no row in the backup still mean its food here;
 * when they don't they go, since they'd name another one. What was logged
 * (name, amount, nutrition) never changes.
 */
export function relinkToHere(items, { find, link, keep }) {
  if (!Array.isArray(items)) return items;
  return items.map(it => {
    if (!it || typeof it !== 'object') return it;
    let next = it;
    const row = find(it);
    if (row || (['id', 'food_server_id', 'server_id'].some(k => typeof it[k] === 'number') && !keep(it))) {
      const { id: _i, food_server_id: _f, server_id: _s, food_device: _d, ...rest } = it;
      next = { ...rest, ...(row ? link(row, it) : {}) };
    }
    if (Array.isArray(next._splitItems)) next = { ...next, _splitItems: relinkToHere(next._splitItems, { find, link, keep }) };
    return next;
  });
}

/** A day's entries: the backup's first, then the ones only here (logged
 *  since). An entry is the same by its uuid or, where one of the two is from
 *  before uuids, by what it says; it keeps the uuid it has here. */
export function mergeEntries(here, backup) {
  const says = e => JSON.stringify([e?.name, e?.addedAt, e?.meal, e?.portion, e?.unit, e?.quantity, e?.amount, e?.time].map(v => v ?? null));
  const left = new Set(here);
  const take = (e, same) => { for (const h of left) if (same(h)) { left.delete(h); return h; } return null; };
  const byUuid = backup.map(e => (e?.uuid ? take(e, h => h?.uuid === e.uuid) : null));
  const out = backup.map((e, i) => {
    const h = byUuid[i] || take(e, x => (!e?.uuid || !x?.uuid) && says(x) === says(e));
    return h?.uuid && !e?.uuid ? { ...e, uuid: h.uuid } : e;
  });
  return [...out, ...left];
}

/** A day's measurements, each on its own, the backup's before the one here.
 *  A unit goes with its value: a day whose weight was cleared still has one.
 *  Lengths share one unit tag, so the ones only here are put in the backup's. */
const LENGTHS = ['neck', 'waist', 'hips', 'chest', 'thighs', 'biceps', 'calves'];
export function mergeStats(here, backup) {
  const has = (o, k) => o[k] != null && o[k] !== '';
  const lengths = LENGTHS.some(k => has(backup, k));
  const valued = k => (k === 'weight_unit' ? has(backup, 'weight') : k === 'lengths_unit' ? lengths : true);
  const out = { ...here, ...Object.fromEntries(Object.entries(backup).filter(([k]) => has(backup, k) && valued(k))) };
  if (has(backup, 'weight') && !backup.weight_unit) delete out.weight_unit;
  if (lengths) {
    if (!backup.lengths_unit) delete out.lengths_unit;
    for (const k of LENGTHS) {
      if (!has(here, k) || has(backup, k)) continue;
      const [from, to] = [here.lengths_unit, backup.lengths_unit];
      out[k] = from && to && from !== to ? Math.round(Number(here[k]) * (to === 'cm' ? 2.54 : 1 / 2.54) * 10) / 10 : here[k];
    }
  }
  for (const k of Object.keys(here)) if (!/_unit$/.test(k) && has(here, k) && !has(out, k)) out[k] = here[k];
  return out;
}
