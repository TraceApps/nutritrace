// The Android Gradle plugin 9 has Kotlin built in and stops the build when a
// module still applies the separate Kotlin plugin. Nothing on GitHub builds
// the Android app, so these checks are what catches a slip before a release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the app module leaves Kotlin to the Android Gradle plugin', () => {
  const gradle = read('android/app/build.gradle');
  assert.doesNotMatch(gradle, /apply plugin:\s*'(org\.jetbrains\.kotlin\.android|kotlin-android)'/);
  assert.doesNotMatch(gradle, /kotlinOptions/);
});

test('the Cordova module is gone from every build file', () => {
  for (const f of ['android/settings.gradle', 'android/app/build.gradle', 'android/app/capacitor.build.gradle', 'android/variables.gradle']) {
    assert.doesNotMatch(read(f), /cordova/i, f);
  }
});

test('the install script takes the Kotlin plugin lines out of the Health Connect plugin', () => {
  const script = read('scripts/postinstall.cjs');
  assert.match(script, /\[`apply plugin: 'kotlin-android'`, ''\]/);
  assert.match(script, /\[`apply plugin: 'kotlin-kapt'`, ''\]/);
});

test('built against Android 17 while still targeting 16', () => {
  const vars = read('android/variables.gradle');
  assert.match(vars, /compileSdkVersion = 37\b/);
  // 37 needs ACCESS_LOCAL_NETWORK before the app can reach a server at home.
  assert.match(vars, /targetSdkVersion = 36\b/);
});
