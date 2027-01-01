/**
 * Sign Out ends the session at the server, against the real server
 * (server/index.js on a scratch database, 127.0.0.1 only).
 *
 * - After Sign Out a copy of that session's token is refused, whichever way
 *   it comes (the Authorization header the Android app and the watch use,
 *   or the browser's cookie), while the account's other sessions go on.
 * - Sign Out still answers ok with no session, or with one that isn't ours.
 * - The server keeps a fingerprint of an ended session, never the session
 *   itself, and forgets it once the session would have run out anyway.
 * - The Android app's ways of leaving that only dropped the session from
 *   the phone (Disconnect, a Connect given up) end it at the server too,
 *   and are never held up: offline nothing is sent, and a server that
 *   doesn't answer is given up on.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));
let ready = false;
try { serverRequire('better-sqlite3'); ready = true; } catch { /* server packages missing: skip */ }

const SERVER_DIR = fileURLToPath(new URL('../server/', import.meta.url));
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PW = 'Str0ng-Pass-77!x';

// localStorage, as the app has it (for src/lib/server-signin.js).
const _store = new Map();
globalThis.localStorage = {
  getItem: (k) => (_store.has(k) ? _store.get(k) : null),
  setItem: (k, v) => { _store.set(k, String(v)); },
  removeItem: (k) => { _store.delete(k); },
};

let srv;
async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'sign-out-ends-session-'));
  const port = await freePort();
  const keep = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'SystemRoot', 'NODE_OPTIONS'];
  const env = {
    ...Object.fromEntries(keep.filter((k) => process.env[k] != null).map((k) => [k, process.env[k]])),
    PORT: String(port), DB_PATH: join(dir, 'app.db'), UPLOADS_PATH: join(dir, 'uploads'), BACKUPS_PATH: join(dir, 'backups'),
    JWT_SECRET: 'sign-out-ends-session-test-0123456789abcdef', INSECURE_COOKIES: '1', NODE_ENV: 'test', UPDATE_CHECK: 'off',
    PUBLIC_URL: `http://127.0.0.1:${port}`,
  };
  const proc = spawn(process.execPath, ['index.js'], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  srv = { proc, port, dir };
  // Each try has its own deadline: on a busy machine a server still
  // starting can take a connection and sit on it.
  for (let i = 0; i < 150; i++) {
    try { if ((await call('GET', '/api/auth/status', null, { waitMs: 3000 })).status === 200) return; } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`server did not start: ${log}`);
}

// `via`: { bearer } sends the session as the Android app and the watch do,
// { cookie } as a browser does ("name=value").
async function call(method, path, body, via = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': '127.0.0.40' };
  if (via.bearer) headers.Authorization = `Bearer ${via.bearer}`;
  if (via.cookie) headers.Cookie = via.cookie;
  const res = await fetch(`http://127.0.0.1:${srv.port}${path}`, {
    method, headers, body: body == null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(via.waitMs || 60000),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, cookies: res.headers.getSetCookie() };
}
function db() {
  const Database = serverRequire('better-sqlite3');
  return new Database(join(srv.dir, 'app.db'));
}
const sessionCookie = (cookies) => cookies.map((c) => c.split(';')[0]).find((c) => /^[a-z]+_token=/.test(c));
async function signIn(username = 'sam') {
  const r = await call('POST', '/api/auth/login', { username, password: PW });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.token, 'the sign-in answers with the session');
  const cookie = sessionCookie(r.cookies);
  assert.ok(cookie && cookie.split('=')[1], 'and sets it as a cookie');
  return { bearer: r.data.token, cookie };
}
// A route only a signed-in person gets.
const open = (via) => call('GET', '/api/auth/users', null, via);
const signOut = (via, path = '/api/auth/logout') => call('POST', path, null, via);

