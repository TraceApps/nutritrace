/**
 * From cooktrace#115: Trace showed a tool call a model printed into its reply as
 * if it were the answer, never showed which tools a reply ran, and showed
 * markdown as raw characters. The shared lib/trace-turn.js takes printed
 * calls out and turns each tool result into a step; the chat shows the
 * steps under the reply and renders light markdown.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { splitPrintedCalls, stepFrom, toolWords, traceMarkdown } from '../src/lib/trace-turn.js';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const TOOLS = ['get_pantry', 'update_pantry_items', 'log_cook'];

test('a printed tool call is taken out; prose naming a tool stays', () => {
  assert.deepEqual(splitPrintedCalls('```\n⌘ get_pantry\n```', TOOLS), { text: '', printed: ['get_pantry'] });
  assert.deepEqual(splitPrintedCalls('Checking.\n```json\n{"name": "get_pantry", "arguments": {}}\n```\nOne moment.', TOOLS), { text: 'Checking.\n\nOne moment.', printed: ['get_pantry'] });
  assert.deepEqual(splitPrintedCalls('<tool_call>{"name":"update_pantry_items"}</tool_call>', TOOLS), { text: '', printed: ['update_pantry_items'] });
  assert.deepEqual(splitPrintedCalls('get_pantry()', TOOLS), { text: '', printed: ['get_pantry'] });
  assert.deepEqual(splitPrintedCalls('I used get_pantry and found 3 items.', TOOLS).printed, []);
  assert.deepEqual(splitPrintedCalls('log_cook: you can log this after dinner, just tell me.', TOOLS).printed, []);
  assert.deepEqual(splitPrintedCalls('**Rice** needs water.\n- rinse\n- boil', TOOLS), { text: '**Rice** needs water.\n- rinse\n- boil', printed: [] });
  assert.deepEqual(splitPrintedCalls('```\nnot_a_tool()\n```', TOOLS).printed, [], 'only tools this chat has');
});

test('only a call and nothing else is taken out (cooktrace#115 review)', () => {
  const keep = [
    'get_pantry() returned nothing, so you have no rice.',
    'I can use these tools:\n- get_pantry\n- update_pantry_items',
    'log_cook: done\nget_pantry: Friday',
    '```js\nget_pantry({"q": 1})\nconsole.log(1)\n```',
    'get_pantry(to check what is there)',
    '<tools>get_pantry, log_cook</tools>',
    '```json\n{"servings": 2}\n```',
  ];
  for (const t of keep) assert.deepEqual(splitPrintedCalls(t, TOOLS), { text: t, printed: [] }, t);
  const drop = [
    '{\n  "name": "get_pantry",\n  "arguments": {}\n}',
    '{"type":"function","function":{"name":"get_pantry","arguments":"{}"}}',
    '[get_pantry()]', 'functions.get_pantry({})', '`get_pantry()`',
    '{"name": "get_pantry",\n "arguments": {"a": 1}}',
    '<function=get_pantry>{}</function>',
    '[TOOL_CALLS] [{"name":"get_pantry","arguments":{}}]',
  ];
  for (const t of drop) assert.deepEqual(splitPrintedCalls(t, TOOLS), { text: '', printed: ['get_pantry'] }, t);
  assert.equal(splitPrintedCalls('```\nget_pantry()\nI will check', TOOLS).text, '```\nget_pantry()\nI will check', 'an unclosed fence stays as written');
});

test('replies render light markdown: no raw HTML, no images, links open outside', async () => {
  const MarkdownIt = (await import('markdown-it')).default;
  const html = traceMarkdown(MarkdownIt).render('**a** ![x](https://example.com/x.png) [b](https://example.com) [c](javascript:alert(1)) <img src=x>');
  assert.match(html, /<strong>a<\/strong>/);
  assert.doesNotMatch(html, /<img/, 'nothing loads by itself');
  assert.match(html, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">b<\/a>/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.match(html, /&lt;img src=x&gt;/);
});

test('a step says what a tool did and how it went', () => {
  assert.deepEqual(stepFrom('update_pantry_items', { ok: true, changed: [1, 2], failed: [] }), { name: 'update_pantry_items', ok: true, count: 2, failed: 0, error: null });
  assert.deepEqual(stepFrom('update_pantry_items', { ok: false, changed: [1], failed: [{ error: 'x' }] }).failed, 1);
  assert.equal(stepFrom('get_pantry', { count: 12, items: [] }).count, 12, "a read's total, not its page");
  assert.deepEqual(stepFrom('log_cook', { error: 'recipe not found' }), { name: 'log_cook', ok: false, count: null, failed: 0, error: 'recipe not found' });
  assert.equal(toolWords('get_pantry'), 'Get pantry');
});

test("the chat shows steps, says when a reply was only a printed call, and renders markdown", () => {
  const trace = read('../src/components/ai/Trace.svelte');
  assert.match(trace, /setToolResultHook\(\(name, result\) => \{ steps\.push\(stepFrom\(name, result\)\); \}\);/);
  assert.match(trace, /\} finally \{ setToolResultHook\(null\); \}/, 'the hook is let go after the turn');
  assert.match(trace, /splitPrintedCalls\(String\(reply\), toolsForRound\.map\(t => t\.name\)\)/);
  assert.match(trace, /md = traceMarkdown\(mod\.default\);/, 'the shared renderer: no raw HTML or images');
  assert.match(trace, /time: [^}]*, steps, printedOnly: true \}\]|role: 'note', content: [^}]*, steps \}/, 'steps taken before an error stay visible');
  assert.match(trace, /Never write a tool call or tool syntax into your reply as text/);
  const en = JSON.parse(read('../src/i18n/en.json'));
  for (const name of [...(read('../src/lib/aiChat.js') + read('../src/lib/coach-trace.js')).matchAll(/^\s+name: '([a-z_]+)'/gm)].map(m => m[1])) {
    assert.ok(en.trace_steps?.[name], `a step label for ${name}`);
  }
});

// The same file in NutriTrace, LiftTrace, CookTrace and NoteTrace.
test('lib/trace-turn.js is the family copy', () => {
  assert.equal(createHash('sha256').update(read('../src/lib/trace-turn.js')).digest('hex'), '7078a47ca6975396ad5a53e582dec745513a09233e840a46ae7513270ce912aa');
});
