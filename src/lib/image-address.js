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

/** A file on this phone as a screen shows it (platform.js resolveAssetUrl) -> its file:// address; anything else as it is. */
export function phoneFileAddress(url) {
  const at = typeof url === 'string' ? url.indexOf('/_capacitor_file_/') : -1;
  return at < 0 || url.includes('/image_cache/') ? url : 'file://' + url.slice(at + '/_capacitor_file_'.length);
}

/**
 * @param shown    the address a screen showed
 * @param restore  offline copy -> its original (platform.js restoreCachedAssetUrl), null when unknown
 * @param server   this server's address (the saved one, or the last one used)
 * @param onPhone  Use Locally: an offline copy the map doesn't know is kept
 *                 as it is. Connected, it means nothing to the server: ''.
 */
export function keptImageAddress(shown, { restore, server, onPhone = false } = {}) {
  if (!shown || typeof shown !== 'string') return shown;
  const url = serverMediaSource(shown);
  if (url.includes('/image_cache/')) {
    const original = restore ? restore(url) : null;
    if (original) return ownUploadPath(original, server);
    return onPhone ? url : '';
  }
  // A file on a phone, shown through the app's address: back to file://. It
  // stays that until the phone that has it sends the picture (phone-pictures.js).
  return ownUploadPath(phoneFileAddress(url), server);
}
