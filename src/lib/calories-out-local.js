/**
 * calories-out-local.js: the phone's own answer to
 * /api/wellness/calories-out?date=YYYY-MM-DD, the burn a Dynamic calorie goal
 * is built on. Used in local mode, and in server mode when the server can't
 * be reached (the wellness rows are synced to the phone).
 *
 * The same rule as caloriesOutFor in server/lib/effective-goal.js, kept so by
 * scripts/calories-out-local.test.js: the day before the date asked for, from
 * the first source that has it. Wearables give a whole day's burn; LiftTrace
 * gives its workouts only, so it comes last unless the person said otherwise
 * (lifttraceOverlapFill off).
 */
import { getDb, LOCAL_USER_ID } from './db-native.js';
import { DB } from './db.js';

const WEARABLES = ['garmin', 'health_connect', 'fitbit'];

export async function caloriesOutLocal(path) {
  const date = new URLSearchParams(path.split('?')[1] || '').get('date');
  const base = date ? new Date(date + 'T12:00:00Z') : new Date();
  base.setUTCDate(base.getUTCDate() - 1);
  const yesterday = base.toISOString().slice(0, 10);
  const db = await getDb();
  const r = await db.query(
    `SELECT source, value FROM wellness_data
     WHERE user_id = ? AND date = ? AND metric_type = 'calories_out'`,
    [LOCAL_USER_ID, yesterday]
  );
  const rows = r?.values || [];
  const priority = DB.getSetting('lifttraceOverlapFill', true) !== false
    ? [...WEARABLES, 'lifttrace'] : ['lifttrace', ...WEARABLES];
  for (const source of priority) {
    const row = rows.find(x => x.source === source);
    if (row) return { calories_out: row.value, source, date: yesterday };
  }
  return { calories_out: null, source: null, date: yesterday };
}
