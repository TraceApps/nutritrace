import { Router } from 'express';
import { requireAuth, userMgmtActive } from '../middleware/auth.js';
import { wrap } from '../logger.js';
import { AI_DEFAULT_MODELS, getAiConfig } from '../ai.js';
import { makeRateLimiter } from '../middleware/rate-limit.js';
import { getOpenAIChatParams, openAIBase } from '../lib/openai-chat-params.js';
import { REPLY_MAX_TOKENS, sendForReply, stoppedShort, stoppedShortError, contentText } from '../lib/trace-reply.js';
import { toolMessagesForOpenAI, toolNameFor, rememberToolCalls } from '../lib/tool-messages.js';
import { geminiToolResponse } from '../lib/gemini-tool-response.js';
import { createToolSupportMemory, sendWithToolFallback } from '../lib/tool-support.js';
import db from '../db.js';

const router = Router();
// One Trace answer can take 13 requests (TraceApps/notetrace#34): room for a few a minute.
const aiChatLimit = makeRateLimiter({ max: 60, windowMs: 60_000, label: 'ai' });

const uid = req => userMgmtActive() ? req.user.id : null;
const MAX_HISTORY = 200; // rows kept per user

// ── GET /api/ai/history ───────────────────────────────────────────────────────
router.get('/history', requireAuth, wrap((req, res) => {
  const u = uid(req);
  // The newest 100, oldest first. id breaks ties: a question and its
  // answer are often saved in the same second.
  const rows = u == null
    ? db.prepare(`SELECT role, content, created_at FROM (SELECT id, role, content, created_at FROM ai_chat_history WHERE user_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 100) ORDER BY created_at ASC, id ASC`).all()
    : db.prepare(`SELECT role, content, created_at FROM (SELECT id, role, content, created_at FROM ai_chat_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100) ORDER BY created_at ASC, id ASC`).all(u);
  res.json(rows);
}));

// ── POST /api/ai/history ──────────────────────────────────────────────────────
// Dedup guard: if the most recent row for this user is identical (same role
// and content) and was written within the last 3s, skip the insert. Prevents
// duplicate rows from network retries, the tool-use loop emitting twice, or
// two devices racing to record the same message — which previously poisoned
// the chat list with rows the Svelte 5 each-key collision check would throw
// on (#40). 3s is loose enough to absorb client retries; tighter than the
// human typing cadence so two genuine consecutive messages still go through.
router.post('/history', requireAuth, wrap((req, res) => {
  const { role, content } = req.body;
  if (!role || !content) return res.status(400).json({ error: 'role and content required' });
  const u = uid(req);

  const recentSql = u == null
    ? `SELECT role, content FROM ai_chat_history WHERE user_id IS NULL AND created_at >= datetime('now', '-3 seconds') ORDER BY created_at DESC LIMIT 1`
    : `SELECT role, content FROM ai_chat_history WHERE user_id = ? AND created_at >= datetime('now', '-3 seconds') ORDER BY created_at DESC LIMIT 1`;
  const recent = u == null ? db.prepare(recentSql).get() : db.prepare(recentSql).get(u);
  if (recent && recent.role === role && recent.content === content) {
    return res.json({ ok: true, deduped: true });
  }

  if (u == null) {
    db.prepare(`INSERT INTO ai_chat_history (user_id, role, content) VALUES (NULL, ?, ?)`).run(role, content);
    // Trim oldest beyond MAX_HISTORY
    db.prepare(`DELETE FROM ai_chat_history WHERE user_id IS NULL AND id NOT IN (SELECT id FROM ai_chat_history WHERE user_id IS NULL ORDER BY created_at DESC LIMIT ?)`).run(MAX_HISTORY);
  } else {
    db.prepare(`INSERT INTO ai_chat_history (user_id, role, content) VALUES (?, ?, ?)`).run(u, role, content);
    db.prepare(`DELETE FROM ai_chat_history WHERE user_id = ? AND id NOT IN (SELECT id FROM ai_chat_history WHERE user_id = ? ORDER BY created_at DESC LIMIT ?)`).run(u, u, MAX_HISTORY);
  }
  res.json({ ok: true });
}));