test('Sign Out ends the session at the server', { skip: !ready && 'server packages not installed' }, async (t) => {
  await boot();
  t.after(async () => {
    if (srv.proc.exitCode == null) await new Promise((r) => { srv.proc.once('exit', r); srv.proc.kill(); });
    rmSync(srv.dir, { recursive: true, force: true });
  });

  const reg = await call('POST', '/api/auth/register', { username: 'sam', password: PW, email: 'sam@example.test' });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const a = await signIn();
  const b = await signIn();
  assert.notEqual(a.bearer, b.bearer, 'two sign-ins are two sessions');

  await t.test('both sessions work before anyone signs out', async () => {
    assert.equal((await open({ bearer: a.bearer })).status, 200);
    assert.equal((await open({ bearer: b.bearer })).status, 200);
  });

  await t.test('a session sent in the header ends with Sign Out, and only that one', async () => {
    const out = await signOut({ bearer: a.bearer });
    assert.equal(out.status, 200, JSON.stringify(out.data));
    assert.equal(out.data.ok, true);
    const after = await open({ bearer: a.bearer });
    assert.equal(after.status, 401, 'a copy of the signed-out session is refused');
    assert.equal(after.data.session_ended, true, 'and told it was signed out');
    assert.equal((await open({ cookie: a.cookie })).status, 401, 'as a cookie too: it is the same session');
    const me = await call('GET', '/api/auth/me', null, { bearer: a.bearer });
    assert.equal(me.data.user, null, 'it is nobody');
    assert.equal((await open({ bearer: b.bearer })).status, 200, 'the other session goes on');
  });

  await t.test('Sign Out answers ok with no session, and with one that is not ours', async () => {
    for (const via of [{}, { bearer: 'not-a-session' }, { bearer: 'aaa.bbb.ccc' }, { cookie: `${b.cookie.split('=')[0]}=garbage` }]) {
      const out = await signOut(via);
      assert.equal(out.status, 200, JSON.stringify(out.data));
      assert.equal(out.data.ok, true);
    }
    // Signing out twice is fine too.
    assert.equal((await signOut({ bearer: a.bearer })).status, 200);
    assert.equal((await open({ bearer: b.bearer })).status, 200, 'and nobody else is signed out by it');
  });

  // (Sign-ins are counted per account: this file makes five.)
  await t.test('signing in again works, and a session sent as a cookie ends with Sign Out', async () => {
    const c = await signIn();
    assert.equal((await open({ cookie: c.cookie })).status, 200);
    const out = await signOut({ cookie: c.cookie });
    assert.equal(out.status, 200, JSON.stringify(out.data));
    const name = c.cookie.split('=')[0];
    assert.ok(out.cookies.some((x) => x.startsWith(`${name}=;`)), 'the browser is told to drop the cookie, as before');
    assert.equal((await open({ cookie: c.cookie })).status, 401, 'a copy of the cookie is refused');
    assert.equal((await open({ bearer: c.bearer })).status, 401, 'in the header too');
    assert.equal((await open({ bearer: b.bearer })).status, 200);
  });

  await t.test('the single sign-on half of Sign Out ends it too (the app calls it first, and it drops the cookie)', async () => {
    const d = await signIn();
    const out = await signOut({ cookie: d.cookie }, '/api/auth/oidc/logout');
    assert.equal(out.status, 200, JSON.stringify(out.data));
    assert.equal((await open({ cookie: d.cookie })).status, 401);
    assert.equal((await open({ bearer: d.bearer })).status, 401);
    assert.equal((await open({ bearer: b.bearer })).status, 200);
  });

  await t.test('the server keeps a fingerprint, never the session, and forgets it once it has run out', async () => {
    const d = db();
    let rows;
    try {
      rows = d.prepare('SELECT token_hash, expires_at FROM ended_sessions').all();
      d.prepare("INSERT INTO ended_sessions (token_hash, expires_at) VALUES ('run-out-long-ago', 1)").run();
    } finally { d.close(); }
    assert.equal(rows.length, 3, 'one row for each session signed out');
    for (const r of rows) {
      assert.match(r.token_hash, /^[0-9a-f]{64}$/);
      assert.ok(r.expires_at > Date.now() / 1000, 'kept until the session would have run out');
    }
    assert.ok(!JSON.stringify(rows).includes(a.bearer.split('.')[2]), 'nothing of the session itself');
    assert.equal((await signOut({ bearer: b.bearer, cookie: b.cookie })).status, 200, 'the Android app can send both');
    assert.equal((await open({ bearer: b.bearer })).status, 401);
    const d2 = db();
    try {
      assert.equal(d2.prepare("SELECT COUNT(*) c FROM ended_sessions WHERE token_hash = 'run-out-long-ago'").get().c, 0, 'the run-out row went with the next Sign Out');
      assert.equal(d2.prepare('SELECT COUNT(*) c FROM ended_sessions').get().c, 4);
    } finally { d2.close(); }
  });

  let again;
  await t.test('signing in after every session was signed out works', async () => {
    again = await signIn();
    assert.equal((await open({ bearer: again.bearer })).status, 200);
    assert.equal((await open({ cookie: again.cookie })).status, 200);
  });

  await t.test("the Android app's Disconnect ends the session at the server, and is never held up by it", async () => {
    const S = await import('../src/lib/server-signin.js');
    const base = `http://127.0.0.1:${srv.port}`;
    // CapacitorHttp's shape ({ status, data }), sent to the scratch server.
    const sent = [];
    const post = async ({ url, headers, data }) => {
      sent.push(url);
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(data) });
      return { status: r.status, data: await r.json() };
    };
    const online = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const setOnline = (onLine) => Object.defineProperty(globalThis, 'navigator', { value: { onLine }, configurable: true, writable: true });
    t.after(() => { S._useHttpForTests(null); if (online) Object.defineProperty(globalThis, 'navigator', online); });
    S._useHttpForTests({ post, get: post });

    // Offline: nothing is sent, and the session is as it was.
    setOnline(false);
    assert.equal(await S.endServerSession(base, again.bearer), false);
    assert.deepEqual(sent, []);
    assert.equal((await open({ bearer: again.bearer })).status, 200);

    // Nothing to end: no server, no session, or Local mode's stand-in.
    setOnline(true);
    assert.equal(await S.endServerSession('', again.bearer), false);
    assert.equal(await S.endServerSession(base, null), false);
    assert.equal(await S.endServerSession(base, 'local'), false);
    assert.deepEqual(sent, []);

    // Online: that session ends.
    assert.equal(await S.endServerSession(base, again.bearer), true);
    assert.deepEqual(sent, [`${base}/api/auth/logout`]);
    assert.equal((await open({ bearer: again.bearer })).status, 401);

    // A server that never answers, or can't be reached: given up on.
    S._useHttpForTests({ post: () => new Promise(() => {}) });
    const started = Date.now();
    assert.equal(await S.endServerSession(base, again.bearer, { waitMs: 60 }), false);
    assert.ok(Date.now() - started < 2000, 'after the wait, not for good');
    S._useHttpForTests({ post: async () => { throw new TypeError('Failed to fetch'); } });
    assert.equal(await S.endServerSession(base, again.bearer), false);
    S._useHttpForTests({ post: async () => ({ status: 502, data: '<html></html>' }) });
    assert.equal(await S.endServerSession(base, again.bearer), false);
  });
});
