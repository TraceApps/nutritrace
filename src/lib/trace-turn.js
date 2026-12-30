/**
 * Trace's turn, as the chat shows it (cooktrace#115): the steps a reply
 * took (each tool it ran, and how that went), and the tool calls a model
 * printed into its text instead of making (some local and weaker models
 * do), which ran nothing and must not look as if they had.
 *
 * Shared, byte for byte, by NutriTrace, LiftTrace, CookTrace and NoteTrace
 * (scripts/trace-turn.test.js pins the copy). No imports: pure functions.
 */

const _esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const _parse = s => { try { return JSON.parse(s); } catch { return undefined; } };

/**
 * A reply with the tool calls it printed taken out. `toolNames` is the
 * tools this chat offers. Only something that is a call and nothing else
 * goes: a line such as `get_pantry()`, `get_pantry({"q": 1})`,
 * `[get_pantry()]`, `functions.get_pantry({})` or `⌘ get_pantry`; JSON
 * that is a call (`{"name": "get_pantry", ...}`, the OpenAI
 * `{"type": "function", "function": {...}}` shape, a list of them), also
 * across lines; a fenced block holding only those; and <tool_call>,
 * <function_call> and <function=...> blocks. Prose that names a tool,
 * a list of tool names and code that does more than call stay. Returns
 * { text, printed }: `printed` lists the tools named (in order, no
 * repeats) and `text` is what's left, trimmed.
 */
export function splitPrintedCalls(text, toolNames = []) {
  const src = typeof text === 'string' ? text : '';
  const names = [...new Set((toolNames || []).filter(n => typeof n === 'string' && /^[a-z][a-z0-9_]*$/i.test(n)))];
  if (!src || !names.length) return { text: src.trim(), printed: [] };
  const pick = n => (typeof n === 'string' ? names.find(x => x.toLowerCase() === n.trim().toLowerCase()) || null : null);
  const alt = names.map(_esc).join('|');
  const callLine = new RegExp(`^(?:⌘\\s*)?\\[?\\s*(?:functions\\.)?(${alt})\\s*\\((.*)\\)\\s*\\]?\\s*;?$`, 'i');
  const markLine = new RegExp(`^⌘\\s*(${alt})(?:\\s+(\\{.*\\}))?$`, 'i');
  const argLine = new RegExp(`^(${alt})\\s*:?\\s*(\\{.*\\})$`, 'i');
  const printed = [];
  const note = list => { for (const n of list || []) if (n && !printed.includes(n)) printed.push(n); };

  // A parsed JSON value that is a call, or a list of calls: the tools, else null.
  const jsonCalls = v => {
    const list = Array.isArray(v) ? v : [v];
    if (!list.length) return null;
    const out = [];
    for (const o of list) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
      const fn = o.function && typeof o.function === 'object' ? o.function.name : o.function;
      const n = pick(o.name ?? o.tool ?? o.tool_name ?? fn);
      if (!n) return null;
      out.push(n);
    }
    return out;
  };
  // One line that is a call and nothing else: the tools, else null.
  const lineCalls = raw => {
    let t = String(raw).trim().replace(/^\[TOOL_CALLS\]\s*/i, '');
    const tick = /^`([^`]+)`$/.exec(t);
    if (tick) t = tick[1].trim();
    if (!t) return null;
    let m = callLine.exec(t);
    if (m) {
      const args = m[2].trim();
      // Arguments are nothing, JSON, or name=value pairs; not a sentence.
      if (!args || _parse(args) !== undefined || /^[\w.]+\s*[=:]/.test(args) || /^["'{[]/.test(args)) return [pick(m[1])];
      return null;
    }
    if ((m = markLine.exec(t)) && (!m[2] || _parse(m[2]) !== undefined)) return [pick(m[1])];
    if ((m = argLine.exec(t)) && _parse(m[2]) !== undefined) return [pick(m[1])];
    if (/^[[{]/.test(t)) return jsonCalls(_parse(t));
    return null;
  };
  // A block (a fence's body, a tag's body): one JSON call, or only call lines.
  const blockCalls = body => {
    const b = String(body).trim();
    if (!b) return null;
    const j = /^[[{]/.test(b) ? jsonCalls(_parse(b)) : null;
    if (j) return j;
    const lines = b.split('\n').map(l => l.trim()).filter(Boolean);
    const all = [];
    for (const l of lines) { const c = lineCalls(l); if (!c) return null; all.push(...c); }
    return all;
  };

  let out = src;
  // Tagged blocks some chat templates use for calls.
  out = out.replace(/<(tool_call|function_call)>([\s\S]*?)<\/\1>/gi, (m, _t, body) => {
    const c = blockCalls(body) || jsonCalls(_parse(String(body).trim()));
    if (!c) return m;
    note(c); return '';
  });
  out = out.replace(/<function=([a-z0-9_]+)>[\s\S]*?<\/function>/gi, (m, n) => {
    const p = pick(n);
    if (!p) return m;
    note([p]); return '';
  });
  // Fenced blocks holding only calls.
  out = out.replace(/^[ \t]*```[^\n`]*\n([\s\S]*?)\n?[ \t]*```[ \t]*$/gm, (m, body) => {
    const c = blockCalls(body);
    if (!c) return m;
    note(c); return '';
  });
  // Lines (and JSON across lines) outside code fences that are only a call.
  const lines = out.split('\n');
  const kept = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { fenced = !fenced; kept.push(line); continue; }
    if (fenced) { kept.push(line); continue; }
    const c = lineCalls(line);
    if (c) { note(c); continue; }
    if (/^\s*[[{]\s*$|^\s*[[{]\s*"/.test(line)) {
      // JSON spread over lines: the shortest run that parses.
      let joined = line, end = -1, calls = null;
      for (let k = i + 1; k < lines.length && k < i + 60; k++) {
        joined += '\n' + lines[k];
        const v = _parse(joined.trim());
        if (v !== undefined) { calls = jsonCalls(v); end = k; break; }
      }
      if (calls) { note(calls); i = end; continue; }
    }
    kept.push(line);
  }
  return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), printed };
}

