/**
 * MCP tool: get_body_stats
 *
 * Return the weight, body fat and measurements kept on diary days
 * (`diary.body_stats`): the values typed on the Diary page or written with
 * log_body_stat. Scale and wearable readings live in wellness_data and are
 * returned by get_body_composition instead.
 */
import { z } from 'zod';
import db from '../../../db.js';
import { LENGTH_KEYS, missingTags, readBodyStat } from '../../../../src/lib/body-stats-unit.js';
import {
  DATE_RE,
  resolveDateRange,
  safeJson,
  toolResult,
  toolError,
  validateDateRange,
} from '../_util.js';
import { BODY_STAT_KEYS } from './log-body-stat.js';

export function getBodyStatsCore(userId, { start, end } = {}) {
  const rangeError = validateDateRange(start, end);
  if (rangeError) return { error: rangeError };
  const { start: rangeStart, end: rangeEnd } = resolveDateRange(start, end);

  const conditions = ['deleted_at IS NULL'];
  const params = [userId];
  if (rangeStart != null) {
    conditions.push('date >= ?');
    params.push(rangeStart);
  }
  if (rangeEnd != null) {
    conditions.push('date <= ?');
    params.push(rangeEnd);
  }

  const rows = db.prepare(
    `SELECT date, body_stats FROM diary
      WHERE user_id = ? AND ${conditions.join(' AND ')}
      ORDER BY date ASC`
  ).all(...params);

  const entries = [];
  for (const row of rows) {
    const saved = safeJson(row.body_stats, {});
    const missing = missingTags(saved);
    const stats = {};
    const unitUnknown = {};
    for (const key of BODY_STAT_KEYS) {
      const value = readBodyStat(saved, key, 'kg', 'cm');
      if (value == null) continue;
      // A day saved before units were kept could be kg or lb (cm or in), so
      // its number stays out of `stats` rather than being passed off as kg.
      const untagged = key === 'weight' ? missing.weight : LENGTH_KEYS.includes(key) && missing.lengths;
      (untagged ? unitUnknown : stats)[key] = value;
    }
    const hasUnknown = Object.keys(unitUnknown).length > 0;
    if (!hasUnknown && Object.keys(stats).length === 0) continue;
    entries.push({ date: row.date, stats, ...(hasUnknown ? { unit_unknown: unitUnknown } : {}) });
  }
  return { start: rangeStart, end: rangeEnd, entries, count: entries.length };
}

export function registerGetBodyStats(server, { userId }) {
  server.registerTool(
    'get_body_stats',
    {
      title: 'Get Body Stats',
      description:
        'Return the weight, body fat and measurements saved on diary days (typed on the Diary page ' +
        'or written with log_body_stat) in an inclusive YYYY-MM-DD range. When both bounds are ' +
        "omitted, the range defaults to the last 90 days ending today in the server's timezone; a " +
        'supplied bound leaves the other side open. Weight is in kg, waist / hips / neck / chest / ' +
        'biceps / thighs / calves in cm, body_fat as percent (0-100), converted from the unit they ' +
        'were entered in. Values saved without a unit are returned as stored under unit_unknown: ' +
        'ask the user which unit they are in. Days without any value are left out. A weight can ' +
        'also be a copy of a scale reading when the user mirrors wellness weight to Body Stats. ' +
        'For scale and wearable readings, use get_body_composition.',
      inputSchema: {
        start: z.string().regex(DATE_RE, 'YYYY-MM-DD').optional(),
        end: z.string().regex(DATE_RE, 'YYYY-MM-DD').optional(),
      },
    },
    async ({ start, end }) => {
      const result = getBodyStatsCore(userId, { start, end });
      if (result.error) return toolError(result.error);
      return toolResult(result);
    }
  );
}
