/**
 * Tandoor on the server: the proxy reaches only the address the account
 * saved, only recipes, and only when signed in; and a recipe's picture is
 * fetched from there for an account that isn't the owner, saved in the
 * browser, sent by the Android app or sent on to a client.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const n = Buffer.alloc(8); n.writeUInt32BE(data.length, 0); n.writeUInt32BE(crc32(body), 4);
  return Buffer.concat([n.subarray(0, 4), body, n.subarray(4)]);
};
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(16, 0); ihdr.writeUInt32BE(16, 4); ihdr[8] = 8; ihdr[9] = 2;
const raw = Buffer.from(Array.from({ length: 16 * 49 }, (_, i) => (i % 49 ? (i * 37) % 251 : 0)));
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);

let dir, proc, base, tandoor, at, elsewhere;
let elsewhereHits = 0;
const seen = [];
const tok = {};
const PW = 'Str0ng-Pass-77!x';

async function call(who, method, path, body) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tok[who] ? { Authorization: `Bearer ${tok[who]}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
}
const proxy = (who, body = {}) => call(who, 'POST', '/api/tandoor/proxy', { baseUrl: at, token: 'tda_test', path: '/api/recipe/?query=soup&page=1&page_size=10', ...body });

test.before(async () => {
  elsewhere = createServer((req, res) => { elsewhereHits++; res.end('{}'); });
  await new Promise(r => elsewhere.listen(0, '127.0.0.1', r));
  tandoor = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization || ''}`);
    if (req.url.startsWith('/media/slow')) return; // never answers
    if (req.url.startsWith('/media/')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    if (req.url === '/api/recipe/9/') { res.writeHead(302, { Location: `http://127.0.0.1:${elsewhere.address().port}/api/recipe/9/` }); return res.end(); }
    if (req.headers.authorization !== 'Bearer tda_test') { res.writeHead(403); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ count: 1, next: null, results: [{ id: 1, name: 'Soup' }] }));
  });
  await new Promise(r => tandoor.listen(0, '127.0.0.1', r));
  at = `http://127.0.0.1:${tandoor.address().port}`;
  const free = createServer(); await new Promise(r => free.listen(0, '127.0.0.1', r));
  const port = free.address().port; await new Promise(r => free.close(r));
  dir = mkdtempSync(join(tmpdir(), 'nt-tandoor-'));
  base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/PROXY|^ALLOW_/i.test(k)));
  proc = spawn(process.execPath, ['index.js'], {
    cwd: fileURLToPath(new URL('../server/', import.meta.url)),
    env: { ...env, PORT: String(port), DB_PATH: join(dir, 'nt.db'), UPLOADS_PATH: join(dir, 'uploads'), JWT_SECRET: 'tandoor-test-only-0123456789abcdef', INSECURE_COOKIES: '1', NODE_ENV: 'test', LOG_LEVEL: 'error', UPDATE_CHECK: 'off' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 150; i++) { try { if ((await fetch(base + '/api/auth/status')).ok) break; } catch { /* not up */ } await new Promise(r => setTimeout(r, 100)); }
  const login = async username => (await call(null, 'POST', '/api/auth/login', { username, password: PW })).data.token;
  await call(null, 'POST', '/api/auth/register', { username: 'owner', password: PW, full_name: 'Owner' });
  tok.owner = await login('owner');
  assert.ok((await call('owner', 'POST', '/api/auth/register', { username: 'member', password: PW, full_name: 'Member', role: 'user' })).status < 300);
  tok.member = await login('member');
  assert.ok(tok.member, 'the second account signs in');
});
test.after(async () => {
  if (proc && proc.exitCode == null) { const gone = new Promise(r => proc.once('exit', r)); proc.kill(); await gone; }
  for (const s of [tandoor, elsewhere]) if (s) await new Promise(r => s.close(r));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the proxy answers only a signed-in account, for the address it saved', async () => {
  assert.equal((await proxy(null)).status, 401);
  assert.equal((await proxy('member')).status, 400, 'no address saved yet');
  assert.equal(seen.length, 0);
  assert.equal((await call('member', 'PUT', '/api/settings', { key: 'tandoorBaseUrl', value: at })).status, 200);
  const r = await proxy('member');
  assert.equal(r.status, 200);
  assert.equal(r.data.results[0].name, 'Soup');
  assert.equal(seen.at(-1), 'GET /api/recipe/?query=soup&page=1&page_size=10 Bearer tda_test');
  assert.equal((await proxy('member', { baseUrl: 'http://127.0.0.1:1' })).status, 403, 'another address');
  assert.equal((await proxy('owner')).status, 400, "another account's address is not the owner's");
  assert.equal((await proxy('member', { token: 'wrong' })).status, 403, "Tandoor's own answer");
});

