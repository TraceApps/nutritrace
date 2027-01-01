/**
 * Invites and reset links don't outlive what made them, against the real
 * server (server/index.js on a scratch database, 127.0.0.1 only).
 *
 * - An invite stands only while the admin who made it is still an admin:
 *   not after that admin is demoted, removed, or removes their own account.
 * - A reset link ends when the password is set another way, and when
 *   another link of the same account is used.
 * - With password sign-in turned off, a reset link neither changes the
 *   password nor signs in.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import crypto from 'node:crypto';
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
const PW2 = 'An0ther-Pass-88!y';

let srv;
async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'invite-standing-'));
  const port = await freePort();
  const keep = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'SystemRoot', 'NODE_OPTIONS'];
  const env = {
    ...Object.fromEntries(keep.filter((k) => process.env[k] != null).map((k) => [k, process.env[k]])),
    PORT: String(port), DB_PATH: join(dir, 'app.db'), UPLOADS_PATH: join(dir, 'uploads'), BACKUPS_PATH: join(dir, 'backups'),
    JWT_SECRET: 'invite-standing-test-0123456789abcdef01', INSECURE_COOKIES: '1', NODE_ENV: 'test', UPDATE_CHECK: 'off',
    PUBLIC_URL: `http://127.0.0.1:${port}`,
  };
  const proc = spawn(process.execPath, ['index.js'], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  srv = { proc, port, dir };
  for (let i = 0; i < 150; i++) {
    try { if ((await call('GET', '/api/auth/status')).status === 200) return; } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`server did not start: ${log}`);
}

let _ip = 40;
async function call(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': `127.0.0.${_ip}` };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['X-CSRF-Token'] = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).csrf || '';
  }
  const res = await fetch(`http://127.0.0.1:${srv.port}${path}`, { method, headers, body: body == null ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
function db() {
  const Database = serverRequire('better-sqlite3');
  return new Database(join(srv.dir, 'app.db'));
}
async function signIn(username, password = PW) {
  const r = await call('POST', '/api/auth/login', { username, password });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}
async function invite(token, role = 'admin') {
  const r = await call('POST', '/api/auth/invite', { role }, token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return new URL(r.data.inviteUrl.replace('/#/', '/')).searchParams.get('token');
}
const accept = (token, username) => call('POST', '/api/auth/accept-invite', { token, username, password: PW });
const valid = (token, type = 'invite') => call('GET', `/api/auth/validate-token?type=${type}&token=${token}`);
const idOf = (username) => { const d = db(); try { return d.prepare('SELECT id FROM users WHERE username = ?').get(username).id; } finally { d.close(); } };
function resetLink(username) {
  const token = crypto.randomBytes(32).toString('hex');
  const d = db();
  try {
    d.prepare('INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES (?, ?, ?)')
      .run(token, d.prepare('SELECT id FROM users WHERE username = ?').get(username).id, new Date(Date.now() + 3600e3).toISOString());
  } finally { d.close(); }
  return token;
}

test('invites and reset links end with what made them', { skip: !ready && 'server packages not installed' }, async (t) => {
  await boot();
  t.after(async () => {
    if (srv.proc.exitCode == null) await new Promise((r) => { srv.proc.once('exit', r); srv.proc.kill(); });
    rmSync(srv.dir, { recursive: true, force: true });
  });

  const reg = await call('POST', '/api/auth/register', { username: 'sam', password: PW, email: 'sam@example.test' });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  let sam = await signIn('sam');

  await t.test('an invite from a standing admin works', async () => {
    const link = await invite(sam);
    assert.equal((await valid(link)).status, 200);
    const made = await accept(link, 'kim');
    assert.equal(made.status, 200, JSON.stringify(made.data));
    assert.equal((await accept(link, 'kim2')).status, 400, 'used once');
  });
  const kim = await signIn('kim');

  await t.test('a demoted admin\'s invites stop working', async () => {
    const link = await invite(sam);
    const other = await invite(kim);
    const role = await call('PUT', `/api/auth/users/${idOf('sam')}/role`, { role: 'user' }, kim);
    assert.equal(role.status, 200, JSON.stringify(role.data));
    assert.equal((await valid(link)).status, 400);
    const r = await accept(link, 'back1');
    assert.equal(r.status, 400, JSON.stringify(r.data));
    const d = db();
    try { assert.equal(d.prepare('SELECT COUNT(*) c FROM users WHERE username = ?').get('back1').c, 0); } finally { d.close(); }
    assert.equal((await valid(other)).status, 200, 'the other admin\'s invite still stands');
  });

  await t.test('a link that outlived the cleanup is still refused (demoted some other way)', async () => {
    assert.equal((await call('PUT', `/api/auth/users/${idOf('sam')}/role`, { role: 'admin' }, kim)).status, 200);
    sam = await signIn('sam');
    const link = await invite(sam);
    const d = db();
    try { d.prepare("UPDATE users SET role = 'user' WHERE username = 'sam'").run(); } finally { d.close(); }
    assert.equal((await valid(link)).status, 400);
    assert.equal((await accept(link, 'back2')).status, 400);
    const d2 = db();
    try { d2.prepare("UPDATE users SET role = 'admin' WHERE username = 'sam'").run(); } finally { d2.close(); }
    assert.equal((await valid(link)).status, 200, 'and stands again once they are an admin again');
  });

  await t.test('a removed admin\'s invites stop working', async () => {
    sam = await signIn('sam');
    const link = await invite(sam);
    const del = await call('DELETE', `/api/auth/users/${idOf('sam')}`, null, kim);
    assert.equal(del.status, 200, JSON.stringify(del.data));
    assert.equal((await valid(link)).status, 400);
    assert.equal((await accept(link, 'back3')).status, 400);
  });

  await t.test('an admin who removes their own account takes their invites along', async () => {
    const made = await accept(await invite(kim), 'alex');
    assert.equal(made.status, 200, JSON.stringify(made.data));
    const alex = await signIn('alex');
    const link = await invite(alex);
    assert.equal((await call('DELETE', '/api/auth/me', null, alex)).status, 200);
    assert.equal((await accept(link, 'back4')).status, 400);
  });

  await t.test('a reset link ends when the password changes another way', async () => {
    const link = resetLink('kim');
    assert.equal((await valid(link, 'reset')).status, 200);
    const ch = await call('PUT', '/api/auth/password', { current_password: PW, new_password: PW2 }, kim);
    assert.equal(ch.status, 200, JSON.stringify(ch.data));
    assert.equal((await valid(link, 'reset')).status, 400);
    const r = await call('POST', '/api/auth/reset-password', { token: link, password: 'Third-Pass-99!z' });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    await signIn('kim', PW2);
  });

  await t.test('using one reset link ends the account\'s other links', async () => {
    const a = resetLink('kim');
    const b = resetLink('kim');
    assert.equal((await call('POST', '/api/auth/reset-password', { token: a, password: PW })).status, 200);
    assert.equal((await call('POST', '/api/auth/reset-password', { token: b, password: 'Third-Pass-99!z' })).status, 400);
    await signIn('kim', PW);
  });

  await t.test('with password sign-in off, a reset link does nothing', async () => {
    const link = resetLink('kim');
    const d = db();
    try {
      d.prepare("INSERT INTO app_config (key, value) VALUES ('enable_email_password_login', '0') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    } finally { d.close(); }
    const r = await call('POST', '/api/auth/reset-password', { token: link, password: 'Third-Pass-99!z' });
    assert.equal(r.status, 403, JSON.stringify(r.data));
    const d2 = db();
    try {
      d2.prepare("UPDATE app_config SET value = '1' WHERE key = 'enable_email_password_login'").run();
    } finally { d2.close(); }
    await signIn('kim', PW);
  });
});
