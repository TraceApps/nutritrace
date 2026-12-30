/**
 * label-photo.js: the picture Scan Label reads, from the camera or from the
 * pictures already on the device (nutritrace#354). The same file in
 * NutriTrace and CookTrace, so keep the copies identical.
 *
 * On a phone, a tablet or the Android app the caller asks which one first
 * (`asksForSource`). A computer goes straight to the file picker: desktop
 * browsers ignore the "open the camera" hint, so both would do the same.
 */
import { isNative } from './platform.js';

/** Do Camera and Gallery mean different things on this device? */
export const asksForSource = () => isNative
  || (typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches);

// Wide enough to read small print. The Android app has always used it.
const WIDTH = 1600;
// Above this, some AI providers refuse the picture.
const MAX_LENGTH = 4_000_000;
const KNOWN = /^data:image\/(jpeg|png|webp|gif);/i;

/** A data URL as { mimeType, base64 }, or null when it isn't one. */
export function splitDataUrl(dataUrl) {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(String(dataUrl || ''));
  return m ? { mimeType: m[1], base64: m[2] } : null;
}

const read = (file) => new Promise((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result || ''));
  reader.onerror = () => resolve('');
  reader.readAsDataURL(file);
});

// Only a very large picture, or a format the providers don't take, is redrawn.
async function readable(file) {
  const original = await read(file);
  if (KNOWN.test(original) && original.length <= MAX_LENGTH) return original;
  try {
    const img = new Image();
    img.src = original;
    await img.decode();
    const scale = Math.min(1, WIDTH / img.naturalWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    // JPEG has no transparency: without this a see-through label turns black.
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch {
    return original; // The browser can't open it: let the provider try.
  }
}

// A new input for each pick, so closing the picker leaves nothing behind that
// would answer the next one as well.
function pickFile(fromCamera) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (fromCamera) input.setAttribute('capture', 'environment');
    input.style.display = 'none';
    const done = (file) => { input.remove(); resolve(file || null); };
    input.addEventListener('change', () => done(input.files?.[0]));
    input.addEventListener('cancel', () => done(null));
    document.body.appendChild(input);
    input.click();
  });
}

/** The chosen picture as { mimeType, base64 }, or null when nothing was picked. */
export async function pickLabelPhoto(fromCamera) {
  if (isNative) {
    try {
      const { Camera, CameraResultType, CameraSource } = await import('@capacitor/camera');
      const photo = await Camera.getPhoto({
        quality: 80,
        width: WIDTH,
        resultType: CameraResultType.Base64,
        source: fromCamera ? CameraSource.Camera : CameraSource.Photos,
      });
      return { base64: photo.base64String, mimeType: `image/${photo.format || 'jpeg'}` };
    } catch {
      return null; // Closing the camera or the picker leaves things as they were.
    }
  }
  const file = await pickFile(fromCamera);
  return file ? splitDataUrl(await readable(file)) : null;
}