// ── DELETE /api/ai/history ────────────────────────────────────────────────────
router.delete('/history', requireAuth, wrap((req, res) => {
  const u = uid(req);
  if (u == null) {
    db.prepare(`DELETE FROM ai_chat_history WHERE user_id IS NULL`).run();
  } else {
    db.prepare(`DELETE FROM ai_chat_history WHERE user_id = ?`).run(u);
  }
  res.json({ ok: true });
}));

// Model IDs that changed name: a saved old name is sent as the new one.
const AI_MODEL_RENAMES = {
  'gemini-3.1-pro': 'gemini-3.1-pro-preview',
  'gemini-3-pro-preview': 'gemini-3.1-pro-preview',
  'gpt-5.6': 'gpt-5.6-sol',
  'gpt-4o': 'gpt-6-luna',
  'gpt-4o-mini': 'gpt-6-luna',
};
const renamedModel = (model) => AI_MODEL_RENAMES[model] || model;

// Models Google has shut down (404). Saved env-locked configs pointing at any
// of these are remapped to the current default so the proxy doesn't 404
// against a dead endpoint. Shut down per aistudio.google.com/docs/deprecations (2026-12-27).
const GEMINI_RETIRED = new Set([
  'gemini-1.5-flash', 'gemini-1.5-pro',
  'gemini-2.0-flash', 'gemini-2.0-flash-001', 'gemini-2.0-flash-lite', 'gemini-2.0-flash-lite-001',
  'gemini-2.0-flash-lite-preview', 'gemini-2.0-flash-lite-preview-02-05',
  'gemini-2.5-pro-preview-03-25', 'gemini-2.5-pro-preview-05-06', 'gemini-2.5-pro-preview-06-05',
  'gemini-2.5-flash-preview-05-20', 'gemini-2.5-flash-preview-09-25', 'gemini-2.5-flash-lite-preview-09-2025',
  'gemini-3.1-flash-lite-preview',
]);
function geminiModelFor(model) {
  const m = renamedModel(model || AI_DEFAULT_MODELS.gemini);
  return GEMINI_RETIRED.has(m) ? AI_DEFAULT_MODELS.gemini : m;
}

// The model the proxy sends for a saved config, renames and shut-down
// Gemini models applied. Settings shows this when AI is env-locked (#308).
export function sentModel(cfg) {
  const provider = cfg.ai_provider || 'claude';
  const model = cfg.ai_model || AI_DEFAULT_MODELS[provider] || '';
  if (provider === 'openai') return renamedModel(model);
  if (provider === 'gemini') return geminiModelFor(model);
  return model;
}

/**
 * POST /api/ai/chat
 * Server-side proxy for AI calls — used when AI config is env-locked.
 * The API key never leaves the server; clients send only messages + systemPrompt.
 */
// Payload caps to bound a misbehaving client (or compromised account) from
// burning through the admin's AI API budget with one giant request.
// 8 MB cap leaves comfortable headroom for a downscaled meal photo
// (~150-300 KB base64) plus several rounds of tool-use chat history; still
// orders of magnitude under what would let a single user DoS the proxy.
const AI_MAX_MESSAGES   = 60;
const AI_MAX_BYTES      = 8_000_000;

// Normalise any image content part on an incoming message to the OpenAI
// wire shape `{type:'image_url', image_url:{url:'data:...'}}`. The proxy
// used to forward user content verbatim, so an oai-compat endpoint (e.g.
// LiteLLM in front of Bedrock) that only speaks the OpenAI schema would
// reject Anthropic-shaped image parts with `invalid content type=image`.
// Idempotent: already-correct `image_url` parts pass through unchanged;
// non-array/string content is returned as-is. Fixes #114.
function _normaliseImagePartsToOpenAI(msg) {
  if (!msg || !Array.isArray(msg.content)) return msg;
  const normalised = msg.content.map(part => {
    if (!part || typeof part !== 'object') return part;
    // Anthropic-native shape from older/mis-branched clients.
    if (part.type === 'image' && part.source?.type === 'base64' && part.source.media_type && part.source.data) {
      return {
        type: 'image_url',
        image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
      };
    }
    // LiftTrace internal shape leaking through callAIProxy.
    if (part.type === 'image' && typeof part.dataUrl === 'string') {
      return { type: 'image_url', image_url: { url: part.dataUrl } };
    }
    return part;
  });
  return { ...msg, content: normalised };
}

