/**
 * Scan Label reads a photo from the camera or one already on the device
 * (nutritrace#354). label-photo.js is the same file in NutriTrace and CookTrace.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/lib/label-photo.js', import.meta.url), 'utf8');
const editor = readFileSync(new URL('../src/routes/FoodEditor.svelte', import.meta.url), 'utf8');

// The browser side, with a stand-in for the page and the file reader.
let inputs;
globalThis.window = { matchMedia: () => ({ matches: false }) };
globalThis.document = {
  body: { appendChild: (el) => { el.attached = true; } },
  createElement: () => {
    const el = {
      style: {}, on: {}, attrs: {}, files: [], attached: false,
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(k, fn) { this.on[k] = fn; },
      remove() { this.attached = false; },
      click() { this.clicked = true; },
    };
    inputs.push(el);
    return el;
  },
};
globalThis.FileReader = class {
  readAsDataURL(file) { this.result = file.dataUrl; queueMicrotask(() => this.onload()); }
};
const code = src.replace(/import \{ isNative \} from '\.\/platform\.js';/, 'const isNative = false;');
const { pickLabelPhoto, splitDataUrl, asksForSource } = await import(`data:text/javascript,${encodeURIComponent(code)}`);

beforeEach(() => { inputs = []; });

test('only Camera asks the browser for the camera', async () => {
  const cam = pickLabelPhoto(true);
  const gallery = pickLabelPhoto(false);
  assert.equal(inputs[0].attrs.capture, 'environment');
  assert.ok(!('capture' in inputs[1].attrs));
  assert.equal(inputs[1].accept, 'image/*');
  inputs.forEach(i => i.on.cancel());
  assert.deepEqual(await Promise.all([cam, gallery]), [null, null]);
});

test('closing the picker leaves nothing behind for the next one', async () => {
  const first = pickLabelPhoto(false);
  inputs[0].on.cancel();
  assert.equal(await first, null);
  assert.equal(inputs[0].attached, false);

  const second = pickLabelPhoto(false);
  inputs[1].files = [{ dataUrl: 'data:image/png;base64,QUJD' }];
  inputs[1].on.change();
  assert.deepEqual(await second, { mimeType: 'image/png', base64: 'QUJD' });
  assert.equal(inputs[1].attached, false);
});

test('a data URL splits into its type and its picture', () => {
  assert.deepEqual(splitDataUrl('data:image/jpeg;base64,QUJD'), { mimeType: 'image/jpeg', base64: 'QUJD' });
  assert.equal(splitDataUrl(''), null);
  assert.equal(splitDataUrl('data:text/plain,hi'), null);
});

test('a computer goes straight to the picker, a touch screen is asked', () => {
  assert.equal(asksForSource(), false);
  globalThis.window.matchMedia = () => ({ matches: true });
  assert.equal(asksForSource(), true);
});

test('the Android app opens the camera or the photo picker', () => {
  assert.match(src, /source: fromCamera \? CameraSource\.Camera : CameraSource\.Photos,/);
});

test('the editor asks through the shared file, and keeps no input of its own', () => {
  assert.match(editor, /if \(asksForSource\(\)\) labelSourceOpen = true;\s+else scanLabel\(false\);/);
  assert.match(editor, /<ActionSheet bind:open=\{labelSourceOpen\}/);
  assert.doesNotMatch(editor, /scanLabelFileInput/);
});
