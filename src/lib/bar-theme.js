/**
 * bar-theme.js: the Android status and navigation bar icons follow the theme
 * the app is showing.
 *
 * Capacitor's SystemBars picks dark or light icons from the phone's theme once,
 * at startup, so they vanished when the phone changed theme with the app open,
 * or when the app's own theme was the other one. Every place that sets the
 * theme sets data-theme on <html>, so that's what this watches. A full-screen
 * view that's dark in both themes (a photo, the camera) has use:darkBars.
 */
import { registerPlugin } from '@capacitor/core';
import { isNative } from './platform.js';

let darkViews = 0;
let refresh = () => {};

/** Svelte action: light icons for as long as this view is open. */
export function darkBars() {
  darkViews += 1;
  refresh();
  return { destroy() { darkViews -= 1; refresh(); } };
}

export function followTheme(root, setDark) {
  let last;
  const apply = () => {
    const dark = darkViews > 0 || root.getAttribute('data-theme') !== 'light';
    if (dark === last) return;
    last = dark;
    setDark(dark);
  };
  new MutationObserver(apply).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  refresh = apply;
  apply();
}

if (isNative) {
  const BarTheme = registerPlugin('BarTheme');
  followTheme(document.documentElement, (dark) => {
    BarTheme.set({ dark }).catch(() => { /* an older app build without the plugin */ });
  });
}
