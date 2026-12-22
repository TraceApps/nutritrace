const server = () => process.env.NT_SERVER || null;
// NT_BROWSER=1 runs the same app code as the browser (PWA): no native
// SQLite, the offline queue in IndexedDB (indexeddb.mjs).
export const isNative = process.env.NT_BROWSER !== '1';
export const getServerUrl = server;
export const getAuthToken = () => process.env.NT_TOKEN || null;
export const setAuthToken = t => { if (t == null) delete process.env.NT_TOKEN; else process.env.NT_TOKEN = t; };
export const apiUrl = p => (server() || '') + p;
// The image map (original address -> offline copy): empty unless a test
// sets one, and then pictures show by their copy as on the phone.
let imageMap = {};
export const resolveAssetUrl = x => imageMap[x] ?? x;
export const restoreCachedAssetUrl = x => Object.keys(imageMap).find(k => imageMap[k] === x && k.startsWith('/uploads/'))
  ?? Object.keys(imageMap).find(k => imageMap[k] === x) ?? null;
export const getNativeMode = () => (server() ? 'server' : 'local');
export const setNativeMode = () => {};
export const setServerUrl = () => {};
export const needsNativeSetup = () => false;
export const iconUrl = x => x;
export const bootMirrorAuth = () => {};
export const loadImageMap = async () => ({});
export const setImageMap = m => { imageMap = m || {}; };
export const explainConnectError = e => String(e);