/**
 * POST /api/ai/chat
 *
 * Server-side proxy used when AI config is env-locked. The API key never
 * leaves the server; clients send a provider-neutral, OpenAI-shaped
 * request and get an OpenAI-shaped response back.
 *
 * Wire shape (request):
 *   {
 *     messages:     [...openai-style messages...],
 *     systemPrompt: string,
 *     tools?:       [{name, description, parameters}]  // NT tool schema
 *     toolChoice?:  'none'  // the last round: tools declared (the history
 *                           // has calls in it) but the model can't call one
 *   }
 *
 * Wire shape (response):
 *   { text: string }                                // final reply, no tools
 *   { assistantMessage, toolCalls: [{id,name,args}] } // tools fired
 *   { text, toolsUnsupported: true }                // the model can't use tools,
 *                                                   // so it answered without them
 *   { text, toolsUnsupported: true, toolsRouted: true } // the same, for a model the
 *                                                   // gateway picked (one name, many models)
 *
 * The client's callAIProxy runs the multi-round tool loop: when toolCalls
 * are returned, it executes them locally (tools touch the client's DB +
 * UI), appends `{role:'tool', tool_call_id, content}` messages, and
 * re-invokes the proxy. Tool execution intentionally stays client-side —
 * tools like get_diary / propose_quick_calories need access to local
 * state the server doesn't have.
 *
 * Provider translation happens at the proxy boundary: OpenAI passes
 * through; Claude and Gemini get message + response shape adapters so
 * env-locked deployments support the full tool set regardless of which
 * provider the admin chose.
 */
router.post('/chat', requireAuth, aiChatLimit, wrap(async (req, res) => {
  const { messages: rawMessages, systemPrompt, tools, toolChoice } = req.body;
  if (!Array.isArray(rawMessages)) return res.status(400).json({ error: 'messages array required' });
  // Normalise every user-message image part to OpenAI wire shape
  // (`{type:'image_url', image_url:{url:'data:...'}}`) BEFORE dispatching
  // to any provider. Downstream _callClaude/_callGemini already speak
  // OpenAI wire shape (see _openaiToClaudeMessages / _openaiToGeminiContents),
  // and _callOpenAI forwards verbatim to the oai-compat endpoint, so
  // upgrading here means every proxy path handles any client shape.
  // Fixes #114 (oai-compat rejecting Anthropic-shape image parts).
  const messages = rawMessages.map(_normaliseImagePartsToOpenAI);
  if (messages.length > AI_MAX_MESSAGES) {
    return res.status(413).json({ error: `Too many messages (max ${AI_MAX_MESSAGES})` });
  }
  const payloadBytes = JSON.stringify(messages).length
                     + (typeof systemPrompt === 'string' ? systemPrompt.length : 0)
                     + (Array.isArray(tools) ? JSON.stringify(tools).length : 0);
  if (payloadBytes > AI_MAX_BYTES) {
    return res.status(413).json({ error: `Payload too large (${payloadBytes} bytes; max ${AI_MAX_BYTES})` });
  }

  const cfg = getAiConfig();
  const provider = cfg.ai_provider || 'claude';
  const model    = cfg.ai_model    || AI_DEFAULT_MODELS[provider] || '';
  const apiKey   = cfg.ai_api_key;
  const baseUrl  = openAIBase(cfg.ai_base_url);
  const toolsArr = Array.isArray(tools) ? tools : [];
  const toolsOff = toolChoice === 'none' && toolsArr.length > 0;

  // API key is required for cloud providers. `oai-compat` local endpoints
  // (Ollama, LM Studio, etc.) often don't need one — mirror the client-side
  // callAI() behaviour at aiChat.js:247-249.
  if (!apiKey && provider !== 'oai-compat') {
    return res.status(503).json({ error: 'AI not configured on server. Set AI_API_KEY in environment.' });
  }
  if (provider === 'oai-compat') {
    if (!baseUrl) return res.status(503).json({ error: 'AI_PROVIDER=oai-compat requires AI_BASE_URL in environment.' });
    if (!model)   return res.status(503).json({ error: 'AI_PROVIDER=oai-compat requires AI_MODEL in environment.' });
  }

  let result;
  try {
    switch (provider) {
      case 'claude':     result = await _callClaude(apiKey, model, messages, systemPrompt, toolsArr, toolsOff); break;
      case 'openai':     result = await _callOpenAI(apiKey, renamedModel(model), messages, systemPrompt, toolsArr, 'https://api.openai.com', toolsOff); break;
      case 'gemini':     result = await _callGemini(apiKey, model, messages, systemPrompt, toolsArr, toolsOff); break;
      case 'oai-compat': result = await _callOpenAI(apiKey || 'no-key', model, messages, systemPrompt, toolsArr, baseUrl.replace(/\/+$/, ''), toolsOff); break;
      default: return res.status(400).json({ error: `Unknown provider: ${provider}` });
    }
  } catch (e) {
    // A reply that stopped short: said, with a code the app says in its
    // language (422, not 5xx: a proxy may put its own page in place of those).
    if (/^trace_stopped_/.test(e?.code || '')) return res.status(422).json({ error: e.message, code: e.code });
    throw e;
  }
  res.json(result);
}));

