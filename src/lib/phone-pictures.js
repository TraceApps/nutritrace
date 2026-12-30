/**
 * Pictures that are files on this phone (file://...): a profile photo or an
 * imported picture in Use Locally (api-native.js uploadImage) and the
 * pictures of a restored backup (local-backup.js). platform.js
 * resolveAssetUrl shows them. No server or other device can open them, so
 * what goes to a server carries the picture itself, as a photo taken with no
 * connection does; the server keeps it as a file (image-localizer.js).
 */
import { phoneFileAddress } from './image-address.js';

// The two folders the app keeps pictures in, by the names it gives them (no
// % or .. to lead elsewhere). Never another file of the app's, whatever a
// row from a server or an import says.
const PICTURE = /^file:\/\/\/[\w./-]*\/files\/(?:uploads|nutritrace-images)\/[\w.-]+$/;
export const isPhonePicture = url => typeof url === 'string' && PICTURE.test(url) && !url.includes('..');

// By the first bytes, as base64. Anything else isn't a picture and stays here.
const TYPES = [[/^\/9j\//, 'jpeg'], [/^iVBOR/, 'png'], [/^R0lG/, 'gif'], [/^UklG/, 'webp'], [/^Qk/, 'bmp'], [/^AAAA..Z0eX/, 'heic']];

// The server takes a row of up to 6 MB: a larger picture is scaled down
// until it fits, as a new photo is.
const MAX_DATA_URL = 5_000_000;

/** The picture as a data URL, or null when this phone doesn't have it. */
export async function readPhonePicture(url) {
  if (!isPhonePicture(url)) return null;
  try {
    const { Filesystem } = await import('@capacitor/filesystem');
    const { data } = await Filesystem.readFile({ path: url });
    const type = typeof data === 'string' ? TYPES.find(([start]) => start.test(data))?.[1] : null;
    if (!type) return null;
    let full = `data:image/${type};base64,${data}`;
    if (full.length > MAX_DATA_URL) {
      const { fitImageDataUrl } = await import('./image-fit.js');
      for (const size of [1920, 1440, 1080, 720]) {
        full = await fitImageDataUrl(full, size);
        if (full.length <= MAX_DATA_URL) break;
      }
    }
    return full.length <= MAX_DATA_URL ? full : null;
  } catch { return null; }
}

/** What to send for a picture: a file of this phone's as the picture itself (null without it), anything else as it is. */
export async function pictureToSend(url) {
  const own = phoneFileAddress(url);
  return typeof own === 'string' && own.startsWith('file:') ? readPhonePicture(own) : url;
}

/**
 * Whether a picture named by a row from the server is surely this phone's
 * file. Restored backups once named theirs food-1.jpg on every phone, so
 * only a name with its own time counts.
 */
export const surelyThisPhones = url => isPhonePicture(url) && /\/(?:uploads\/img_|nutritrace-images\/)\d{13}[_-][^/]*$/.test(url);

/** Clear All Data in Use Locally: the photos go with the foods and meals
 *  they were of. `keep`: addresses that stay (the profile photo). */
export async function clearPhonePictures(keep = []) {
  const kept = new Set(keep.map(u => String(phoneFileAddress(u) || '').split('/').slice(-2).join('/')));
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  for (const dir of ['uploads', 'nutritrace-images']) {
    // No folder: no pictures yet.
    const { files } = await Filesystem.readdir({ path: dir, directory: Directory.Data }).catch(() => ({ files: [] }));
    for (const f of files || []) {
      const path = `${dir}/${typeof f === 'string' ? f : f.name}`;
      if (!kept.has(path)) await Filesystem.deleteFile({ path, directory: Directory.Data });
    }
  }
}
