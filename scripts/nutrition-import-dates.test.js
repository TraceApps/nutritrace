/**
 * A D/M diary with several foods a day first passes day 12 after many rows.
 * The whole file decides the date order, not only its first rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpreadsheet } from '../server/lib/nutrition-import/spreadsheet.js';

test('a D/M date late in the file sets the order for every row', () => {
  const lines = ['Date,Meal,Name,Calories'];
  for (let day = 1; day <= 14; day++) {
    for (let i = 0; i < 6; i++) lines.push(`${String(day).padStart(2, '0')}/03/2026,Lunch,Food ${i},100`);
  }
  const dates = new Set(parseSpreadsheet(lines.join('\n')).map(e => e.date));
  assert.ok([...dates].every(d => d.startsWith('2026-03-')), [...dates].join(' '));
  assert.equal(dates.size, 14);
});
