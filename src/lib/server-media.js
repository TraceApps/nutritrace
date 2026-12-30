/**
 * server-media.js: pictures, audio and video from a plain-HTTP server, in
 * the Android app (from TraceApps/nutritrace#194).
 *
 * The app's page is https://app.<app>.local, so anything it shows from an
 * http:// server is mixed content. Chromium refuses mixed-content images,
 * audio and video from an IP address in every mode, MIXED_CONTENT_ALWAYS_ALLOW
 * included (blink MixedContentChecker: `!GURL(url).HostIsIPAddress()`), so a
 * server at http://192.168.1.20:3004 showed no pictures at all, while
 * fetch() to it worked. Such an address goes through the app's own origin
 * instead: https://app.<app>.local/_server-media/<address>, which the
 * Android side (ServerMediaPlugin.java) fetches and hands back, with Range
 * for audio and video. Only servers the person said Connect Anyway to are
 * rewritten here, and the Android side refuses every other address.
 *
 * That path means nothing outside this WebView, so it never leaves it: what
 * goes to the server (fetch, XMLHttpRequest, CapacitorHttp) or into the
 * app's database is scrubbed back to the server's own address
 * (scrubServerMedia), as well as the places that hand an address on.
 *
 * The same file is in all four Trace apps; keep the copies identical.
 */
import { Capacitor } from '@capacitor/core';
import { confirmedOrigins, plainHttpConfirmed } from './plain-http.js';

export const SERVER_MEDIA_PATH = '/_server-media/';

const _android = (() => {
  try { return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'; } catch { return false; }
})();

// A Capacitor plugin answers every property, `then` too, so it must never be
// awaited or returned from an async function: it would be taken for a
// promise and its native "then" call would fail. It travels in a box.
let _box = null;
async function _native() {
  if (!_box) _box = { plugin: (await import('@capacitor/core')).registerPlugin('ServerMedia') };
  return _box;
}

const _pageOrigin = () => (typeof window !== 'undefined' ? window.location.origin : '');

// encodeURIComponent leaves !'()* as they are; escaping them too keeps the
// encoded address to letters, digits, - _ . ~ and %XX, so its end is plain
// in any text it sits in (scrubServerMediaText).
const _encode = (url) => encodeURIComponent(url).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const ENCODED = '[A-Za-z0-9\\-_.~%]+';

/**
 * The address the page should load `url` from: the same-origin path for a
 * confirmed plain-HTTP server in the Android app, else `url` unchanged.
 */
export function serverMediaUrl(url, { android = _android, origin } = {}) {
  if (!android || typeof url !== 'string' || !/^http:\/\//i.test(url)) return url;
  if (!plainHttpConfirmed(url)) return url;
  return `${origin ?? _pageOrigin()}${SERVER_MEDIA_PATH}${_encode(url)}`;
}

/**
 * The server address behind a serverMediaUrl(), else `url` unchanged. For
 * anything kept or sent on (a saved food, a recipe, the native player).
 */
export function serverMediaSource(url, { origin } = {}) {
  if (typeof url !== 'string') return url;
  const own = origin ?? _pageOrigin();
  const prefix = `${own}${SERVER_MEDIA_PATH}`;
  if (!own || !url.startsWith(prefix)) return url;
  try { return decodeURIComponent(url.slice(prefix.length)); } catch { return url; }
}

/**
 * Every serverMediaUrl() inside a text, back to the server's address. `json`
 * when the text is JSON, so an address with a quote in it stays valid there.
 */
export function scrubServerMediaText(text, { origin, json = false } = {}) {
  if (typeof text !== 'string' || !text.includes(SERVER_MEDIA_PATH)) return text;
  const own = origin ?? _pageOrigin();
  if (!own) return text;
  const prefix = `${own}${SERVER_MEDIA_PATH}`.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return text.replace(new RegExp(prefix + `(${ENCODED})`, 'g'), (whole, enc) => {
    let url;
    try { url = decodeURIComponent(enc); } catch { return whole; }
    return json ? JSON.stringify(url).slice(1, -1) : url;
  });
}

/**
 * The same for a value: strings, and the strings inside arrays and plain
 * objects. Anything else (numbers, Blobs, FormData) is returned as it is.
 */
export function scrubServerMedia(value, opts) {
  if (typeof value === 'string') return scrubServerMediaText(value, opts);
  if (Array.isArray(value)) return value.map(v => scrubServerMedia(v, opts));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubServerMedia(v, opts);
    return out;
  }
  return value;
}

/** A fetch/XMLHttpRequest body with the app's own media path scrubbed out. */
export function scrubServerMediaBody(body, opts) {
  if (typeof body !== 'string' || !body.includes(SERVER_MEDIA_PATH)) return body;
  try {
    return JSON.stringify(scrubServerMedia(JSON.parse(body), opts));
  } catch {
    return scrubServerMediaText(body, opts);
  }
}

/**
 * The app's SQLite connection, with the values of every run, query and
 * executeSet scrubbed: what the database keeps (and sync later sends) is the
 * server's address, and a lookup by a shown address finds it.
 */
export function scrubDatabaseValues(conn) {
  if (!conn || conn.__serverMediaScrubbed) return conn;
  for (const name of ['run', 'query']) {
    const call = conn[name];
    if (typeof call !== 'function') continue;
    conn[name] = function (statement, values, ...rest) {
      return call.call(this, statement, Array.isArray(values) ? scrubServerMedia(values) : values, ...rest);
    };
  }
  const set = conn.executeSet;
  if (typeof set === 'function') {
    conn.executeSet = function (statements, ...rest) {
      const clean = Array.isArray(statements)
        ? statements.map(s => (s && Array.isArray(s.values) ? { ...s, values: scrubServerMedia(s.values) } : s))
        : statements;
      return set.call(this, clean, ...rest);
    };
  }
  conn.__serverMediaScrubbed = true;
  return conn;
}

/**
 * Tell the Android side which servers it may fetch for the page. It keeps
 * the list across restarts, so pictures on the first screen don't wait for
 * this call.
 */
export async function shareServerMediaOrigins({ android = _android, plugin } = {}) {
  if (!android) return false;
  try {
    const target = plugin || (await _native()).plugin;
    await target.setOrigins({ origins: confirmedOrigins() });
    return true;
  } catch {
    return false;
  }
}
