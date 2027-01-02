import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const diarySrc = readFileSync(new URL('../src/routes/Diary.svelte', import.meta.url), 'utf8');
const weekStripSrc = readFileSync(new URL('../src/components/diary/WeekStrip.svelte', import.meta.url), 'utf8');

test('week strip refresh signature ignores navigation placeholders and date changes', () => {
  assert.match(diarySrc, /_weekStripEntryReady\s*=\s*Boolean\(\$currentEntry\s*&&\s*\$currentEntry\.date\s*===\s*\$currentDate\)/);
  const sigBlock = diarySrc.match(/\$: _weekStripSig = \(\(\) => \{[\s\S]*?\}\)\(\);/)?.[0] || '';
  assert.ok(sigBlock, 'week strip signature block not found');
  assert.match(sigBlock, /if \(!_weekStripEntryReady\) return '';/,
    'placeholder entries must not bump the refresh key');
  assert.doesNotMatch(sigBlock, /\$currentDate/,
    'signature must describe day data, not the selected date');
});

test('week strip waits for the first real entry and loads only once', () => {
  assert.match(diarySrc, /let _weekStripRefreshKey = -1;/);
  assert.doesNotMatch(weekStripSrc, /\n\s*onMount\(loadWeek\);/,
    'reactive refreshKey trigger already covers initial load');
  assert.match(weekStripSrc, /\$: if \(refreshKey >= 0\)/);
});

test('activity refreshes the week goals without loading the diary again', () => {
  const sigBlock = diarySrc.match(/\$: _weekStripSig = \(\(\) => \{[\s\S]*?\}\)\(\);/)?.[0] || '';
  assert.doesNotMatch(sigBlock, /activitySummary/, 'activity arrives later and would fetch the diary twice');
  assert.match(diarySrc, /activityKey=\{_weekStripActivityKey\}/);
  assert.match(weekStripSrc, /\$: currentDate,[^\n]*\bactivityKey\b[^\n]*_loadWeekAdjustments\(\)/, '#180: the goals follow activity');
});
