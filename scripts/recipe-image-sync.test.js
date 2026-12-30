import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { once } from 'node:events';
import test, { after } from 'node:test';
import { originalUrlForCachedImage } from '../src/lib/image-cache-map.js';
import { baseOf, changesOf, statsBase, statsChanges } from '../src/lib/sync-base.js';
import * as categories from '../src/lib/categories.js';
import { keptImageAddress } from '../src/lib/image-address.js';

const temp = mkdtempSync(join(tmpdir(), 'nutritrace-recipe-sync-'));
process.env.DB_PATH = join(temp, 'test.db');
process.env.UPLOADS_PATH = join(temp, 'uploads');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'recipe-sync-test-only';

const { default: db } = await import('../server/db.js');
const { freshenItemImages } = await import('../server/lib/diary-helpers.js');
const { default: express } = await import('../server/node_modules/express/index.js');
const { default: meals } = await import('../server/routes/meals.js');
const { default: sync } = await import('../server/routes/sync.js');
const app = express();
app.use(express.json());
app.use('/api/meals', meals);
app.use('/api/sync', sync);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(temp, { recursive: true, force: true });
});

// Execute the client modules with native SQLite and Capacitor boundaries
// supplied by the fixture. Only module syntax/Vite's build flag are removed;
// the production API mapping and complete pushChanges implementation run here.
function loadClient(file, names, bindings) {
  const source = readFileSync(new URL(`../src/lib/${file}`, import.meta.url), 'utf8')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/^export\s+/gm, '')
    .replaceAll('import.meta.env.DEV', 'false');
  return runInNewContext(`${source}\n;({${names.join(',')}})`, {
    console, URL, AbortSignal, ...bindings,
  }, { filename: file });
}

// Plain-HTTP media rewriting is covered by server-media.test.js.
const serverMedia = { serverMediaUrl: u => u, serverMediaSource: u => u, keptImageAddress, };

const original = '/uploads/1789925006553-d5692c924146.jpg';
const cached = 'https://app.nutritrace.local/_capacitor_file_/data/image_cache/9a82x.jpg';

function fixture({ offline = false, useCache = true } = {}) {
  const id = Number(db.prepare(
    `INSERT INTO meals (name, items, img_url, is_recipe, servings, updated_at)
     VALUES ('Bread test', '[]', ?, 1, NULL, '2000-01-01 00:00:00')`
  ).run(original).lastInsertRowid);
  let local = { ...db.prepare('SELECT * FROM meals WHERE id=?').get(id), server_id: id,
    items: [], nutrition: {}, sync_status: 'synced' };
  const requests = [];
  const storage = new Map([['nt:serverUrl', base]]);
  const localStorage = { getItem: key => storage.get(key) ?? null };
  const platform = loadClient('platform.js',
    ['resolveAssetUrl', 'restoreCachedAssetUrl', 'setImageMap'], {
      Capacitor: { isNativePlatform: () => true }, localStorage, originalUrlForCachedImage,
      ...serverMedia,
    });
  platform.setImageMap(useCache ? { [original]: cached, [base + original]: cached } : {});
  const bindings = {
    ...platform, localStorage, ...categories, ...serverMedia,
    getServerUrl: () => base, getAuthToken: () => null, apiUrl: path => base + path,
    dbGetMeal: async () => local,
    dbUpdateMeal: async (_id, row) => {
      local = { ...local, ...row, sync_status: 'pending',
        updated_at: new Date(Date.now() + 1000).toISOString() };
      return local;
    },
    schedulePush: () => {},
    dbGetPendingChanges: async () => ({ foods: [], meals: [local], diary: [] }),
    dbGetPendingSettings: async () => [], dbGetPendingGoalHistory: async () => [],
    dbMarkGoalHistorySynced: async () => {}, dbUpsertGoalHistoryFromServer: async () => {},
    dbGetPendingWorkouts: async () => [],
    dbPendingCoachMessages: async () => [], dbUpsertCoachMessages: async () => {}, dbFailCoachMessage: async () => {}, dbForgetCoachMessage: async () => {}, dbPendingCoachAnswers: async () => [], dbUpsertCoachRecommendations: async () => {},
    // Account check, completion marks and diary ids: nothing to do here.
    localDataIsThisAccount: async () => true, dbGetCompletionOps: async () => [],
    dbDeleteCompletionOp: async () => {}, dbQueueCompletionOp: async () => null,
    dbLinkDiaryItems: async () => 0, dbStampMade: async () => {}, dbApplyServerWinner: async () => {}, dbSetClockOffset: async () => {}, serverKeepsNotes: async () => true, dbInstallId: async () => 'test-install', accountGeneration: () => 0,
    dbGetPendingDiaryTombstones: async () => ({}),
    dbSetServerId: async () => {}, dbMarkSynced: async () => {}, dbSetServerBase: async () => {},
    baseOf, changesOf, statsBase, statsChanges,
    dbMarkWellnessSynced: async () => {}, dbPurgeSoftDeleted: async () => {},
    writable: value => ({ update: fn => { value = fn(value); } }),
    fetch: (url, options) => {
      const promise = offline && options.method === 'PUT'
        ? Promise.reject(new Error('simulated offline save'))
        : fetch(url, options).then(response => {
          assert.equal(response.status, 200);
          return response;
        });
      requests.push({ body: JSON.parse(options.body), promise });
      return promise;
    },
  };
  const { NtApiCached: api } = loadClient('api-cached.js', ['NtApiCached'], bindings);
  const { pushChanges } = loadClient('sync.js', ['pushChanges'], bindings);
  return {
    api, id, pushChanges, requests,
    row: () => db.prepare('SELECT img_url, servings FROM meals WHERE id=?').get(id),
  };
}

