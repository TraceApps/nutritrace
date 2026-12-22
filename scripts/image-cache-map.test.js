import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { originalUrlForCachedImage } from '../src/lib/image-cache-map.js';
import { keptImageAddress } from '../src/lib/image-address.js';

const cached = 'https://localhost/_capacitor_file_/data/image_cache/k9s3a.jpg';

test('restores a relative server upload from a hashed Android cache path', () => {
  const map = {
    '/uploads/image-abc123.jpg': cached,
    'https://food.example/uploads/image-abc123.jpg': cached,
  };
  assert.equal(originalUrlForCachedImage(cached, map), '/uploads/image-abc123.jpg');
});

test("an upload kept only by its full address comes back whole; the caller shortens this server's own", () => {
  const own = 'https://food.example/nutritrace/uploads/image-abc123.jpg';
  assert.equal(originalUrlForCachedImage(cached, { [own]: cached }), own);
  const server = 'https://food.example/nutritrace';
  assert.equal(keptImageAddress(cached, { restore: u => originalUrlForCachedImage(u, { [own]: cached }), server }), '/uploads/image-abc123.jpg');
  // A picture from CookTrace is not a path on this server.
  const ct = 'http://cooktrace.example:3003/uploads/1789000000000-abc.png';
  assert.equal(keptImageAddress(cached, { restore: u => originalUrlForCachedImage(u, { [ct]: cached }), server }), ct);
});

test("the offline copies keep a path-only key for this server's pictures only, and drop the one older versions wrote for another server's", () => {
  const src = readFileSync(new URL('../src/lib/image-cache.js', import.meta.url), 'utf8');
  assert.match(src, /const own = ownUploadPath\(imgUrl, serverUrl\);/);
  assert.match(src, /urlPairs\.push\(\{ relative: own, full: imgUrl \}\);/);
  assert.match(src, /if \(!usedPaths\.has\(path\) && imageMap\[path\] && imageMap\[path\] === imageMap\[full\]\) delete imageMap\[path\];/);
});

test('restores the full external URL instead of its pathname-only cache key', () => {
  const map = {
    '/images/products/front.en.400.jpg': cached,
    'https://images.openfoodfacts.org/images/products/front.en.400.jpg': cached,
  };
  assert.equal(
    originalUrlForCachedImage(cached, map),
    'https://images.openfoodfacts.org/images/products/front.en.400.jpg'
  );
});

test('unwraps a cached server proxy URL', () => {
  const source = 'https://images.example/photo.jpg';
  const map = {
    [`https://food.example/api/proxy?url=${encodeURIComponent(source)}`]: cached,
  };
  assert.equal(originalUrlForCachedImage(cached, map), source);
});

test('returns null for a local file absent from the cache map', () => {
  assert.equal(originalUrlForCachedImage(cached, {}), null);
});
