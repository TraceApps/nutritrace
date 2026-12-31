import db from '../db.js';

// The setting that holds the address of each app a recipe or food can come
// from. That app is usually on the home network, so its pictures may be
// downloaded from there for any account (lib/image-localizer.js), but only
// from the address the account itself saved.
const SOURCE_URL_SETTING = new Map([
  ['cooktrace', 'cooktraceBaseUrl'],
  ['mealie', 'mealieBaseUrl'],
  ['tandoor', 'tandoorBaseUrl'],
]);

/** localizeImage's trustedOrigins for something imported from `sourceApp`. */
export function trustedOriginsForSource(userId, sourceApp) {
  const key = SOURCE_URL_SETTING.get(sourceApp);
  if (!key) return [];
  const row = userId == null
    ? db.prepare(`SELECT value FROM user_settings WHERE key = ? AND deleted_at IS NULL LIMIT 1`).get(key)
    : db.prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = ? AND deleted_at IS NULL`).get(userId, key);
  const v = (row?.value || '').replace(/^"|"$/g, '');
  return v ? [v] : [];
}
