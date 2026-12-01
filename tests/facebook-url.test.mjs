import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directFacebookUrl, resolveFacebookUrl } from '../server/lib/facebook-url.js';

const watch = 'https://www.facebook.com/watch/?v=12345';

test('normalizes public video, Reel and mobile URLs and strips tracking fields', () => {
  assert.equal(directFacebookUrl('https://m.facebook.com/watch?v=12345&ref=share'), watch);
  assert.equal(directFacebookUrl('https://www.facebook.com/reel/12345?mibextid=abc'), watch);
  assert.equal(directFacebookUrl('https://facebook.com/cnerd/videos/hello/12345/'), 'https://www.facebook.com/cnerd/videos/hello/12345/');
});

test('follows only Facebook video share redirects', async () => {
  const visited = [];
  const request = async (url, options) => {
    visited.push(url);
    assert.equal(options.redirect, 'manual');
    const location = visited.length === 1 ? 'https://www.facebook.com/share/r/abc/' : '/reel/12345';
    return new Response(null, { status: 302, headers: { location } });
  };
  assert.equal(await resolveFacebookUrl('https://fb.watch/public/', request), watch);
  assert.equal(visited.length, 2);
  const offsite = async () => new Response(null, { status: 302, headers: { location: 'https://example.test/' } });
  assert.equal(await resolveFacebookUrl('https://fb.watch/public/', offsite), null);
  for (const url of ['https://facebook.com.example.test/watch?v=12345', 'https://user@facebook.com/watch?v=12345', 'https://facebook.com/l.php?u=https://example.test/', 'https://facebook.com/watch?v=abc']) {
    assert.equal(await resolveFacebookUrl(url, () => assert.fail('Unexpected request')), null);
  }
});
