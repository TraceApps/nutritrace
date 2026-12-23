// The status bar icons follow the theme on screen (src/lib/bar-theme.js). They
// used to vanish: white on light, or black on dark, after a theme change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the bars are told the theme at the start and at each change', async () => {
  let changed;
  const saved = globalThis.MutationObserver;
  globalThis.MutationObserver = class {
    constructor(fn) { changed = fn; }
    observe(_, opts) { assert.deepEqual(opts.attributeFilter, ['data-theme']); }
  };
  try {
    const { followTheme, darkBars } = await import('../src/lib/bar-theme.js');
    let theme = 'light';
    const seen = [];
    followTheme({ getAttribute: () => theme }, (dark) => seen.push(dark));
    theme = 'dark'; changed();
    changed();
    theme = 'light'; changed();
    const photo = darkBars();
    const camera = darkBars();
    photo.destroy();
    camera.destroy();
    assert.deepEqual(seen, [false, true, false, true, false]);
  } finally {
    globalThis.MutationObserver = saved;
  }
});

test('the plugin is registered, and nothing else sets the icons', () => {
  assert.match(read('src/main.js'), /import '\.\/lib\/bar-theme\.js';/);
  assert.match(read('android/app/src/main/java/com/nutritrace/app/MainActivity.java'), /registerPlugin\(BarThemePlugin\.class\)/);
  assert.equal(JSON.parse(read('package.json')).dependencies['@capacitor/status-bar'], undefined);
  assert.doesNotMatch(read('capacitor.config.ts'), /StatusBar:/);
});

test('the page still draws behind the status bar on Android 14 and older', () => {
  assert.match(read('android/app/src/main/java/com/nutritrace/app/BarThemePlugin.java'), /SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN/);
});

test('every full-screen view that is dark in both themes asks for light icons', () => {
  const files = readdirSync(new URL('../src', import.meta.url), { recursive: true }).filter((f) => f.endsWith('.svelte'));
  for (const f of files) {
    const code = read(`src/${f}`);
    for (const [, sel, rules] of code.slice(code.lastIndexOf('<style')).matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      if (!/position:\s*fixed/.test(rules) || !/inset:\s*0/.test(rules)) continue;
      if (!/background:\s*(rgba\(0, ?0, ?0, ?0?\.[89]|#0|rgb\(1\d,)/.test(rules)) continue;
      const cls = sel.trim().match(/([\w-]+)\)?$/)[1];
      const tag = [...code.matchAll(/<div[^>]*?class="([^"]*)"[^]*?>/g)].find((m) => m[1].split(' ').includes(cls));
      assert.ok(tag && tag[0].includes('use:darkBars'), `${f} .${cls}`);
    }
  }
});

test('the strip behind the bars has the page background', () => {
  const java = read('android/app/src/main/java/com/nutritrace/app/BarThemePlugin.java');
  const css = [...read('src/styles/tokens.css').matchAll(/--bg:\s*(#[0-9A-Fa-f]{6})/g)].map((m) => m[1].toUpperCase());
  const native = [...java.matchAll(/parseColor\("(#[0-9A-F]{6})"\)/g)].map((m) => m[1]);
  assert.deepEqual(native, css.slice(0, 2));
});
