// Install console.* wrappers BEFORE any other import logs anything,
// so the in-app diagnostic-log buffer captures the full app lifecycle.
import { setAppVersion } from './lib/log-capture.js';
import { APP_VERSION } from './lib/version.js';
import { installRequestIdFetch } from './lib/request-id-fetch.js';
import { Capacitor } from '@capacitor/core';
import { imagePolicy } from './lib/plain-http.js';
import { shareServerMediaOrigins } from './lib/server-media.js';
setAppVersion(APP_VERSION);
const _native = Capacitor.isNativePlatform();
installRequestIdFetch({ native: _native });
// Android app: images over plain http:// only from a confirmed server on your
// own network, as fetch and CapacitorHttp (lib/plain-http.js, #194).
if (_native) {
  const csp = document.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content = imagePolicy();
  document.head.prepend(csp);
  shareServerMediaOrigins();
}
import { startViewportProbe } from './lib/viewport-probe.js';
startViewportProbe();
// Exposed for iconUrl() in platform.js: appended to every icon <img>
// src as ?v=<version> so a shipped icon fix isn't hidden behind the
// browser's aggressive PNG cache on the next boot.
if (typeof window !== 'undefined') window.__NT_VERSION__ = APP_VERSION;

import './styles/tokens.css';
import './styles/base.css';
import './styles/typography.css';
import './styles/animations.css';
import './styles/buttons.css';
import './styles/forms.css';
// Last, so its rules win over the layouts they move off a crease.
import './styles/fold.css';
import './lib/bar-theme.js';
import App from './App.svelte';
import { DB } from './lib/db.js';
import { waitLocale, locale } from 'svelte-i18n';
import { initI18n } from './i18n/index.js';

// Pick browser-detected locale for first paint; the App-level subscription to
// the `language` store flips it to the user's saved preference once that loads.
initI18n();

// The system's light or dark is followed only when the choice saved for this
// account is System (DB.getSetting, as the settings store reads it). The
// browser bar keeps the accent's color, as applyAppearance leaves it; only
// before an accent is set does it take the theme's own.
function followSystemTheme(e) {
  if (DB.getSetting('appearance', 'system') !== 'system') return;
  document.documentElement.setAttribute('data-theme', e.matches ? 'dark' : 'light');
  const meta = document.getElementById('theme-color-meta');
  if (meta && ['#0A0B0F', '#F5F7FA'].includes(meta.content)) meta.content = e.matches ? '#0A0B0F' : '#F5F7FA';
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', followSystemTheme);

// Boot
DB.init()
  .then(async () => {
    // Load cached image map before app renders — ensures resolveAssetUrl() has the map
    // ready on first paint (local SQLite read, no server dependency, ~5ms)
    const { isNative } = await import('./lib/platform.js');
    if (isNative) {
      const { loadImageMap } = await import('./lib/platform.js');
      await loadImageMap();
    }
    // The locale file loads asynchronously. Mounting before it resolves
    // makes the first $_() throw and the boot catch reports a fake
    // database error.
    // A language file that can't load (an old cached copy after an update,
    // say) falls back to English rather than stopping the app from opening.
    try {
      await waitLocale();
    } catch (err) {
      console.warn('Language file failed to load, using English:', err);
      try { locale.set('en'); await waitLocale('en'); } catch { /* mount anyway */ }
    }
    new App({ target: document.getElementById('app') });
  })
  .catch(err => {
    console.error('DB init failed:', err);
    document.getElementById('app').innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;
                  height:100dvh;padding:32px;text-align:center;gap:16px;font-family:sans-serif;">
        <span style="font-size:48px">⚠️</span>
        <h2 style="color:#F0F2F8">Database Error</h2>
        <p style="color:rgba(240,242,248,0.6);max-width:300px">
          Could not open the local database. Try closing other tabs or clearing site data.
        </p>
        <button onclick="location.reload()"
          style="padding:12px 24px;border-radius:12px;background:#4FFFB0;
                 color:#0A0B0F;font-weight:600;border:none;cursor:pointer;font-size:15px;">
          Retry
        </button>
      </div>`;
  });