test('editing a recipe preserves its cached image through PUT and sync', async () => {
  const f = fixture();
  const meal = await f.api.getMeal(f.id);
  assert.equal(meal.imgUrl, cached);
  await f.api.updateMeal(f.id, { ...meal, servings: null });
  await f.requests[0].promise;
  assert.deepEqual(f.row(), { img_url: original, servings: null });
  await f.pushChanges();
  assert.deepEqual(f.row(), { img_url: original, servings: null });
});

test('offline recipe edit retains its image when pushed later', async () => {
  const f = fixture({ offline: true });
  await f.api.updateMeal(f.id, { ...await f.api.getMeal(f.id), servings: null });
  await assert.rejects(f.requests[0].promise, /simulated offline/);
  await f.pushChanges();
  assert.deepEqual(f.row(), { img_url: original, servings: null });
});

test('explicit photo removal and unset servings still survive save and sync', async () => {
  const f = fixture();
  await f.api.updateMeal(f.id, { ...await f.api.getMeal(f.id), imgUrl: '', servings: null });
  await f.requests[0].promise;
  await f.pushChanges();
  assert.deepEqual(f.row(), { img_url: null, servings: null });
});

test('a recipe photo supplied inline on edit is stored as a file and visible in the diary', async () => {
  const f = fixture();
  const bytes = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'), Buffer.alloc(64)]);
  await f.api.updateMeal(f.id, {
    ...await f.api.getMeal(f.id), imgUrl: `data:image/png;base64,${bytes.toString('base64')}`,
  });
  await f.requests[0].promise;
  const image = f.row().img_url;
  assert.match(image, /^\/uploads\//);
  assert.deepEqual(readFileSync(join(temp, image)), bytes);
  assert.equal(freshenItemImages([{ id: f.id, name: 'Bread test', is_recipe: true }])[0].imgUrl, image);
});

test("an ingredient shown by its offline copy is saved by its own address, never the phone's", async () => {
  const f = fixture();
  const meal = await f.api.getMeal(f.id);
  // The meal editor copies the food into the row, picture as shown: here
  // the offline copy. One brought from CookTrace keeps CookTrace's address.
  const fromCookTrace = 'http://cooktrace.example:3003/uploads/pantry-1.png';
  await f.api.updateMeal(f.id, { ...meal, items: [
    { name: 'Flour', portion: 100, unit: 'g', quantity: 1, nutrition: {}, imgUrl: cached },
    { name: 'Egg', portion: 1, unit: '', quantity: 1, nutrition: {}, imgUrl: fromCookTrace },
    { name: 'Salt', portion: 1, unit: 'g', quantity: 1, nutrition: {} },
    // Not cached yet: shown by this server's full address.
    { name: 'Oats', portion: 40, unit: 'g', quantity: 1, nutrition: {}, imgUrl: base + '/uploads/oats.jpg' },
    // A copy the map doesn't know: dropped, as the meal's own picture is.
    { name: 'Milk', portion: 1, unit: 'cup', quantity: 1, nutrition: {}, imgUrl: cached.replace('9a82x', 'zzzz') },
  ] });
  await f.requests[0].promise;
  await f.pushChanges();
  const items = JSON.parse(db.prepare('SELECT items FROM meals WHERE id=?').get(f.id).items);
  assert.deepEqual(items.map(i => i.imgUrl), [original, fromCookTrace, undefined, '/uploads/oats.jpg', '']);
  assert.ok(!JSON.stringify(items).includes('_capacitor_file_'), 'no phone-only path on the server');
});

test("a recipe brought from CookTrace keeps CookTrace's picture address when saved", async () => {
  const f = fixture({ useCache: false });
  const meal = await f.api.getMeal(f.id);
  // CookTrace's API gives its pictures by full address; this server's
  // /uploads/ has no such file.
  const fromCookTrace = 'http://cooktrace.example:3003/uploads/1789000000000-abc.png';
  await f.api.updateMeal(f.id, { ...meal, imgUrl: fromCookTrace, source_app: 'cooktrace' });
  await f.requests[0].promise;
  await f.pushChanges();
  assert.equal(f.row().img_url, fromCookTrace);
  // This server's own full address is still shortened.
  await f.api.updateMeal(f.id, { ...meal, imgUrl: base + '/uploads/own.jpg' });
  await f.requests[1].promise;
  await f.pushChanges();
  assert.equal(f.row().img_url, '/uploads/own.jpg');
});