export default router;
// For the test that keeps these identical to the client's (scripts/ai-models.test.js).
export const _models = { AI_DEFAULT_MODELS, AI_MODEL_RENAMES, GEMINI_RETIRED, geminiModelFor };

// ── Provider implementations (server-side) ────────────────────────────────────
//
// Each adapter takes OpenAI-shape inputs and returns one of:
//   { text: string }                                — final assistant reply
//   { assistantMessage, toolCalls: [{id,name,args}] } — model wants tools
//
// assistantMessage is OpenAI-shape (role:'assistant', content, tool_calls)
// so the client can append it verbatim to its message history before
// dispatching tool results back through the proxy.
//
// toolsOff (the app's last round): the tools stay declared but can't be
// called, and the reply is always { text }, even from a model that asks for
// a tool anyway.

async function _callClaude(apiKey, model, messages, systemPrompt, tools, toolsOff = false) {
  const claudeMessages = _openaiToClaudeMessages(messages);
  const claudeTools    = (tools || []).map(t => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));

  const body = {
    model,
    // A model that can't write that many is asked again as before (lib/trace-reply.js).
    max_tokens: REPLY_MAX_TOKENS,
    system: systemPrompt,
    messages: claudeMessages,
  };
  if (claudeTools.length) body.tools = claudeTools;
  if (toolsOff && claudeTools.length) body.tool_choice = { type: 'none' };

  // An empty reply is asked for once more (lib/trace-reply.js).
  const sent = await sendForReply('claude', body, async (b) => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(b),
    });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  });
  const data = sent.data;
  if (!sent.ok) throw new Error(data.error?.message || `Claude API error ${sent.status}`);
  const short = stoppedShort('claude', data);
  // The last round: nothing at all goes back as no text, and the app says it ran out of rounds.
  if (short && !(toolsOff && short === 'empty')) throw stoppedShortError(short);

  const blocks    = data.content || [];
  const toolUses  = blocks.filter(b => b.type === 'tool_use');
  const textParts = blocks.filter(b => b.type === 'text').map(b => b.text);

  if (toolsOff || toolUses.length === 0 || data.stop_reason !== 'tool_use') {
    return { text: textParts.join('\n') || '' };
  }
  // Build OpenAI-shape assistant message echoing the tool calls. The
  // client appends this, executes tools, then re-invokes the proxy with
  // tool-result messages — we translate back to Claude on the next round.
  const assistantMessage = {
    role: 'assistant',
    content: textParts.join('\n') || null,
    tool_calls: toolUses.map(tu => ({
      id: tu.id,
      type: 'function',
      function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) },
    })),
  };
  const toolCalls = toolUses.map(tu => ({ id: tu.id, name: tu.name, args: tu.input || {} }));
  return { assistantMessage, toolCalls };
}

// Models this server found can't use tools, by base URL and model.
const toolSupport = createToolSupportMemory();

