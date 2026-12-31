/**
 * server/lib/api-tokens.js
 *
 * Personal access token management for the federation API (/api/v1/*).
 * Tokens are SHA-256 hashed at rest. Raw values are returned to the
 * caller exactly once at creation; lookup is hash-based.
 *
 * Token format: `nt_pat_<43 base64url chars>`. The `nt_pat_` prefix
 * makes leaked tokens recognizable in logs and credential scanners.
 *
 * See docs/federation.md for the wire contract.
 */
import { randomBytes, createHash } from 'crypto';
import db from '../db.js';

const TOKEN_PREFIX = 'nt_pat_';
const TOKEN_BYTES = 32;  // 256-bit secret

/** Known scopes. Reject token creation requests with anything not on this list.
 *  Phase 1 is read-only and ships only `read:foods`. Additional read scopes
 *  (`read:meals`, `read:diary`) and any write scopes will be added back
 *  alongside the endpoints they unlock — gating tokens on scopes the server
 *  can't actually serve is just confusing UI. */
/**
 * One-line human descriptions per scope, surfaced to the Settings UI so
 * admins picking scopes at token-creation time don't have to guess what
 * each grants. Kept next to KNOWN_SCOPES so the two stay in sync — a
 * scope registered here but missing from KNOWN_SCOPES (or vice versa)
 * is a bug the wiring test catches on load.
 */
export const SCOPE_DESCRIPTIONS = {
  'read:foods':      "Read the token owner's foods library. Used by CookTrace federation.",
  'read:body-measurements': "Read the token owner's persisted weight and body-composition measurements. Used by LiftTrace federation.",
  'write:workouts':  "Post workouts into the token owner's wellness history. Used by LiftTrace federation.",
  'write:activity':  "Log manual activity entries into the diary Activity section. Used by external trackers and headless integrations (issue #154).",
  'mcp:read':        'MCP: read the diary, goals, daily totals, daily steps, body composition, weight and measurements saved in the diary (MCP only), profile (gender, date of birth), and the foods and meals catalog, and search Open Food Facts and USDA (USDA with a USDA API key saved in Settings). Also unlocks the equivalent /api/v1 read routes when PUBLIC_API_ENABLED=1.',
  'mcp:write':       'MCP: log food / water / meals / body stats, many entries at once, and log an Open Food Facts or USDA product, saving it to the catalog once (6 additive tools). Requires MCP_WRITE_ENABLED=1 on the server. Also unlocks the equivalent /api/v1 write routes when PUBLIC_API_WRITE_ENABLED=1.',
  'mcp:destroy':     'MCP: delete or edit diary entries, create catalog foods (3 tools). Requires MCP_DESTROY_ENABLED=1 AND every call to include confirm=true.',
};

export const KNOWN_SCOPES = new Set([
  'read:foods',
  // read:body-measurements unlocks GET /api/v1/body-measurements, which is
  // used by LiftTrace to read persisted weight and body-composition
  // observations without depending on the optional Public API.
  'read:body-measurements',
  // write:workouts unlocks POST /api/v1/workouts — used by LiftTrace to
  // log completed-workout calorie burns into the user's wellness data so
  // the dynamic-TDEE calc has the additional energy expenditure.
  'write:workouts',
  // write:activity unlocks POST /api/v1/activity — for external
  // trackers pushing manual activity entries (cardio from a map app,
  // TCX pipelines from Dropbox, headless Node-RED / HA rules, etc.)
  // straight into the diary's Activity section. Writes to activity_log
  // the same way the in-app "Add Activity" sheet does. Distinct from
  // write:workouts, which targets the workouts table + wellness_data
  // rollup for the dynamic-TDEE calorie-goal path. See issue #154.
  'write:activity',
  // write:body-measurements unlocks POST /api/v1/body-measurements —
  // for Home Assistant / Node-RED / Gadgetbridge and other headless
  // integrations pushing smart-scale readings straight to the server
  // (BLE → HA → NT), skipping the phone/Health-Connect roundtrip.
  'write:body-measurements',
  // mcp:read unlocks the Model Context Protocol read tools (issue #103)
  // exposed under /api/mcp when MCP_ENABLED=1. Read-only in Phase 1;
  // future mcp:write scope will be added alongside the write tools.
  // Tokens created with this scope let a user's own agent (Claude
  // Desktop / Cursor / Codex / etc.) inspect their diary, goals, and
  // food catalog through the MCP standard interface.
  'mcp:read',
  // mcp:write unlocks Model Context Protocol WRITE tools (Phase 2:
  // log_food, log_water, log_meal, log_body_stat, log_diary_batch). Independent of
  // mcp:read but tokens typically hold both. The write tools rely on
  // read primitives (food lookup, meal lookup) at execution time.
  // Requires MCP_WRITE_ENABLED=1 on the server for any effect.
  'mcp:write',
  // mcp:destroy unlocks Model Context Protocol DESTRUCTIVE tools
  // (Phase 3: edit_diary_entry, delete_diary_entry, create_food,
  // create_meal, update_meal, delete_meal, update_food, delete_food).
  // Requires MCP_DESTROY_ENABLED=1 on the server AND each destructive
  // tool call to include an explicit `confirm: true` argument. Kept
  // separate from mcp:write so an admin can grant "log stuff" without
  // granting "delete stuff that's already there".
  'mcp:destroy',
]);