/**
 * The markdown renderer Trace's replies use, from markdown-it's class:
 * light markdown only. Raw HTML stays text, images stay off (a reply
 * can't make the browser load an outside address by itself), and a link
 * opens outside the app.
 */
export function traceMarkdown(MarkdownIt) {
  const md = new MarkdownIt({ html: false, linkify: false, breaks: true });
  md.disable('image');
  const open = md.renderer.rules.link_open || ((tokens, i, opts, env, self) => self.renderToken(tokens, i, opts));
  md.renderer.rules.link_open = (tokens, i, opts, env, self) => {
    tokens[i].attrSet('target', '_blank');
    tokens[i].attrSet('rel', 'noopener noreferrer');
    return open(tokens, i, opts, env, self);
  };
  return md;
}

/**
 * One step of a turn, from a tool's name and what it returned: { name, ok,
 * count, failed, error }. `count` is how many things it touched or found,
 * when the result says (changed / added / created / items / count);
 * `failed` how many of a batch didn't go; `error` the reason it failed.
 */
export function stepFrom(name, result) {
  const r = result && typeof result === 'object' ? result : {};
  const error = typeof r.error === 'string' ? r.error
    : (Array.isArray(r.failed) && r.failed.length && !(Array.isArray(r.changed) && r.changed.length)) ? (r.failed[0]?.error || 'failed') : null;
  let count = null;
  // What a write touched first, then a read's total, then a page's length.
  for (const k of ['changed', 'added', 'created', 'logged']) {
    if (Array.isArray(r[k])) { count = r[k].length; break; }
    if (typeof r[k] === 'number') { count = r[k]; break; }
  }
  if (count == null && typeof r.count === 'number') count = r.count;
  if (count == null && typeof r.total === 'number') count = r.total;
  if (count == null) for (const k of ['items', 'foods', 'recipes', 'notes', 'workouts']) if (Array.isArray(r[k])) { count = r[k].length; break; }
  const failed = Array.isArray(r.failed) ? r.failed.length : 0;
  return { name: String(name || ''), ok: !error, count, failed, error };
}

/** A tool's name as words, for a step with no label of its own: "get_pantry" -> "Get pantry". */
export function toolWords(name) {
  const s = String(name || '').replace(/_/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