test('only recipes, and no redirect to another server', async () => {
  const n = seen.length;
  for (const path of ['/api/user/', '/api/property-type/', '/api/recipe/../user/', '/api/recipe/%2e%2e/user/', '//evil.example/api/recipe/'])
    assert.equal((await proxy('member', { path })).status, 400, path);
  assert.equal(seen.length, n, 'none of them reached Tandoor');
  assert.notEqual((await proxy('member', { path: '/api/recipe/9/' })).status, 200);
  assert.equal(elsewhereHits, 0, "the token never went to the other server");
});

test('the token is stored encrypted, and the account gets it back', async () => {
  await call('member', 'PUT', '/api/settings', { key: 'tandoorApiToken', value: 'tda_secret_value' });
  assert.equal((await call('member', 'GET', '/api/settings')).data.tandoorApiToken, 'tda_secret_value');
  for (const f of ['nt.db', 'nt.db-wal']) {
    let bytes; try { bytes = readFileSync(join(dir, f)); } catch { continue; }
    assert.equal(bytes.includes('tda_secret_value'), false, f);
  }
});

const recipe = (id, extra = {}) => ({ name: `Soup ${id}`, is_recipe: true, items: [], nutrition: { calories: 100 }, servings: 1, source_app: 'tandoor', source_external_id: `recipe:${id}`, img_url: `${at}/media/recipes/${id}.png`, ...extra });

test("a member's import keeps its picture, and what it came without", async () => {
  const { data } = await call('member', 'POST', '/api/meals', recipe(1, { import_warnings: ['No calories for: Egg'] }));
  assert.match(data.img_url, /^\/uploads\/[\w.-]+\.png$/);
  assert.deepEqual(readFileSync(join(dir, 'uploads', data.img_url.slice('/uploads/'.length))), PNG);
  assert.deepEqual(data.import_warnings, ['No calories for: Egg']);
  // Not from Tandoor: a private address is still refused.
  const other = await call('member', 'POST', '/api/meals', recipe(2, { source_app: null, source_external_id: null }));
  assert.equal(other.data.img_url, `${at}/media/recipes/2.png`);
});

test('so does one sent by the Android app', async () => {
  const push = m => call('member', 'POST', '/api/sync/push', { meals: [{ client_id: 1, updated_at: new Date().toISOString(), ...m }] });
  assert.equal((await push(recipe(3, { import_warnings: ['No calories for: Egg'] }))).status, 200);
  assert.equal((await push(recipe(4, { source_app: 'cooktrace' }))).status, 200);
  const all = (await call('member', 'GET', '/api/meals?recipes=1')).data;
  const mine = all.find(m => m.name === 'Soup 3');
  assert.match(mine.img_url, /^\/uploads\/[\w.-]+\.png$/);
  assert.deepEqual(mine.import_warnings, ['No calories for: Egg']);
  assert.equal(all.find(m => m.name === 'Soup 4').img_url, `${at}/media/recipes/4.png`, "Tandoor's address isn't CookTrace's");
});

test('a recipe imported again on the phone says what it comes without now', async () => {
  const push = async m => (await call('member', 'POST', '/api/sync/push', { meals: [{ client_id: 1, updated_at: new Date(Date.now() + 1000).toISOString(), ...m }] })).data;
  const id = (await call('member', 'GET', '/api/meals?recipes=1')).data.find(m => m.name === 'Soup 3').id;
  const warnings = async () => (await call('member', 'GET', `/api/meals/${id}`)).data.import_warnings;
  // An app from before this sends nothing about it: kept.
  await push(recipe(3, { server_id: id, img_url: null }));
  assert.deepEqual(await warnings(), ['No calories for: Egg']);
  await push(recipe(3, { server_id: id, img_url: null, import_warnings: null }));
  assert.equal(await warnings(), undefined);
});

test("a bulk import whose pictures don't answer still goes through, well within the phone's 30 s", async () => {
  const meals = Array.from({ length: 40 }, (_, i) => recipe(100 + i, { client_id: i, client_key: `bulk-import-key-${i}`, updated_at: new Date().toISOString(), img_url: `${at}/media/slow${i}.png` }));
  const from = Date.now();
  assert.equal((await call('member', 'POST', '/api/sync/push', { meals })).status, 200);
  assert.ok(Date.now() - from < 15000, `${Date.now() - from} ms`);
  assert.equal((await call('member', 'GET', '/api/meals?recipes=1')).data.filter(m => /^Soup 1\d\d$/.test(m.name)).length, 40);
  // Sent again (the answer was lost): nothing is fetched a second time.
  const n = seen.length;
  assert.equal((await call('member', 'POST', '/api/sync/push', { meals })).status, 200);
  assert.equal(seen.length, n);
});
