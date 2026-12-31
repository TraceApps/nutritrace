import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { VitePWA } from 'vite-plugin-pwa';
import { isAppPageLoad, treatServerErrorAsOffline, keepNoPageCopy, useCachedAppOnTimeout } from './src/lib/pwa-navigation.js';

export default defineConfig({
  // Use relative asset URLs so the bundle works regardless of the path the
  // server is mounted at. Combined with server-side BASE_URL support, this
  // lets the same image run at `/`, `/nutritrace/`, or any other prefix
  // without a rebuild.
  base: './',
  server: {
    proxy: {
      '/api':     'http://localhost:3001',
      '/uploads': 'http://localhost:3001',
    }
  },
  build: {
    // The oldest browsers and Android WebViews NutriTrace opens in. Set here so
    // a Vite update can't raise it on its own (Vite 7 and 8 both did).
    target: ['es2020', 'chrome87', 'edge88', 'firefox78', 'safari14'],
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (/node_modules\/(chart\.js|@kurkle)\//.test(id)) return 'charts';
          if (id.includes('node_modules/jszip/')) return 'jszip';
          if (id.includes('node_modules/emoji-picker-element/')) return 'emoji';
        }
      }
    }
  },
  // Capacitor native build: output to dist/ (default) — capacitor.config.ts points webDir here
  // The build is identical for web and native; platform branching happens at runtime via platform.js
  plugins: [
    svelte(),
    VitePWA({
      // 'prompt' downloads new bundles but WAITS for the app to
      // call updateSW(true) before activating. That's what lets us
      // show a "Reload" banner instead of swapping the page out from
      // under the user with no warning. See src/lib/pwa-update.js
      // for the Svelte-side bridge.
      registerType: 'prompt',
      // Browsers fetch the manifest without the sign-in proxy's cookie unless
      // told otherwise, and the proxy answers with its sign-in page
      // (TraceApps/notetrace#37).
      useCredentials: true,
      workbox: {
        // Precache the whole app shell, not just the fallback page. Without
        // this a reload with no connection loaded index.html and then failed
        // to fetch its own JavaScript, so the installed app looked broken
        // exactly when offline mode was supposed to carry it (#211).
        globPatterns: ['**/*.{js,mjs,css,html,woff2,woff,ttf,png,svg,ico,webmanifest}'],
        // The barcode scanner libraries are left out: scanning is only useful
        // with a connection anyway. So are the install icons, which the browser
        // fetches from the manifest. The icon font stays, or every button in the
        // app would read as a word offline.
        globIgnores: ['vendor/**', 'icons/**', '**/*.map'],
        // Chart, zip and emoji chunks are over the 2 MiB default.
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        // Deletes caches an older service worker kept (public/sw-retired-caches.js).
        importScripts: ['sw-retired-caches.js'],
        // Page loads go to the server first (the first route below), so no
        // navigateFallback (null, or Vite PWA puts its own back), and '/' isn't
        // answered from the cache as index.html. The precached index.html is
        // what answers when the server can't be reached.
        navigateFallback: null,
        directoryIndex: null,
        cleanupOutdatedCaches: true,
        // Keep skipWaiting + clientsClaim: once WE call updateSW(true)
        // from the banner's Reload button, workbox activates immediately
        // and takes control of open tabs on next navigation.
        skipWaiting: true,
        clientsClaim: true,
        runtimeCaching: [
          {
            // The app page: from the server, the cached copy only offline
            // (src/lib/pwa-navigation.js).
            urlPattern: isAppPageLoad,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'app-page',
              networkTimeoutSeconds: 3,
              precacheFallback: { fallbackURL: 'index.html' },
              plugins: [{ fetchDidSucceed: treatServerErrorAsOffline, cacheWillUpdate: keepNoPageCopy, cachedResponseWillBeUsed: useCachedAppOnTimeout }],
            }
          },
          {
            // The API and uploads opened as a page:
            // never kept, so an export or a backup can't outlive the session.
            urlPattern: ({ request }) => request.mode === 'navigate',
            handler: 'NetworkOnly',
          },
          {
            // Food photos served by your own instance. Cache first: an image
            // never changes under its filename, so this is what makes the
            // diary and the food list look right offline instead of showing
            // broken thumbnails (#211).
            urlPattern: ({ url }) => url.pathname.includes('/uploads/'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'uploads-cache',
              expiration: { maxEntries: 400, maxAgeSeconds: 60 * 60 * 24 * 60 },
              cacheableResponse: { statuses: [0, 200] },
            }
          },
          {
            // Product photos for foods taken from Open Food Facts.
            urlPattern: /^https:\/\/images\.openfoodfacts\.org\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'off-images-cache',
              expiration: { maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 * 30 },
              cacheableResponse: { statuses: [0, 200] },
            }
          },
          {
            urlPattern: /^https:\/\/world\.openfoodfacts\.org\/.*/i,
            handler: 'NetworkFirst',
            options: { cacheName: 'off-api-cache', expiration: { maxEntries: 50, maxAgeSeconds: 86400 } }
          }
        ]
      },
      manifest: {
        name: 'NutriTrace',
        short_name: 'NutriTrace',
        description: 'Trace Every Bite — Personal Nutrition Tracker',
        theme_color: '#0A0B0F',
        background_color: '#0A0B0F',
        display: 'standalone',
        orientation: 'portrait-primary',
        // Relative URLs — browsers resolve them against the manifest's own
        // location. This makes PWA install work whether the app is mounted
        // at root (`/`) or at a subpath (`/nutritrace/`) without rebuilding.
        start_url: './',
        scope: './',
        // Long-press the installed app's icon (#278): scan a barcode or log a
        // food for the meal of this time of day, or log water or weight
        // (src/lib/app-shortcut.js).
        shortcuts: [
          { name: 'Scan Barcode', short_name: 'Scan Barcode', url: './#/?new=barcode', icons: [{ src: 'icons/icon-192.png', sizes: '192x192' }] },
          { name: 'Log Food', short_name: 'Log Food', url: './#/?new=food', icons: [{ src: 'icons/icon-192.png', sizes: '192x192' }] },
          { name: 'Log Water', short_name: 'Log Water', url: './#/?new=water', icons: [{ src: 'icons/icon-192.png', sizes: '192x192' }] },
          { name: 'Log Weight', short_name: 'Log Weight', url: './#/?new=weight', icons: [{ src: 'icons/icon-192.png', sizes: '192x192' }] },
        ],
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      }
    })
  ]
});
