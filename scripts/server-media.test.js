/**
 * Pictures, audio and video from a plain-HTTP server in the Android app
 * (src/lib/server-media.js + ServerMediaPlugin.java, from
 * TraceApps/nutritrace#194): Chromium refuses mixed-content media from an IP
 * address in every mode, so a confirmed server's go through the app's own
 * origin, and nothing else does. What is kept or sent on gets the server's
 * real address back.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};
beforeEach(() => store.clear());

const APP = 'nutritrace';
const PKG = 'com/nutritrace/app';
const OWN = `https://app.${APP}.local`;
const SERVER = 'http://192.168.1.20:3001';
const NAMED = 'http://nas.local:3001';
const { confirmPlainHttp } = await import('../src/lib/plain-http.js');
const {
  serverMediaUrl, serverMediaSource, shareServerMediaOrigins, SERVER_MEDIA_PATH,
  scrubServerMediaText, scrubServerMedia, scrubServerMediaBody, scrubDatabaseValues,
} = await import('../src/lib/server-media.js');

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const android = { android: true, origin: OWN };

test('a confirmed plain-HTTP server goes through the app, by IP and by name', () => {
  confirmPlainHttp(SERVER);
  confirmPlainHttp(NAMED);
  const pic = `${SERVER}/uploads/a b.jpg?v=2`;
  assert.equal(serverMediaUrl(pic, android), `${OWN}${SERVER_MEDIA_PATH}${encodeURIComponent(pic)}`);
  // Only letters, digits, - _ . ~ and %XX after the path, so its end is plain in any text.
  const odd = `${SERVER}/uploads/it's (1)!*.png`;
  const wrapped = serverMediaUrl(odd, android);
  assert.match(wrapped.slice(`${OWN}${SERVER_MEDIA_PATH}`.length), /^[A-Za-z0-9\-_.~%]+$/);
  assert.equal(serverMediaSource(wrapped, { origin: OWN }), odd);
  assert.ok(serverMediaUrl(`${NAMED}/uploads/x.png`, android).startsWith(`${OWN}${SERVER_MEDIA_PATH}`));
});

test('everything else is left alone', () => {
  confirmPlainHttp(SERVER);
  // Not the Android app: the web app and PWA load the server's own pages.
  assert.equal(serverMediaUrl(`${SERVER}/uploads/x.png`, { android: false, origin: OWN }), `${SERVER}/uploads/x.png`);
  // https, other servers, a server never confirmed, a public address.
  for (const u of [
    'https://trace.example.com/uploads/x.png',
    'http://192.168.1.21:3000/uploads/x.png',
    `${SERVER}0/uploads/x.png`,
    'http://203.0.113.10/x.png',
    'data:image/png;base64,AAAA',
    '/icons/logo.png',
    '',
  ]) assert.equal(serverMediaUrl(u, android), u, u);
  assert.equal(serverMediaUrl(null, android), null);
  assert.equal(serverMediaUrl(undefined, android), undefined);
});

test('the real address comes back for anything kept or sent on', () => {
  confirmPlainHttp(SERVER);
  for (const u of [`${SERVER}/uploads/a b.jpg?v=2&x=%20`, `${SERVER}/api/x?_t=a.b.c`]) {
    assert.equal(serverMediaSource(serverMediaUrl(u, android), { origin: OWN }), u);
  }
  // Anything that isn't the app's path is returned as it is.
  for (const u of ['/uploads/x.png', `${SERVER}/uploads/x.png`, 'https://trace.example.com/x.png', `${OWN}/icons/logo.png`, '', null, undefined]) {
    assert.equal(serverMediaSource(u, { origin: OWN }), u);
  }
  // Another origin's look-alike path is not ours.
  const other = `https://evil.example${SERVER_MEDIA_PATH}${encodeURIComponent(`${SERVER}/x`)}`;
  assert.equal(serverMediaSource(other, { origin: OWN }), other);
  // A broken escape is left as it is rather than throwing.
  assert.equal(serverMediaSource(`${OWN}${SERVER_MEDIA_PATH}%E0%A4%A`, { origin: OWN }), `${OWN}${SERVER_MEDIA_PATH}%E0%A4%A`);
});

test('nothing that leaves the page keeps the app\'s own path: text, values, bodies, the database', async () => {
  confirmPlainHttp(SERVER);
  const pic = `${SERVER}/uploads/x.png`;
  const vid = `${SERVER}/uploads/it's (1).mp4`;
  const a = serverMediaUrl(pic, android);
  const b = serverMediaUrl(vid, android);
  const o = { origin: OWN };
  // In text, followed by anything (markdown, quotes, commas).
  assert.equal(scrubServerMediaText(`![x](${a}) and "${b}", done`, o), `![x](${pic}) and "${vid}", done`);
  assert.equal(scrubServerMediaText('no media here', o), 'no media here');
  // In values, deep; other types untouched.
  const blob = new (class Blobish { constructor() { this.size = 3; this.url = 'x'; } })();
  const v = scrubServerMedia({ img_url: a, n: 2, ok: true, items: [{ imgUrl: b }, null, 'plain'], when: null }, o);
  assert.deepEqual(v, { img_url: pic, n: 2, ok: true, items: [{ imgUrl: vid }, null, 'plain'], when: null });
  assert.equal(scrubServerMedia(blob, o), blob);
  // A JSON body stays valid JSON; any other body is scrubbed as text.
  const body = JSON.stringify({ name: 'Soup', img_url: a, steps: [{ imgUrl: b }], meta: JSON.stringify({ src: a }) });
  assert.deepEqual(JSON.parse(scrubServerMediaBody(body, o)), { name: 'Soup', img_url: pic, steps: [{ imgUrl: vid }], meta: JSON.stringify({ src: pic }) });
  assert.equal(scrubServerMediaBody(`url=${a}`, o), `url=${pic}`);
  assert.equal(scrubServerMediaBody('{"a":1}', o), '{"a":1}');
  // The database: run, query and executeSet values; the statement as it is.
  const seen = [];
  const conn = {
    run(statement, values, tx) { seen.push(['run', statement, values, tx]); return 'r'; },
    query(statement, values) { seen.push(['query', statement, values]); return 'q'; },
    executeSet(set, tx) { seen.push(['set', set, tx]); return 's'; },
    execute(sql) { seen.push(['execute', sql]); return 'e'; },
  };
  // The wrapper reads the page's own origin, as it does in the app.
  const hadWindow = 'window' in globalThis;
  globalThis.window ??= { location: { origin: OWN } };
  assert.equal(scrubDatabaseValues(conn), conn);
  assert.equal(scrubDatabaseValues(conn), conn); // once only
  assert.equal(await conn.run('UPDATE t SET img_url = ?', [a, 1], false), 'r');
  assert.equal(await conn.query('SELECT * FROM t WHERE img_url = ?', [a]), 'q');
  assert.equal(await conn.executeSet([{ statement: 'INSERT', values: [JSON.stringify({ items: [{ imgUrl: b }] })] }, { statement: 'X' }], true), 's');
  assert.equal(await conn.run('DELETE FROM t'), 'r');
  assert.deepEqual(seen[0], ['run', 'UPDATE t SET img_url = ?', [pic, 1], false]);
  assert.deepEqual(seen[1], ['query', 'SELECT * FROM t WHERE img_url = ?', [pic]]);
  assert.deepEqual(seen[2], ['set', [{ statement: 'INSERT', values: [JSON.stringify({ items: [{ imgUrl: vid }] })] }, { statement: 'X' }], true]);
  assert.deepEqual(seen[3], ['run', 'DELETE FROM t', undefined, undefined]);
  if (!hadWindow) delete globalThis.window;
});

test('the Android side gets the confirmed list, and nothing off Android', async () => {
  confirmPlainHttp(SERVER);
  confirmPlainHttp(NAMED);
  let sent = null;
  const plugin = { setOrigins: async (o) => { sent = o; } };
  assert.equal(await shareServerMediaOrigins({ android: true, plugin }), true);
  assert.deepEqual(sent, { origins: [SERVER, NAMED] });
  sent = null;
  assert.equal(await shareServerMediaOrigins({ android: false, plugin }), false);
  assert.equal(sent, null);
  const broken = { setOrigins: async () => { throw new Error('not implemented'); } };
  assert.equal(await shareServerMediaOrigins({ android: true, plugin: broken }), false);
  // A real Capacitor plugin answers every property, `then` included, with a
  // native call; awaiting the plugin itself would call that and fail.
  sent = null;
  const capacitorLike = new Proxy({}, { get: (_, prop) => prop === 'then'
    ? (_ok, fail) => fail(new Error('"ServerMedia.then()" is not implemented'))
    : async (o) => { sent = o; } });
  assert.equal(await shareServerMediaOrigins({ android: true, plugin: capacitorLike }), true);
  assert.deepEqual(sent, { origins: [SERVER, NAMED] });
  // The lazily made plugin is boxed, never returned bare from an async function.
  const own = read('../src/lib/server-media.js');
  assert.match(own, /_box = \{ plugin: \(await import\('@capacitor\/core'\)\)\.registerPlugin\('ServerMedia'\) \}/);
  assert.match(own, /\(await _native\(\)\)\.plugin/);
});

test('wiring: start, Connect Anyway, the shared resolver and the hand-built addresses', () => {
  assert.match(read('../src/main.js'), /shareServerMediaOrigins\(\);/);
  assert.match(read('../src/lib/plain-http.js'), /import\('\.\/server-media\.js'\)\.then\(m => m\.shareServerMediaOrigins\(\)\)/);
  // A shown address that comes back is resolved again from the server's.
  assert.match(read('../src/lib/platform.js'), /export function resolveAssetUrl\(path\) \{\n  if \(!path\) return path;\n(?:  \/\/[^\n]*\n)*  if \(isNative\) path = serverMediaSource\(path\);/);
  // The net: requests, CapacitorHttp and the database.
  const guard = read('../src/lib/request-id-fetch.js');
  assert.match(guard, /if \(typeof args\[0\] === 'string'\) args\[0\] = scrubServerMediaBody\(args\[0\]\);/);
  assert.match(guard, /init = \{ \.\.\.init, body: scrubServerMediaBody\(init\.body\) \};/);
  const nativeHttp = read('../src/lib/native-http.js');
  assert.match(nativeHttp, /options = \{ \.\.\.options, url: serverMediaSource\(options\.url\) \};/);
  assert.match(nativeHttp, /if \('data' in options\) options\.data = scrubServerMedia\(options\.data\);/);
  assert.match(read('../src/lib/db-native.js'), /await (conn|db)\.open\(\);\n(?:  +\/\/[^\n]*\n)*  +scrubDatabaseValues\((conn|db)\);/);
  const platform = read('../src/lib/platform.js');
  assert.match(platform, /return serverMediaUrl\(url \+ path\);/);
  assert.match(platform, /if \(path\.startsWith\('http'\)\) return serverMediaUrl\(path\);/);
  // The app's icons come from the app, not the server (as before).
  assert.match(platform, /if \(_isBundledAssetPath\(path\)\) return path;/);
  assert.match(read('../src/routes/settings/ServerConnection.svelte'), /<img src=\{providerLogo\(/);
});

test('what is kept or sent on gets the real address back', () => {
  assert.match(read('../src/lib/api.js'), /_foodToApi[\s\S]*?img_url: serverMediaSource\(imgUrl \|\| img_url\) \|\| null/);
  assert.match(read('../src/lib/api.js'), /_mealToApi[\s\S]*?img_url: serverMediaSource\(imgUrl \|\| img_url\) \|\| null/);
  assert.match(read('../src/lib/api-native.js'), /_foodToDb[\s\S]*?img_url: _kept\(imgUrl \|\| img_url\) \|\| null/);
  assert.match(read('../src/lib/image-address.js'), /const url = serverMediaSource\(shown\);/);
  assert.match(read('../src/lib/api-native.js'), /_mealToDb[\s\S]*?img_url: _kept\(imgUrl \|\| img_url\) \|\| null/);
  assert.match(read('../src/lib/api-cached.js'), /function _stripResolvedImgUrl\(url\) \{\n  if \(!url\) return url;\n(\s*\/\/[^\n]*\n)*  url = keptImageAddress\(url, /);
  assert.match(read('../src/stores/diary.js'), /i = \{ \.\.\.i, imgUrl: phoneFileAddress\(serverMediaSource\(i\.imgUrl\)\) \};/);
  assert.match(read('../src/lib/offline-edits.js'), /row\.img_url = serverMediaSource\(row\.imgUrl\)/);
  assert.match(read('../src/lib/offline-edits.js'), /out\.img_url = serverMediaSource\(out\.imgUrl\) \|\| null/);
  assert.equal((read('../src/lib/migrate.js').match(/img_url: await pictureToSend\(serverMediaSource\(imgUrl\)\) \|\| null/g) || []).length, 2);
  assert.match(read('../src/lib/image-cache.js'), /addUrl\(serverMediaSource\(item\.imgUrl \|\| item\.img_url\)\)/);
  // No new round trip that keeps the app's own path.
  for (const f of ['src/lib/api.js', 'src/lib/api-native.js', 'src/lib/offline-edits.js', 'src/lib/migrate.js']) {
    const bare = read(`../${f}`).split('\n').filter(l => /img_url\s*[:=]\s*[^,;]*\bimgUrl\s*(\|\||\?\?)/.test(l) && !/serverMediaSource|_kept\(|keptImageAddress/.test(l));
    assert.deepEqual(bare, [], `${f}: wrap with serverMediaSource()`);
  }
});

test('Android side: registered, first in line, and only confirmed plain HTTP', () => {
  const main = read(`../android/app/src/main/java/${PKG}/MainActivity.java`);
  assert.match(main, /registerPlugin\(ServerMediaPlugin\.class\);/);
  assert.match(main, /ServerMediaPlugin\.loadSaved\(getApplicationContext\(\)\);(\s*registerPlugin\(\w+\.class\);)*\s*super\.onCreate/);
  assert.match(main, /bridge\.setWebViewClient\(new BridgeWebViewClient\(bridge\)/);
  assert.match(main, /WebResourceResponse media = ServerMediaPlugin\.intercept\(request, ownHost\);\s*if \(media != null\) return media;/);
  const plugin = read(`../android/app/src/main/java/${PKG}/ServerMediaPlugin.java`);
  assert.match(plugin, /@CapacitorPlugin\(name = "ServerMedia"\)/);
  assert.match(plugin, /static final String PATH = "\/_server-media\/";/);
  assert.match(plugin, /if \(!allowed\(target\)\) return error\(403/);
  assert.match(plugin, /"http"\.equalsIgnoreCase\(u\.getScheme\(\)\)/);
  assert.match(plugin, /setInstanceFollowRedirects\(false\)/);
  assert.match(plugin, /ownHost\.equalsIgnoreCase\(page\.getHost\(\)\)/);
  assert.match(plugin, /"Range"/);
  assert.match(plugin, /"Content-Range"/);
  assert.match(plugin, /method\.equals\("GET"\) && !method\.equals\("HEAD"\)/);
  // Never a page of its own, and every answer sandboxed.
  assert.match(plugin, /if \(request\.isForMainFrame\(\)\) return error\(403/);
  assert.match(plugin, /"Content-Security-Policy", "sandbox; default-src 'none'/);
  assert.match(plugin, /"X-Content-Type-Options", "nosniff"/);
  assert.match(plugin, /Map<String, String> headers = sandboxed\(\);/);
  assert.match(plugin, /r\.setResponseHeaders\(sandboxed\(\)\);/);
  assert.equal(read('../src/lib/server-media.js').match(/SERVER_MEDIA_PATH = '([^']+)'/)[1],
    plugin.match(/PATH = "([^"]+)"/)[1]);
});

// The same two files are in all four Trace apps; change them together.
const sha = (s) => createHash('sha256').update(s).digest('hex');
test('shared copies match the other Trace apps', () => {
  assert.equal(sha(read('../src/lib/server-media.js')), '6b640560c858c5dc181a2649069608871fa0f3364a57aee7c2b73e7b10ec1580',
    'src/lib/server-media.js changed: update it in every Trace app');
  assert.equal(sha(read(`../android/app/src/main/java/${PKG}/ServerMediaPlugin.java`).replace(/^package [^\n]+\n/, '')), '769c0b54ab1c94dc6a114be38a7e58bc30dffa4faa85b4048af78efa4749a28e',
    'ServerMediaPlugin.java changed: update it in every Trace app');
});
