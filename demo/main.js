/**
 * Entry point of the browser demo (vite.demo.config.js): the app with no
 * server, on sample data. Sets that up, then starts the app as usual.
 * The same file in every Trace app.
 */
import { APP } from './app.js';
import { installDemoServer } from './server.js';
import { showDemoBar } from './bar.js';
import { forgetDatabase } from './sqlite.js';
import { APP_VERSION } from '../src/lib/version.js';

const SEEDED = 'demo:seeded';

// Not top-level await: the app's own files import from this one, and would
// wait for it while it waits for them.
async function start() {
  installDemoServer(window[APP.config]?.basePath || '');
  showDemoBar();
  // A newer demo starts over, so its samples and its database match it.
  if (localStorage.getItem(SEEDED) !== APP_VERSION) {
    await forgetDatabase(APP.database);
    localStorage.clear();
    const { seed } = await import('./seed.js');
    await seed();
    localStorage.setItem(SEEDED, APP_VERSION);
  }
  await import('../src/main.js');
}
start();
