/**
 * image-address.js: the address to keep for a picture, from the one a
 * screen showed it by (platform.js resolveAssetUrl).
 *
 * On Android a screen shows a picture by its offline copy
 * (.../_capacitor_file_/.../image_cache/<hash>), by this server's full
 * address, or through the app for a plain-HTTP server (server-media.js).
 * What a food, a meal or an ingredient keeps is the picture's own address:
 * /uploads/... for this server's pictures, so they still show after the
 * server's address changes and on every other device.
 *
 * Only this server's /uploads/ is shortened. A recipe brought from
 * CookTrace keeps CookTrace's full address (its API gives
 * http(s)://<cooktrace>/uploads/...), which on this server's /uploads/
 * would be another picture or none.
 */
import { serverMediaSource } from './server-media.js';

/** This server's upload by full address -> its /uploads/ path; anything else as it is. */
export function ownUploadPath(url, server) {
  const base = String(server || '').trim().replace(/\/+$/, '');
  return base && typeof url === 'string' && url.startsWith(base + '/uploads/') ? url.slice(base.length) : url;
}

/**
 * @param shown    the address a screen showed
 * @param restore  offline copy -> its original (platform.js restoreCachedAssetUrl), null when unknown
 * @param server   this server's address (the saved one, or the last one used)
 * @param onPhone  Use Locally: a picture that exists only on this phone (and
 *                 a copy the map doesn't know) is kept as it is. Connected,
 *                 neither means anything to the server: ''.
 */
export function keptImageAddress(shown, { restore, server, onPhone = false } = {}) {
  if (!shown || typeof shown !== 'string') return shown;
  const url = serverMediaSource(shown);
  if (url.includes('/image_cache/')) {
    const original = restore ? restore(url) : null;
    if (original) return ownUploadPath(original, server);
    return onPhone ? url : '';
  }
  if (url.includes('_capacitor_file_') || url.startsWith('file:')) return onPhone ? url : '';
  return ownUploadPath(url, server);
}
