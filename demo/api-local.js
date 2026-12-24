/**
 * The demo's API: the Android app's on-device one, plus the few calls only
 * the web app makes. Pictures are kept as data URLs in the database, since
 * there is nowhere to upload them.
 */
import { NtApiNative as Local } from '../src/lib/api-native.js';
import { getDb, LOCAL_USER_ID } from '../src/lib/db-native.js';
import { dataUrl } from './files.js';

const refuse = async () => { throw Object.assign(new Error('Not available in the demo'), { status: 403 }); };

// The sample wellness data reads as a connected Fitbit; nothing else is.
const STATUS = /^\/api\/wellness\/(fitbit|garmin|withings|google-health)\/status$/;
const LOCAL_WRITES = /^\/api\/fasts(\/|$)/;

async function workouts(path) {
  const q = new URLSearchParams(path.split('?')[1]);
  const [from, to] = q.get('date') ? [q.get('date'), q.get('date')] : [q.get('from') || '0', q.get('to') || '9'];
  const r = await (await getDb()).query('SELECT * FROM workouts WHERE user_id = ? AND date BETWEEN ? AND ? ORDER BY start_time', [LOCAL_USER_ID, from, to]);
  return r.values;
}

export const NtApiNative = {
  ...Local,
  uploadImage: dataUrl,
  async get(path) {
    const status = path.match(STATUS);
    if (status) return { connected: status[1] === 'fitbit', configured: status[1] === 'fitbit' };
    if (path.startsWith('/api/wellness/fitbit/workouts')) return workouts(path);
    if (path === '/api/ai/history') return [];
    if (path.startsWith('/api/coaching')) return refuse();
    return Local.get(path);
  },
  async post(path, body) { return LOCAL_WRITES.test(path) ? Local.post(path, body) : refuse(); },
  async patch(path, body) { return LOCAL_WRITES.test(path) ? Local.patch(path, body) : refuse(); },
  async del(path) { return LOCAL_WRITES.test(path) || path === '/api/data' ? Local.del(path) : refuse(); },
  put: refuse, updateProfile: refuse,
};
