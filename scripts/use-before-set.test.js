// Nothing reads a const or let above the line that sets it. The browser
// throws there ("Cannot access 'x' before initialization"), and the build
// doesn't notice: a second `content` further down send() broke every picture
// sent to Trace (#379).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'svelte/compiler';

const root = fileURLToPath(new URL('..', import.meta.url));

const isFn = n => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type);
const kids = n => Object.entries(n).flatMap(([k, v]) => (k === 'loc' || k === 'metadata' ? [] : Array.isArray(v) ? v : [v])).filter(v => v && typeof v.type === 'string');

function names(p, out = []) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') p.properties.forEach(x => names(x.value || x.argument, out));
  else if (p.type === 'ArrayPattern') p.elements.forEach(x => names(x, out));
  else if (p.type === 'AssignmentPattern') names(p.left, out);
  else if (p.type === 'RestElement') names(p.argument, out);
  return out;
}

/** What a block declares: name -> where it is set (0 when it can be read anywhere). */
function declared(statements) {
  const m = new Map();
  for (const s of statements) {
    const d = s?.type === 'ExportNamedDeclaration' && s.declaration ? s.declaration : s;
    if (d?.type === 'VariableDeclaration') {
      for (const x of d.declarations) for (const n of names(x.id)) m.set(n, d.kind === 'var' ? 0 : x.end);
    } else if (d?.type === 'ClassDeclaration') m.set(d.id.name, d.end);
    else if (d?.type === 'FunctionDeclaration') m.set(d.id.name, 0);
  }
  return m;
}

function readTooEarly(program) {
  const found = [];
  const walk = (n, scopes, fn, top) => {
    // Svelte runs `$:` lines after the rest of the script.
    if (top && n.type === 'LabeledStatement' && n.label.name === '$') return;
    if (n.type === 'ImportDeclaration') return;
    if (n.type === 'Identifier') {
      const s = [...scopes].reverse().find(x => x.names.has(n.name));
      if (s && s.fn === fn && n.start < s.names.get(n.name) && !s.own.has(n.start)) found.push(n);
      return;
    }
    let next = scopes, inFn = fn;
    if (isFn(n)) {
      inFn = n;
      const own = new Map([...n.params.flatMap(p => names(p)), ...(n.id ? [n.id.name] : [])].map(x => [x, 0]));
      next = [...scopes, { names: own, fn: inFn, own: new Set() }];
    } else {
      const body = n.type === 'Program' || n.type === 'BlockStatement' ? n.body
        : n.type === 'SwitchStatement' ? n.cases.flatMap(c => c.consequent)
        : n.type === 'ForStatement' ? [n.init] : /^For(Of|In)Statement$/.test(n.type) ? [n.left] : null;
      if (body) {
        const own = new Set();
        const mark = p => { if (p?.type === 'Identifier') own.add(p.start); else if (p) kids(p).forEach(mark); };
        for (const s of body) {
          const d = s?.type === 'ExportNamedDeclaration' ? s.declaration : s;
          if (d?.type === 'VariableDeclaration') d.declarations.forEach(x => mark(x.id));
          else if (d?.id) mark(d.id);
        }
        next = [...scopes, { names: declared(body), fn, own }];
      } else if (n.type === 'CatchClause' && n.param) {
        next = [...scopes, { names: new Map(names(n.param).map(x => [x, 0])), fn, own: new Set() }];
      }
    }
    for (const k of kids(n)) {
      if (k === n.property && n.type === 'MemberExpression' && !n.computed) continue;
      if (k === n.key && !n.computed && k !== n.value && !(n.shorthand && n.value === undefined)) continue;
      if (k === n.label) continue;
      walk(k, next, inFn, n.type === 'Program' || (top && n.type === 'ExportNamedDeclaration'));
    }
  };
  walk(program, [], null, false);
  return found;
}

function check(name, source) {
  const text = name.endsWith('.svelte') ? source : `<script>\n${source.replace(/^#!/, '//').replaceAll('</script', '<_script')}\n</script>`;
  const ast = parse(text, { modern: true });
  const off = name.endsWith('.svelte') ? 0 : 1;
  return [ast.module, ast.instance].filter(Boolean).flatMap(s => readTooEarly(s.content))
    .map(n => `${name}:${text.slice(0, n.start).split('\n').length - off} ${n.name}`);
}

test('the check sees a name read above its own line, and only that', () => {
  const bad = src => check('x.js', src).length;
  assert.equal(bad('function f(content) { try { g(content); const content = 1; } catch {} }'), 1);
  assert.equal(bad('const a = a + 1;'), 1);
  assert.equal(bad('const t = setTimeout(() => clearTimeout(t)); function f() { return later; } const later = 1;'), 0);
  assert.equal(bad('function f(x) { const { y } = x; return { x, y, z: x.y }; }'), 0);
});

test('nothing in the app or server reads a const or let before it is set', () => {
  const files = ['src', 'server'].flatMap(d => readdirSync(root + d, { recursive: true }).map(f => `${d}/${f}`))
    .filter(f => /\.(js|svelte)$/.test(f) && !f.includes('node_modules'));
  assert.ok(files.length > 200, 'the files were found');
  assert.deepEqual(files.flatMap(f => check(f, readFileSync(root + f, 'utf8'))), []);
});
