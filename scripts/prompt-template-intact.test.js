// A backtick left unescaped inside a prompt's template string ends the
// string there. What follows still parses: `a` - `b` is a subtraction, and
// the model gets "NaN" for a system prompt (#389). No source file may do
// arithmetic on a piece of text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'svelte/compiler';
import * as acorn from 'acorn';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function files(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(svelte|js)$/.test(name) && !/\.test\.js$/.test(name)) out.push(p);
  }
  return out;
}

const isText = (n) => n && (n.type === 'TemplateLiteral' || (n.type === 'Literal' && typeof n.value === 'string'));

function walk(node, hit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const n of node) walk(n, hit); return; }
  if (node.type === 'BinaryExpression' && ['-', '*', '/', '%', '**'].includes(node.operator)
      && (isText(node.left) || isText(node.right))) hit(node);
  for (const k of Object.keys(node)) {
    if (k === 'parent') continue;
    const v = node[k];
    if (v && typeof v === 'object') walk(v, hit);
  }
}

export function textArithmetic(source, isSvelte) {
  const found = [];
  const ast = isSvelte
    ? parse(source, { modern: true })
    : acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  walk(ast, (n) => found.push(source.slice(0, n.start).split('\n').length));
  return found;
}

test('the check sees a template string cut short by a bare backtick', () => {
  assert.deepEqual(textArithmetic('const p = `short ` - ` lists`;', false), [1]);
  assert.deepEqual(textArithmetic('<script>\nconst p = `short ` - ` lists`;\n</script>', true), [2]);
  assert.deepEqual(textArithmetic('const p = `short \\`- \\` lists` + (a - b);', false), []);
});

test('no source file does arithmetic on a piece of text', () => {
  const bad = [];
  for (const dir of ['src', 'server']) {
    for (const p of files(join(root, dir)).filter((f) => !f.includes('node_modules'))) {
      for (const line of textArithmetic(readFileSync(p, 'utf8'), p.endsWith('.svelte'))) {
        bad.push(`${p.slice(root.length + 1)}:${line}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