function _hash(raw) {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function _generateRaw() {
  // base64url is URL-safe and slightly shorter than hex
  const bytes = randomBytes(TOKEN_BYTES);
  const b64 = bytes.toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return TOKEN_PREFIX + b64;
}

/**
 * Create a new token for a user.
 *
 * Returns { row, raw } where `raw` is the only place the plaintext
 * token ever exists. The caller is responsible for displaying it to
 * the user once and never logging it.
 */
export function createToken({ userId, name, scopes, expiresAt = null }) {
  if (!userId) throw new Error('userId required');
  const trimmedName = String(name || '').trim().slice(0, 80);
  if (!trimmedName) throw new Error('name required');

  // Validate scopes against known list. Drop unknowns silently rather
  // than throwing — forward-compatibility for clients that try to
  // request scopes from a future version.
  const requested = Array.isArray(scopes) ? scopes : [];
  const validScopes = requested.filter(s => KNOWN_SCOPES.has(String(s)));
  if (validScopes.length === 0) throw new Error('At least one valid scope required');

  const raw = _generateRaw();
  const hash = _hash(raw);
  const r = db.prepare(
    `INSERT INTO api_tokens (user_id, name, token_hash, scopes, expires_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(userId, trimmedName, hash, JSON.stringify(validScopes), expiresAt);

  const row = db.prepare(
    `SELECT id, user_id, name, scopes, expires_at, last_used_at, created_at
       FROM api_tokens WHERE id = ?`
  ).get(r.lastInsertRowid);
  return { row: _parseRow(row), raw };
}

/** List tokens for a user. Never returns the hash or raw value. */
export function listTokens(userId) {
  return db.prepare(
    `SELECT id, user_id, name, scopes, expires_at, last_used_at, created_at
       FROM api_tokens
      WHERE user_id = ?
      ORDER BY created_at DESC`
  ).all(userId).map(_parseRow);
}

/** Revoke a token. Returns true if a row was removed. */
export function revokeToken({ userId, id }) {
  const r = db.prepare(
    `DELETE FROM api_tokens WHERE id = ? AND user_id = ?`
  ).run(id, userId);
  return r.changes > 0;
}

/**
 * Look up a token by its raw value. Returns the joined { token, user }
 * row or null. Updates last_used_at on a successful match.
 */
export function lookupRawToken(raw) {
  if (!raw || typeof raw !== 'string' || !raw.startsWith(TOKEN_PREFIX)) return null;
  const hash = _hash(raw);
  const row = db.prepare(
    `SELECT t.id, t.user_id, t.name, t.scopes, t.expires_at, t.last_used_at, t.created_at,
            u.username, u.full_name, u.role
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ?`
  ).get(hash);
  if (!row) return null;

  // Expiry check
  if (row.expires_at) {
    const expiresMs = new Date(row.expires_at + 'Z').getTime();
    if (Number.isFinite(expiresMs) && expiresMs < Date.now()) return null;
  }

  // Touch last_used_at (best-effort; not in a transaction with the read)
  try {
    db.prepare(`UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?`).run(row.id);
  } catch {}

  return {
    token: {
      id: row.id,
      user_id: row.user_id,
      name: row.name,
      scopes: _parseScopes(row.scopes),
      expires_at: row.expires_at,
      last_used_at: row.last_used_at,
      created_at: row.created_at,
    },
    user: {
      id: row.user_id,
      username: row.username,
      full_name: row.full_name,
      role: row.role,
    },
  };
}

function _parseRow(row) {
  if (!row) return null;
  return { ...row, scopes: _parseScopes(row.scopes) };
}

function _parseScopes(s) {
  try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
