// What the notes API and its database see in the demo: the on-device mode of
// the Android app. Everything else keeps the web app's own platform.js.
export * from '../src/lib/platform.js';
export const isNative = true;
export const getServerUrl = () => null;
