/**
 * Tests for server.mjs — run with: node --test
 * (Uses the built-in node:test runner; no external deps.)
 *
 * These exercise handleRequest() and createSqliteCache() directly, with mock
 * req/res objects and an in-memory ':memory:' database — no real socket, no
 * real cache file, matching resolver-core.test.mjs's style.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

// Same throwaway-keypair pattern as resolver-core.test.mjs — resolver-core's
// public key is read lazily on first use, so it must be set before the first
// token verification inside handleRequest.
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
process.env.GP_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

const { createSqliteCache, handleRequest } = await import('./server.mjs');
const { _resetPublicKey } = await import('./resolver-core.mjs');
const { logQuery, sanitizeAlbumUrl } = await import('./log-query.mjs');
_resetPublicKey();

const b64url = (buf) =>
  buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

function makeToken(payload, ts = Math.floor(Date.now() / 1000)) {
  const sig = cryptoSign('sha256', Buffer.from(`${ts}\n${payload}`), {
    key: privateKey, dsaEncoding: 'ieee-p1363',
  });
  return `${ts}.${b64url(sig)}`;
}

// ── mock req/res ────────────────────────────────────────────────────────────

function mockReq({ method = 'GET', url, headers = {}, body = null, chunks = null }) {
  // EventEmitter-shaped so readBody()'s req.on('data'/'end'/'error') works for
  // POST routes (/v1/log) like a real http.IncomingMessage. readBody
  // registers 'data' before 'end', so firing each callback synchronously at
  // registration time (rather than modeling a real async stream) delivers
  // the whole body before 'end' resolves the read — no timing games needed.
  return {
    method, url, headers,
    destroy() {}, // readBody() calls this on an oversized body — no-op is enough for a mock
    on(event, cb) {
      if (event === 'data' && chunks) chunks.forEach(c => cb(c));
      else if (event === 'data' && body != null) cb(Buffer.from(body));
      if (event === 'end') cb();
      return this;
    },
  };
}

function mockRes() {
  const res = {
    statusCode: null,
    headers: null,
    body: null,
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(body) { res.body = body; },
  };
  return res;
}

const noCache = { get: async () => null, put: async () => {} };

// ── routing ─────────────────────────────────────────────────────────────────

test('handleRequest: /healthz → 200 with ok + commit', async () => {
  const req = mockReq({ url: '/healthz' });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, commit: 'unknown' });
});

test('handleRequest: /healthz reports GIT_SHA when set', async (t) => {
  process.env.GIT_SHA = 'abc123';
  t.after(() => { delete process.env.GIT_SHA; });
  const req = mockReq({ url: '/healthz' });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache });
  assert.deepEqual(JSON.parse(res.body), { ok: true, commit: 'abc123' });
});

test('handleRequest: /v1/album delegates to albumRequest with parsed params', async () => {
  const url = 'https://www.deezer.com/album/302127';
  const token = makeToken(url);
  const req = mockReq({
    url: `/v1/album?url=${encodeURIComponent(url)}`,
    headers: { 'x-gp-token': token, origin: 'https://groovepede.gregolsky.pl' },
  });
  const res = mockRes();
  const deezerAlbum = { title: 'Discovery', artist: { name: 'Daft Punk' }, cover_xl: 'https://cdn/x.jpg', release_date: '2001-03-07' };
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(deezerAlbum) });
  // albumRequest defaults fetchImpl to global fetch — stub it globally for this one call.
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await handleRequest(req, res, { cache: noCache });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).title, 'Discovery');
});

test('handleRequest: /v1/artist delegates to artistRequest with parsed params', async () => {
  const token = makeToken('artist:Bölzer|');
  const req = mockReq({
    url: `/v1/artist?name=${encodeURIComponent('Bölzer')}`,
    headers: { 'x-gp-token': token },
  });
  const res = mockRes();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [] }), body: null });
  try {
    await handleRequest(req, res, { cache: noCache });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { image: null, genres: [], related: [] });
});

test('handleRequest: /v1/tracks delegates to tracksRequest with parsed params', async () => {
  const token = makeToken('tracks:302127');
  const req = mockReq({
    url: '/v1/tracks?albumId=302127',
    headers: { 'x-gp-token': token },
  });
  const res = mockRes();
  const deezerAlbum = { tracks: { data: [{ track_position: 1, title: 'Airbag', duration: 284 }] } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(deezerAlbum), body: null });
  try {
    await handleRequest(req, res, { cache: noCache });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { tracks: [{ number: 1, name: 'Airbag', duration_ms: 284000 }] });
});

test('handleRequest: POST /v1/log delegates to logRequest and always answers 204', async () => {
  const token = makeToken('log');
  const body = JSON.stringify({ kind: 'tracklist-empty', msg: 'got 422', albumId: '302127' });
  const req = mockReq({
    method: 'POST', url: '/v1/log',
    headers: { 'x-gp-token': token },
    body,
  });
  const res = mockRes();
  const warnings = [];
  const logger = {
    child: () => logger,
    warn:  (fields, msg) => warnings.push({ fields, msg }),
    info:  () => {}, error: () => {}, debug: () => {},
  };
  await handleRequest(req, res, { cache: noCache, logger });
  assert.equal(res.statusCode, 204);
  assert.ok(warnings.some(w => w.msg === 'client-reported failure' && w.fields.albumId === '302127'));
});

test('handleRequest: POST /v1/log accepts the token via ?token= (sendBeacon can\'t set headers)', async () => {
  const token = makeToken('log');
  const req = mockReq({
    method: 'POST', url: `/v1/log?token=${encodeURIComponent(token)}`,
    body: JSON.stringify({ kind: 'x', msg: 'y' }),
  });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache });
  assert.equal(res.statusCode, 204);
});

test('handleRequest: POST /v1/log with a body over LOG_MAX_BODY_BYTES → 413, not passed to logRequest', async () => {
  const { LOG_MAX_BODY_BYTES } = await import('./resolver-core.mjs');
  const token = makeToken('log');
  const body = JSON.stringify({ kind: 'x', msg: 'A'.repeat(LOG_MAX_BODY_BYTES) });
  const req = mockReq({ method: 'POST', url: '/v1/log', headers: { 'x-gp-token': token }, body });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache });
  assert.equal(res.statusCode, 413);
});

test('handleRequest: every response is followed by exactly one "request" access-log line with method/path/status/ms', async () => {
  const lines = [];
  const logger = {
    child: () => logger,
    info:  (fields, msg) => lines.push({ fields, msg }),
    warn: () => {}, error: () => {}, debug: () => {},
  };
  const req = mockReq({ url: '/healthz' });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache, logger });
  const accessLines = lines.filter(l => l.msg === 'request');
  assert.equal(accessLines.length, 1);
  assert.equal(accessLines[0].fields.method, 'GET');
  assert.equal(accessLines[0].fields.path, '/healthz');
  assert.equal(accessLines[0].fields.status, 200);
  assert.equal(typeof accessLines[0].fields.ms, 'number');
});

test('handleRequest: the access log keeps the album URL (minus tracking ids) and never a token value', async () => {
  const lines = [];
  const logger = {
    child: () => logger,
    info:  (fields, msg) => lines.push({ fields, msg }),
    warn: () => {}, error: () => {}, debug: () => {},
  };
  const pasted = 'https://open.spotify.com/album/x?si=SHARER123&utm_source=copy-link';
  await handleRequest(mockReq({ url: `/v1/album?url=${encodeURIComponent(pasted)}`, headers: { 'x-gp-token': 'bad' } }), mockRes(), { cache: noCache, logger });
  await handleRequest(mockReq({ method: 'POST', url: '/v1/log?token=SECRET.TOKEN', body: '{}' }), mockRes(), { cache: noCache, logger });
  const [album, beacon] = lines.filter(l => l.msg === 'request').map(l => l.fields);
  assert.equal(album.path, '/v1/album');
  assert.deepEqual(album.query, { url: 'https://open.spotify.com/album/x' });
  assert.equal(beacon.path, '/v1/log');
  assert.deepEqual(beacon.query, { token: true });
  assert.doesNotMatch(JSON.stringify(lines), /SHARER123|SECRET|utm_source/);
});

test('logQuery: keeps the selected params only; undefined when there are none', () => {
  const q = (s) => logQuery(new URL(s, 'http://localhost'));
  assert.equal(q('/healthz'), undefined);
  assert.equal(q('/.env?debug=1'), undefined);
  assert.deepEqual(q('/v1/artist?name=Mg%C5%82a&albumId=deezer%3A1&extra=x'), { name: 'Mgła', albumId: 'deezer:1' });
  assert.equal(q(`/v1/artist?name=${'a'.repeat(500)}`).name.length, 201); // 200 chars + '…'
});

test('sanitizeAlbumUrl: drops share/tracking params and the fragment, keeps what identifies the album', () => {
  assert.equal(
    sanitizeAlbumUrl('https://music.youtube.com/playlist?list=OLAK5uy_abc&si=SHARER&feature=share'),
    'https://music.youtube.com/playlist?list=OLAK5uy_abc',
  );
  assert.equal(
    sanitizeAlbumUrl('https://music.apple.com/us/album/x/123?i=456&uo=4&UTM_Campaign=a#top'),
    'https://music.apple.com/us/album/x/123?i=456&uo=4',
  );
  assert.equal(sanitizeAlbumUrl('https://www.deezer.com/album/1?fbclid=F&sci=S&igsh=I'), 'https://www.deezer.com/album/1');
  assert.equal(sanitizeAlbumUrl('not a url'), 'not a url');
});

test('handleRequest: /v1/log decodes a multi-byte character split across body chunks', async () => {
  const warnings = [];
  const logger = { child: () => logger, warn: (f, m) => warnings.push({ f, m }), info: () => {}, error: () => {}, debug: () => {} };
  const bytes = Buffer.from(JSON.stringify({ kind: 'k', msg: 'Mgła' }));
  const cut = bytes.indexOf(Buffer.from('ł')) + 1; // inside the 2-byte 'ł'
  const req = mockReq({
    method: 'POST', url: '/v1/log',
    headers: { 'x-gp-token': makeToken('log') },
    chunks: [bytes.subarray(0, cut), bytes.subarray(cut)],
  });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache, logger });
  assert.equal(res.statusCode, 204);
  const reported = warnings.find(w => w.m === 'client-reported failure');
  assert.equal(reported.f.msg, 'Mgła');
});

test('handleRequest: a 404 is logged at warn', async () => {
  const warnings = [];
  const logger = { child: () => logger, warn: (f, m) => warnings.push({ f, m }), info: () => {}, error: () => {}, debug: () => {} };
  const req = mockReq({ url: '/nonexistent-path' });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache, logger });
  assert.equal(res.statusCode, 404);
  assert.ok(warnings.some(w => w.m === 'not found' && w.f.path === '/nonexistent-path'));
});

test('handleRequest: unknown path → 404 {"_error":"not found"}', async () => {
  const req = mockReq({ url: '/v1/does-not-exist' });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache });
  assert.equal(res.statusCode, 404);
  assert.equal(res.body, '{"_error":"not found"}');
});

test('handleRequest: root path also 404s', async () => {
  const req = mockReq({ url: '/' });
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache });
  assert.equal(res.statusCode, 404);
});

test('handleRequest: cache/fetch errors degrade gracefully, not a 500', async () => {
  // albumRequest itself catches both cache errors (non-fatal, logged) and
  // fetch errors (→ 503 {_error:'network'}) — this confirms the whole chain
  // degrades gracefully rather than reaching handleRequest's own catch-all.
  const throwingCache = { get: async () => { throw new Error('db is on fire'); }, put: async () => {} };
  const url = 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy';
  const req = mockReq({
    url: `/v1/album?url=${encodeURIComponent(url)}`,
    headers: { 'x-gp-token': makeToken(url) },
  });
  const res = mockRes();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('also on fire'); };
  try {
    await handleRequest(req, res, { cache: throwingCache });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(res.statusCode, 503);
  assert.deepEqual(JSON.parse(res.body), { _error: 'network' });
});

test('handleRequest: a malformed request URL is caught by the top-level handler → 500', async () => {
  // Nothing inside resolver-core runs for this case — `new URL(req.url, ...)`
  // throws before routing even happens, which is what handleRequest's own
  // try/catch exists to catch.
  const req = mockReq({ url: 'http://[::1' }); // unparseable — unterminated IPv6 literal
  const res = mockRes();
  await handleRequest(req, res, { cache: noCache });
  assert.equal(res.statusCode, 500);
  assert.equal(res.body, '{"_error":"internal"}');
});

// ── createSqliteCache ───────────────────────────────────────────────────────

test('createSqliteCache: put then get round-trips a value', async () => {
  const cache = createSqliteCache(':memory:');
  await cache.put('k1', { hello: 'world' }, 60);
  assert.deepEqual(await cache.get('k1'), { hello: 'world' });
  cache._close();
});

test('createSqliteCache: get on a missing key returns null', async () => {
  const cache = createSqliteCache(':memory:');
  assert.equal(await cache.get('nope'), null);
  cache._close();
});

test('createSqliteCache: an expired entry reads back as null (lazy expiry)', async () => {
  const cache = createSqliteCache(':memory:');
  await cache.put('k1', { hello: 'world' }, -1); // already expired
  assert.equal(await cache.get('k1'), null);
  cache._close();
});

test('createSqliteCache: sweep deletes expired rows', async () => {
  const cache = createSqliteCache(':memory:');
  await cache.put('expired', { a: 1 }, -1);
  await cache.put('fresh', { a: 2 }, 60);
  cache._sweepNow();
  assert.equal(await cache.get('expired'), null);
  assert.deepEqual(await cache.get('fresh'), { a: 2 });
  cache._close();
});

test('createSqliteCache: put overwrites an existing key (upsert)', async () => {
  const cache = createSqliteCache(':memory:');
  await cache.put('k1', { v: 1 }, 60);
  await cache.put('k1', { v: 2 }, 60);
  assert.deepEqual(await cache.get('k1'), { v: 2 });
  cache._close();
});

test('handleRequest: /v1/tags queues under the address nginx passes in X-Real-IP', async () => {
  const url = 'https://www.deezer.com/album/302127';
  const jobs = [];
  const res = mockRes();
  await handleRequest(
    mockReq({ url: `/v1/tags?url=${encodeURIComponent(url)}`, headers: { 'x-gp-token': makeToken(`tags:${url}`), 'x-real-ip': '192.0.2.7' } }),
    res,
    {
      cache: { get: async k => (k.startsWith('album:') ? { title: 'Discovery', artist: 'Daft Punk', year: 2001 } : null), put: async () => {} },
      tagQueue: { add: job => { jobs.push(job); return 'queued'; } },
    });
  assert.equal(res.statusCode, 202);
  assert.equal(jobs[0].ip, '192.0.2.7');
});

test('handleRequest: a path nginx and URL() read differently is a 404, so it cannot dodge nginx\'s per-route limits', async () => {
  for (const path of ['//v1/v1/tags', '//x/v1/tags', '/v1\\tags', '/v1/./tags', '/v1/x/../log']) {
    const res = mockRes();
    await handleRequest(mockReq({ url: `${path}?url=x`, headers: { 'x-real-ip': '192.0.2.7' } }), res, { cache: noCache });
    assert.equal(res.statusCode, 404, path);
  }
});