// A server or model that won't take the reply length is asked again as
// before (lib/trace-reply.js).
async function _callOpenAI(apiKey, model, messages, systemPrompt, tools, baseUrl = 'https://api.openai.com', toolsOff = false) {
  const openaiTools = (tools || []).map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  const body = {
    model,
    messages: [{ role: 'system', content: systemPrompt }, ...toolMessagesForOpenAI(messages)],
    ...getOpenAIChatParams({
      baseUrl,
      model,
      hasTools: openaiTools.length > 0,
      maxTokens: REPLY_MAX_TOKENS,
    }),
  };
  if (openaiTools.length) body.tools = openaiTools;
  if (toolsOff && openaiTools.length) body.tool_choice = 'none';

  // An empty reply is asked for once more (lib/trace-reply.js).
  const send = (req) => sendForReply('openai', req, async (b) => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(b),
    });
    return { ok: res.ok, status: res.status, data: await res.json() };
  });
  // A model that can't use tools gets the request again without them
  // (TraceApps/nutritrace#259); toolsUnsupported lets the app say so.
  let sent = await sendWithToolFallback(body, send, { memory: toolSupport, baseUrl, model });
  // A server that refuses tool_choice "none" is asked once more without it.
  if (!sent.ok && (sent.status === 400 || sent.status === 422) && body.tool_choice) {
    delete body.tool_choice;
    sent = await sendWithToolFallback(body, send, { memory: toolSupport, baseUrl, model });
  }
  const { ok, status, data, toolsDropped, toolsRouted } = sent;
  if (!ok) throw new Error(data.error?.message || `OpenAI API error ${status}`);
  const short = stoppedShort('openai', data);
  // The last round: nothing at all goes back as no text, and the app says it ran out of rounds.
  if (short && !(toolsOff && short === 'empty')) throw stoppedShortError(short);

  const msg = data.choices?.[0]?.message || {};
  const text = contentText(msg.content);
  if (toolsOff || !msg.tool_calls || msg.tool_calls.length === 0) {
    if (!toolsDropped) return { text };
    // toolsRouted: the refusal named another model than the one asked for
    // (a gateway that routes one name to many models).
    return toolsRouted
      ? { text, toolsUnsupported: true, toolsRouted: true }
      : { text, toolsUnsupported: true };
  }
  const toolCalls = msg.tool_calls.map(tc => ({
    id:   tc.id,
    name: tc.function?.name,
    args: _safeJsonParse(tc.function?.arguments, {}),
  }));
  return { assistantMessage: Array.isArray(msg.content) ? { ...msg, content: text || null } : msg, toolCalls };
}

async function _callGemini(apiKey, model, messages, systemPrompt, tools, toolsOff = false) {
  const m = geminiModelFor(model);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`;

  const contents = _openaiToGeminiContents(messages);
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents,
  };
  if ((tools || []).length) {
    body.tools = [{
      functionDeclarations: tools.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    }];
    if (toolsOff) body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
  }

  // An empty reply is asked for once more (lib/trace-reply.js).
  const sent = await sendForReply('gemini', body, async (b) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
    return { ok: res.ok, status: res.status, data: await res.json() };
  });
  const data = sent.data;
  if (!sent.ok) throw new Error(data.error?.message || `Gemini API error ${sent.status}`);
  const short = stoppedShort('gemini', data);
  // The last round: nothing at all goes back as no text, and the app says it ran out of rounds.
  if (short && !(toolsOff && short === 'empty')) throw stoppedShortError(short);

  const parts = data.candidates?.[0]?.content?.parts || [];
  const fnCalls = parts.filter(p => p.functionCall);
  const textParts = parts.filter(p => p.text).map(p => p.text);

  if (toolsOff || fnCalls.length === 0) {
    return { text: textParts.join('\n') || '' };
  }
  // Gemini's functionCall has no ID. Mint stable synthetic IDs so the
  // OpenAI-shape tool_call_id round-trips correctly through the client.
  // One timestamp, so the ids sent back and the ids the client answers match.
  const minted = Date.now();
  const assistantMessage = {
    role: 'assistant',
    content: textParts.join('\n') || null,
    tool_calls: fnCalls.map((p, i) => ({
      id: `gem_${minted}_${i}`,
      type: 'function',
      function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) },
    })),
  };
  const toolCalls = fnCalls.map((p, i) => ({
    id:   `gem_${minted}_${i}`,
    name: p.functionCall.name,
    args: p.functionCall.args || {},
  }));
  return { assistantMessage, toolCalls };
}

// ── OpenAI-shape ↔ provider-native translators ────────────────────────────────

function _safeJsonParse(s, fallback) {
  if (typeof s !== 'string') return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

/**
 * OpenAI messages → Claude messages.
 *
 * - system is passed separately by Claude's API; the proxy already pulls
 *   it from systemPrompt, so a stray {role:'system'} here is filtered.
 * - user / assistant text passes through.
 * - user content arrays carrying {type:'image_url'} get the data: URL
 *   parsed into Claude's {type:'image', source:{base64}} block.
 * - assistant tool_calls become {type:'tool_use'} blocks.
 * - tool messages become Claude {type:'tool_result'} blocks wrapped in a
 *   user message (Claude's required shape for tool results).
 */
function _openaiToClaudeMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      // Coalesce consecutive tool results into one user message.
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) };
      const last  = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        last.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }
    if (m.role === 'assistant') {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: typeof m.content === 'string' ? m.content : String(m.content) });
      for (const tc of (m.tool_calls || [])) {
        blocks.push({
          type: 'tool_use',
          id:   tc.id,
          name: tc.function?.name,
          input: _safeJsonParse(tc.function?.arguments, {}),
        });
      }
      out.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '' }] });
      continue;
    }
    // user
    if (typeof m.content === 'string') {
      out.push({ role: 'user', content: m.content });
    } else if (Array.isArray(m.content)) {
      const blocks = [];
      for (const part of m.content) {
        if (part.type === 'text') {
          blocks.push({ type: 'text', text: part.text || '' });
        } else if (part.type === 'image_url') {
          const url  = part.image_url?.url || '';
          const mm   = /^data:([^;]+);base64,(.+)$/.exec(url);
          if (mm) blocks.push({ type: 'image', source: { type: 'base64', media_type: mm[1], data: mm[2] } });
        }
      }
      out.push({ role: 'user', content: blocks });
    }
  }
  return out;
}

/**
 * OpenAI messages → Gemini contents.
 *
 * - system handled by Gemini's systemInstruction; filtered here.
 * - assistant ↔ model role rename.
 * - text content becomes a text part.
 * - image_url content (data:base64 URL) becomes an inlineData part.
 * - assistant tool_calls become functionCall parts.
 * - tool messages become functionResponse parts wrapped in a user-role
 *   content block (Gemini's required shape for tool results).
 */
function _openaiToGeminiContents(messages) {
  const out = [];
  const toolCallNames = new Map();
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') rememberToolCalls(m, toolCallNames);
    if (m.role === 'tool') {
      const responsePart = {
        functionResponse: {
          // Gemini answers a tool call by name: the one the app echoes
          // on the message, else the one on the tool call it answers.
          name: toolNameFor(m, toolCallNames),
          // A JSON object (a list or a plain value is refused: see the helper).
          response: geminiToolResponse(typeof m.content === 'string' ? _safeJsonParse(m.content, m.content) : (m.content ?? null)),
        },
      };
      const last = out[out.length - 1];
      if (last && last.role === 'user') {
        last.parts.push(responsePart);
      } else {
        out.push({ role: 'user', parts: [responsePart] });
      }
      continue;
    }
    if (m.role === 'assistant') {
      const parts = [];
      if (m.content) parts.push({ text: typeof m.content === 'string' ? m.content : String(m.content) });
      for (const tc of (m.tool_calls || [])) {
        parts.push({
          functionCall: {
            name: tc.function?.name,
            args: _safeJsonParse(tc.function?.arguments, {}),
          },
        });
      }
      out.push({ role: 'model', parts: parts.length ? parts : [{ text: '' }] });
      continue;
    }
    // user
    if (typeof m.content === 'string') {
      out.push({ role: 'user', parts: [{ text: m.content }] });
    } else if (Array.isArray(m.content)) {
      const parts = [];
      for (const part of m.content) {
        if (part.type === 'text') {
          parts.push({ text: part.text || '' });
        } else if (part.type === 'image_url') {
          const url = part.image_url?.url || '';
          const mm  = /^data:([^;]+);base64,(.+)$/.exec(url);
          if (mm) parts.push({ inlineData: { mimeType: mm[1], data: mm[2] } });
        }
      }
      out.push({ role: 'user', parts });
    }
  }
  return out;
}
