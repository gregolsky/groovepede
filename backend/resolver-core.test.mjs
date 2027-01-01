/**
 * Tests for resolver-core.mjs — run with: node --test
 * (Uses the built-in node:test runner; no external deps.)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

// A throwaway ECDSA P-256 key pair; publish the public half via GP_PUBLIC_KEY
// BEFORE importing the module under test (the key is read lazily on first use).
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
process.env.GP_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

const core = await import('./resolver-core.mjs');
const {
  albumRequest, verifyTokenDetailed, normalizeUrl, corsHeaders, _resetPublicKey,
  tagsRequest, artistRequest, artistCacheKey, crossLinkDeezer, crossLinkApple, normalizeArtist, normalizeAlbumTitle, isBlankArtistImage, pickArtistImage,
  _resetSpotifyToken, SERVICE_HOSTS, EXTRACTORS, tracksRequest, logRequest, LOG_MAX_BODY_BYTES,
  PARTIAL_TTL_S, ARTIST_TTL_S, publicKeyStatus,
} = core;
_resetPublicKey(); // ensure the test key is the one loaded

const b64url = (buf) =>
  buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

function makeToken(url, ts = Math.floor(Date.now() / 1000)) {
  const sig = cryptoSign('sha256', Buffer.from(`${ts}\n${url}`), {
    key: privateKey, dsaEncoding: 'ieee-p1363',
  });
  return `${ts}.${b64url(sig)}`;
}

const SPOTIFY = 'https://open.spotify.com/album/0c0hlchA9Q66PcL7xlPPfp';

// ── verifyToken ─────────────────────────────────────────────────────────────

test('verifyToken: valid signed token passes', () => {
  assert.equal(verifyTokenDetailed(makeToken(SPOTIFY), SPOTIFY).ok, true);
});

test('verifyToken: expired timestamp is rejected', () => {
  const old = Math.floor(Date.now() / 1000) - 301; // just past the 300s window
  assert.equal(verifyTokenDetailed(makeToken(SPOTIFY, old), SPOTIFY).ok, false);
});

test('verifyToken: tampered signature is rejected', () => {
  const t = makeToken(SPOTIFY);
  const tampered = t.slice(0, -2) + (t.endsWith('AA') ? 'BB' : 'AA');
  assert.equal(verifyTokenDetailed(tampered, SPOTIFY).ok, false);
});

test('verifyToken: signature bound to a different url is rejected', () => {
  const other = 'https://open.spotify.com/album/DIFFERENTIDDIFFERENTID00';
  assert.equal(verifyTokenDetailed(makeToken(other), SPOTIFY).ok, false);
});

test('verifyToken: malformed token (no dot) is rejected', () => {
  assert.equal(verifyTokenDetailed('not-a-token', SPOTIFY).ok, false);
});

test('publicKeyStatus: ok / missing / invalid, so a misconfigured key is logged at startup', () => {
  // Every signed request 403s when the key isn't usable — server.mjs logs this
  // once at startup so it isn't only visible as a stream of 403s.
  const saved = process.env.GP_PUBLIC_KEY;
  try {
    _resetPublicKey();
    assert.equal(publicKeyStatus(), 'ok');
    delete process.env.GP_PUBLIC_KEY; _resetPublicKey();
    assert.equal(publicKeyStatus(), 'missing');
    process.env.GP_PUBLIC_KEY = 'bm90LWEta2V5'; _resetPublicKey();
    assert.equal(publicKeyStatus(), 'invalid');
  } finally {
    process.env.GP_PUBLIC_KEY = saved;
    _resetPublicKey();
  }
});

// ── Signed-payload contract with the frontend ───────────────────────────────
// The client signs a per-route string (frontend/src/js/infra/signed-payloads.js) and
// each route here rebuilds and verifies it. Signing over the frontend's OWN
// builder — not a copy of its format — means a change on either side fails
// here, instead of turning into a 403 on every request in production.

test('contract: a token signed over the frontend payload is accepted by every route', async () => {
  const { signedPayload } = await import('../frontend/src/js/infra/signed-payloads.js');
  const cacheHit = { get: async () => ({ cached: true }), put: async () => {} }; // no upstream fetch needed
  const ok = r => assert.notEqual(r.statusCode, 403, 'route rejected a frontend-signed token');

  ok(await albumRequest({ method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(signedPayload.album(SPOTIFY)), cache: cacheHit, fetchImpl: failFetch }));
  ok(await tracksRequest({ method: 'GET', origin: '', albumId: '302127',
    token: makeToken(signedPayload.tracks('302127')), cache: cacheHit, fetchImpl: failFetch }));
  ok(await artistRequest({ method: 'GET', origin: '', name: 'Bölzer', albumId: '302127',
    token: makeToken(signedPayload.artist('Bölzer', '302127')), cache: cacheHit, fetchImpl: failFetch }));
  ok(await artistRequest({ method: 'GET', origin: '', name: 'Bölzer', albumId: '',
    token: makeToken(signedPayload.artist('Bölzer', undefined)), cache: cacheHit, fetchImpl: failFetch }));
  ok(await logRequest({ method: 'POST', origin: '', body: '{}', token: makeToken(signedPayload.log()) }));
  ok(await tagsRequest({ method: 'GET', origin: '', url: SPOTIFY, ip: '', queue: { add: () => 'queued' },
    token: makeToken(signedPayload.tags(SPOTIFY)), cache: cacheHit, fetchImpl: failFetch }));
});

// ── normalizeUrl ────────────────────────────────────────────────────────────

test('normalizeUrl strips si and utm_* but keeps other params', () => {
  const got = normalizeUrl('https://open.spotify.com/album/abc?si=xyz&utm_source=share&x=1');
  assert.equal(got, 'https://open.spotify.com/album/abc?x=1');
});

// ── corsHeaders ─────────────────────────────────────────────────────────────

test('corsHeaders returns ACAO for an allowed origin', () => {
  const h = corsHeaders('https://groovepede.gregolsky.pl');
  assert.equal(h['access-control-allow-origin'], 'https://groovepede.gregolsky.pl');
});

test('corsHeaders returns {} for an unknown origin', () => {
  assert.deepEqual(corsHeaders('https://evil.example'), {});
});

// ── normalizeArtist / normalizeAlbumTitle ───────────────────────────────────

test('normalizeArtist folds diacritics, case and punctuation', () => {
  assert.equal(normalizeArtist('Bölzer'), 'bolzer');
  assert.equal(normalizeArtist('Zeal & Ardor'), 'zeal ardor');
});

test('normalizeArtist keeps non-Latin letters (they used to fold to "")', () => {
  assert.equal(normalizeArtist('Кино'), 'кино');
  assert.notEqual(normalizeArtist('宇多田ヒカル'), '');
  assert.notEqual(normalizeArtist('宇多田ヒカル'), normalizeArtist('Кино'));
  assert.equal(normalizeAlbumTitle('Группа крови (Remastered)'), 'группа крови');
});

test('cross-linking never matches a name that folds to nothing', async () => {
  // Every candidate also folds to '' — before the guard, '' === '' "matched".
  let fetched = false;
  const fetchImpl = async () => { fetched = true; return okText(JSON.stringify({
    data: [{ artist: { name: '???' }, title: '...', link: 'https://www.deezer.com/album/1' }],
    results: [{ artistName: '???', collectionName: '...', collectionViewUrl: 'https://music.apple.com/x/1' }],
  })); };
  assert.equal(await crossLinkDeezer('!!!', '!!!', fetchImpl), null);
  assert.equal(await crossLinkApple('!!!', '!!!', fetchImpl), null);
  assert.equal(fetched, false);
});

test('crossLinkDeezer retries as plain words when the field search misses, still matching strictly', async () => {
  const urls = [];
  const hit = (id, title, artist) => ({ id, title, artist: { name: artist }, link: `https://www.deezer.com/album/${id}` });
  const fetchImpl = plain => async url => {
    const q = new URL(url).searchParams.get('q');
    urls.push(q);
    return new Response(JSON.stringify({ data: q.startsWith('artist:') ? [] : plain }), { status: 200 });
  };
  assert.deepEqual(
    await crossLinkDeezer('Fernando Perdomo', 'Clouds 7', fetchImpl([hit(1, 'Clouds 6', 'Fernando Perdomo'), hit(2, 'Clouds 7', 'Fernando Perdomo')])),
    { url: 'https://www.deezer.com/album/2' });
  assert.deepEqual(urls, ['artist:"Fernando Perdomo" album:"Clouds 7"', 'Fernando Perdomo Clouds 7']);
  assert.equal(await crossLinkDeezer('Fernando Perdomo', 'Clouds 7', fetchImpl([hit(3, 'Clouds 7', 'Someone Else')])), null);
});

test('artistCacheKey: distinct per album and per non-Latin artist', () => {
  assert.notEqual(artistCacheKey('Кино', ''), artistCacheKey('宇多田ヒカル', ''));
  assert.notEqual(artistCacheKey('Mgła', '1'), artistCacheKey('Mgła', '2'));
  assert.notEqual(artistCacheKey('!!!', ''), artistCacheKey('???', ''));
  assert.equal(artistCacheKey('Bölzer', '7'), artistCacheKey('bolzer', '7'));
});

test('normalizeAlbumTitle strips edition/reissue qualifiers', () => {
  assert.equal(normalizeAlbumTitle('Dopethrone (Deluxe Edition)'), 'dopethrone');
  assert.equal(normalizeAlbumTitle('Nevermind - Remastered'), 'nevermind');
  assert.equal(normalizeAlbumTitle('OK Computer'), 'ok computer');
});

test('every SERVICE_HOSTS value has a matching EXTRACTORS entry (catches drift automatically)', () => {
  const services = new Set(SERVICE_HOSTS.values());
  assert.ok(services.size > 0);
  for (const service of services) {
    assert.equal(typeof EXTRACTORS[service], 'function', `no extractor registered for service "${service}"`);
  }
});

// ── albumRequest ────────────────────────────────────────────────────────────

const noCache = { get: async () => null, put: async () => {} };
const failFetch = () => { throw new Error('fetch should not be called'); };

const okText = (text) => ({ ok: true, status: 200, text: async () => text, body: null });
const noMatch = { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }), body: null };

// A minimal Spotify /embed/album/<id> page — the real one is a full Next.js
// document; only the __NEXT_DATA__ script tag is load-bearing here.
function spotifyEmbedPage({ title = 'Global Warming', artist = 'Pitbull', releaseDate = '2012-11-16' } = {}) {
  const blob = { props: { pageProps: { state: { data: { entity: {
    title, subtitle: artist, releaseDate,
    visualIdentity: { image: [
      { url: 'https://i.scdn.co/image/small.jpg', maxWidth: 300 },
      { url: 'https://i.scdn.co/image/big.jpg', maxWidth: 640 },
    ] },
  } } } } } };
  return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(blob)}</script></body></html>`;
}

test('albumRequest: OPTIONS preflight → 204 with CORS', async () => {
  const r = await albumRequest({
    method: 'OPTIONS', origin: 'https://groovepede.gregolsky.pl',
    url: SPOTIFY, token: '', cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers['access-control-allow-origin'], 'https://groovepede.gregolsky.pl');
});

test('albumRequest: missing/invalid token → 403', async () => {
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: '', cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 403);
  assert.deepEqual(r.body, { _error: 'forbidden' });
});

test('albumRequest: unsupported host → 400 (even with a valid token)', async () => {
  const bad = 'https://evil.example/album/1';
  const r = await albumRequest({
    method: 'GET', origin: '', url: bad,
    token: makeToken(bad), cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'unsupported url' });
});

test('albumRequest: Amazon Music and SoundCloud are not in the host allowlist', async () => {
  for (const bad of ['https://music.amazon.com/albums/B08XYZ1234', 'https://soundcloud.com/artist/sets/album']) {
    const r = await albumRequest({
      method: 'GET', origin: '', url: bad,
      token: makeToken(bad), cache: noCache, fetchImpl: failFetch,
    });
    assert.equal(r.statusCode, 400, bad);
  }
});

test('albumRequest: cache hit returns cached body, no upstream fetch', async () => {
  const cached = { id: 'spotify:abc', service: 'spotify', title: 'X', artist: 'Y', links: {} };
  const cache = { get: async () => cached, put: async () => { throw new Error('no put on hit'); } };
  const r = await albumRequest({
    method: 'GET', origin: 'https://groovepede.gregolsky.pl', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, cached);
});

test('albumRequest: cache miss extracts from Spotify embed, cross-links Deezer + Apple, caches', async () => {
  let putKey = null, putBody = null;
  const cache = { get: async () => null, put: async (k, b) => { putKey = k; putBody = b; } };
  const fetchImpl = async (url) => {
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage());
    if (url.includes('api.deezer.com/search/album')) {
      return okText(JSON.stringify({ data: [{ id: 302, title: 'Global Warming', link: 'https://www.deezer.com/album/302', artist: { name: 'Pitbull' } }] }));
    }
    if (url.includes('itunes.apple.com/search')) {
      return okText(JSON.stringify({ results: [{ artistName: 'Pitbull', collectionName: 'Global Warming', collectionViewUrl: 'https://music.apple.com/us/album/global-warming/999' }] }));
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: 'https://groovepede.gregolsky.pl', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'Global Warming');
  assert.equal(r.body.artist, 'Pitbull');
  assert.equal(r.body.year, '2012');
  assert.equal(r.body.cover, 'https://i.scdn.co/image/big.jpg'); // largest image wins
  assert.equal(r.body.id, 'spotify:0c0hlchA9Q66PcL7xlPPfp');
  assert.equal(r.body.links.spotify.url, SPOTIFY);
  assert.equal(r.body.links.spotify.nativeUri, 'spotify:album:0c0hlchA9Q66PcL7xlPPfp');
  assert.equal(r.body.links.deezer.url, 'https://www.deezer.com/album/302');
  assert.equal(r.body.links.apple.url, 'https://music.apple.com/us/album/global-warming/999');
  assert.equal(putKey, 'album:v3:' + normalizeUrl(SPOTIFY));
  assert.equal(putBody.title, 'Global Warming');
});

test('albumRequest: cross-linking is skipped for the source service itself', async () => {
  const DEEZER_URL = 'https://www.deezer.com/album/302127';
  let deezerSearchCalled = false;
  const fetchImpl = async (url) => {
    if (url.includes('api.deezer.com/album/302127')) {
      return okText(JSON.stringify({ title: 'Discovery', artist: { name: 'Daft Punk' }, cover_xl: 'https://cdn/cover.jpg', release_date: '2001-03-07', genres: { data: [{ name: 'Dance' }] } }));
    }
    if (url.includes('api.deezer.com/search/album')) { deezerSearchCalled = true; return noMatch; }
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: DEEZER_URL,
    token: makeToken(DEEZER_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'Discovery');
  assert.equal(r.body.tags[0], 'Dance');
  assert.equal(r.body.links.deezer.url, DEEZER_URL); // the source link, not a cross-link
  assert.equal(deezerSearchCalled, false); // never asked Deezer to cross-link to itself
});

test('albumRequest: cross-link rejects a real but wrong candidate — strict match, not "any result"', async () => {
  // Deezer/iTunes search is fuzzy and can return a plausible-looking but wrong
  // hit (different artist, or a same-named album by someone else). Only an
  // exact normalised artist+title match should be accepted — a non-empty but
  // wrong result set must behave the same as no match at all.
  const fetchImpl = async (url) => {
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage());
    if (url.includes('api.deezer.com/search/album')) {
      return okText(JSON.stringify({ data: [
        { id: 1, title: 'Global Warming', link: 'https://www.deezer.com/album/1', artist: { name: 'Some Other Artist' } },
      ] }));
    }
    if (url.includes('itunes.apple.com/search')) {
      return okText(JSON.stringify({ results: [
        { artistName: 'Pitbull', collectionName: 'A Completely Different Album', collectionViewUrl: 'https://music.apple.com/us/album/different/1' },
      ] }));
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.links.deezer, undefined);
  assert.equal(r.body.links.apple, undefined);
});

test('albumRequest: cross-linking failure is non-fatal — record still returns', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage());
    if (url.includes('api.deezer.com/search/album')) throw new Error('deezer is down');
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'Global Warming');
  assert.equal(r.body.links.deezer, undefined);
  assert.equal(r.body.links.apple, undefined);
});

test('albumRequest: caches with a short TTL when a cross-link job actually failed (not just found nothing)', async () => {
  let putTtl = null;
  const cache = { get: async () => null, put: async (k, b, ttl) => { putTtl = ttl; } };
  const fetchImpl = async (url) => {
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage());
    if (url.includes('api.deezer.com/search/album')) throw new Error('deezer is down');
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache, fetchImpl,
  });
  assert.equal(putTtl, core.PARTIAL_TTL_S);
});

test('albumRequest: caches with the full TTL when cross-linking simply found no match (no failure)', async () => {
  let putTtl = null;
  const cache = { get: async () => null, put: async (k, b, ttl) => { putTtl = ttl; } };
  const fetchImpl = async (url) => {
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage());
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache, fetchImpl,
  });
  assert.equal(putTtl, core.ALBUM_TTL_S);
});

test('albumRequest: cross-link query strips embedded quotes so the Deezer field syntax is not corrupted', async () => {
  const TIDAL_URL = 'https://tidal.com/album/88888888';
  // Artist name contains a literal quote — unstripped, this would break out
  // of the artist:"..." field early and corrupt the rest of the query.
  const html = `<html><head>
    <meta property="og:title" content='Guns N" Roses - Very Special Christmas'>
  </head></html>`;
  let deezerQueryUrl = null;
  const fetchImpl = async (url) => {
    if (url === TIDAL_URL) return okText(html);
    if (url.includes('api.deezer.com/search/album')) { deezerQueryUrl ??= url; return noMatch; }
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: TIDAL_URL,
    token: makeToken(TIDAL_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  const decodedQuery = decodeURIComponent(new URL(deezerQueryUrl).searchParams.get('q'));
  assert.equal(decodedQuery, 'artist:"Guns N Roses" album:"Very Special Christmas"');
});

test('albumRequest: cross-link prefers a real album over a same-named single/EP when both match', async () => {
  const DEEZER_URL = 'https://www.deezer.com/album/555';
  const fetchImpl = async (url) => {
    if (url.includes('api.deezer.com/album/555')) {
      return okText(JSON.stringify({ title: 'Reputation', artist: { name: 'Taylor Swift' }, release_date: '2017-11-10' }));
    }
    if (url.includes('itunes.apple.com/search')) {
      return okText(JSON.stringify({ results: [
        { artistName: 'Taylor Swift', collectionName: 'Reputation - Single', collectionViewUrl: 'https://music.apple.com/us/album/reputation-single/1' },
        { artistName: 'Taylor Swift', collectionName: 'Reputation', collectionViewUrl: 'https://music.apple.com/us/album/reputation/2' },
      ] }));
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: DEEZER_URL,
    token: makeToken(DEEZER_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.links.apple.url, 'https://music.apple.com/us/album/reputation/2');
});

// ── Spotify Client Credentials cross-linking ────────────────────────────────

test('crossLinkSpotify: no-ops (no fetch, no error) when SPOTIFY_CLIENT_ID/SECRET are unset', async () => {
  delete process.env.SPOTIFY_CLIENT_ID;
  delete process.env.SPOTIFY_CLIENT_SECRET;
  _resetSpotifyToken();
  const DEEZER_URL = 'https://www.deezer.com/album/302127';
  const fetchImpl = async (url) => {
    if (url.includes('api.deezer.com/album/302127')) {
      return okText(JSON.stringify({ title: 'Discovery', artist: { name: 'Daft Punk' }, release_date: '2001-03-07' }));
    }
    if (url.includes('itunes.apple.com/search')) return noMatch;
    if (url.includes('accounts.spotify.com') || url.includes('api.spotify.com')) {
      throw new Error('should never call Spotify when unconfigured: ' + url);
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: DEEZER_URL,
    token: makeToken(DEEZER_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.links.spotify, undefined);
});

test('crossLinkSpotify: a token response without access_token is a logged cross-link failure, and is not cached', async () => {
  // It used to be cached as `undefined` for an hour, which crossLinkSpotify
  // then read as "Spotify not configured": Spotify links silently stopped.
  process.env.SPOTIFY_CLIENT_ID = 'test-client-id';
  process.env.SPOTIFY_CLIENT_SECRET = 'test-client-secret';
  _resetSpotifyToken();
  const DEEZER_URL = 'https://www.deezer.com/album/302127';
  let mints = 0;
  const fetchImpl = async (url) => {
    if (url.includes('api.deezer.com/album/302127')) {
      return okText(JSON.stringify({ title: 'Discovery', artist: { name: 'Daft Punk' }, release_date: '2001-03-07' }));
    }
    if (url.includes('itunes.apple.com/search')) return noMatch;
    if (url.includes('accounts.spotify.com/api/token')) { mints++; return okText(JSON.stringify({ error: 'server_error' })); }
    throw new Error('unexpected fetch: ' + url);
  };
  const warnings = [];
  const logger = { warn: (f, m) => warnings.push({ f, m }), info() {}, error() {}, debug() {} };
  const req = () => albumRequest({
    method: 'GET', origin: '', url: DEEZER_URL, token: makeToken(DEEZER_URL), cache: noCache, fetchImpl, logger,
  });
  try {
    const r = await req();
    assert.equal(r.statusCode, 200); // cross-linking is best-effort; the album still resolves
    assert.ok(warnings.some(w => w.m === 'cross-link failed' && w.f.crossLink === 'spotify'),
      'the bad token response must be logged as a spotify cross-link failure');
    await req();
    assert.equal(mints, 2, 'a bad token response must not be cached');
  } finally {
    delete process.env.SPOTIFY_CLIENT_ID;
    delete process.env.SPOTIFY_CLIENT_SECRET;
    _resetSpotifyToken();
  }
});

test('crossLinkSpotify: mints a Client Credentials token and finds the album, caching the token across calls', async () => {
  process.env.SPOTIFY_CLIENT_ID = 'test-client-id';
  process.env.SPOTIFY_CLIENT_SECRET = 'test-client-secret';
  _resetSpotifyToken();
  const DEEZER_URL = 'https://www.deezer.com/album/302127';
  let tokenMints = 0;
  const fetchImpl = async (url, opts) => {
    if (url.includes('api.deezer.com/album/302127')) {
      return okText(JSON.stringify({ title: 'Discovery', artist: { name: 'Daft Punk' }, release_date: '2001-03-07' }));
    }
    if (url.includes('itunes.apple.com/search')) return noMatch;
    if (url.includes('accounts.spotify.com/api/token')) {
      tokenMints++;
      assert.equal(opts.method, 'POST');
      assert.match(opts.headers.Authorization, /^Basic /);
      return okText(JSON.stringify({ access_token: 'app-token-abc', expires_in: 3600 }));
    }
    if (url.includes('api.spotify.com/v1/search')) {
      assert.equal(opts.headers.Authorization, 'Bearer app-token-abc');
      return okText(JSON.stringify({ albums: { items: [
        { name: 'Discovery', album_type: 'album', id: '2noRn2Aes5aoNVsU6iWThc',
          artists: [{ name: 'Daft Punk' }], external_urls: { spotify: 'https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc' } },
      ] } }));
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: DEEZER_URL,
    token: makeToken(DEEZER_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.links.spotify.url, 'https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc');
  assert.equal(r.body.links.spotify.nativeUri, 'spotify:album:2noRn2Aes5aoNVsU6iWThc');
  assert.equal(tokenMints, 1);

  // A second request should reuse the cached in-memory token, not re-mint.
  const r2 = await albumRequest({
    method: 'GET', origin: '', url: 'https://www.deezer.com/album/999999999',
    token: makeToken('https://www.deezer.com/album/999999999'), cache: noCache,
    fetchImpl: async (url, opts) => {
      if (url.includes('api.deezer.com/album/999999999')) {
        return okText(JSON.stringify({ title: 'Homework', artist: { name: 'Daft Punk' }, release_date: '1997-01-20' }));
      }
      if (url.includes('itunes.apple.com/search')) return noMatch;
      if (url.includes('api.spotify.com/v1/search')) {
        assert.equal(opts.headers.Authorization, 'Bearer app-token-abc');
        return okText(JSON.stringify({ albums: { items: [] } }));
      }
      if (url.includes('accounts.spotify.com')) throw new Error('should reuse cached token, not re-mint');
      throw new Error('unexpected fetch: ' + url);
    },
  });
  assert.equal(r2.statusCode, 200);
  assert.equal(tokenMints, 1);

  delete process.env.SPOTIFY_CLIENT_ID;
  delete process.env.SPOTIFY_CLIENT_SECRET;
  _resetSpotifyToken();
});

test('albumRequest: extraction failure (fetched fine, no album found) → 400 garbage, non-retryable, logged', async () => {
  const fetchImpl = async () => okText('<html><body>not an album page</body></html>');
  const warnings = [];
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache: noCache, fetchImpl,
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'extraction-failed' });
  // Previously silent — this is the "album added" failure a share/paste hits
  // when the input just isn't an album; must show up in the logs.
  assert.ok(warnings.some(([, msg]) => /no album/i.test(msg)), 'expected a warn log for the failed extraction');
});

test('albumRequest: upstream 5xx is passed through as a retryable error', async () => {
  const fetchImpl = async () => ({ ok: false, status: 503, text: async () => '' });
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.body, { _error: 503 });
});

test('albumRequest: upstream 429 is passed through as a retryable error', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, text: async () => '' });
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 429);
  assert.deepEqual(r.body, { _error: 429 });
});

test('albumRequest: upstream 404 is remapped to our own 400 (not passed through raw, so it never trips the 404 ban jail), and logged', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, text: async () => '' });
  const warnings = [];
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache: noCache, fetchImpl,
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'not-found' });
  assert.ok(warnings.some(([, msg]) => /upstream fetch failed/i.test(msg)));
});

test('albumRequest: upstream network error → 503 network', async () => {
  const fetchImpl = async () => { throw new Error('ECONNRESET'); };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SPOTIFY,
    token: makeToken(SPOTIFY), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.body, { _error: 'network' });
});

// ── Spotify short links (spotify.link / spotify.app.link) ──────────────────
// Spotify's mobile-app "Share" sheet hands out these short codes instead of an
// open.spotify.com URL — extractSpotify must follow the redirect before it can
// extract anything.

const redirectTo = (location, status = 307) => ({
  ok: false, status,
  headers: { get: (h) => (h.toLowerCase() === 'location' ? location : null) },
  text: async () => '',
});
// resolveRedirect's terminal hop: the response that tells it "no further
// redirect" — a real GET (redirect: 'manual') against the final URL.
const okFinal = () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '' });

test('albumRequest: Spotify short link redirecting to an album is extracted and canonicalised', async () => {
  const SHORT = 'https://spotify.link/aBcD1234';
  const fetchImpl = async (url, opts) => {
    if (url === SHORT) {
      assert.equal(opts.redirect, 'manual');
      return redirectTo('https://open.spotify.com/album/0c0hlchA9Q66PcL7xlPPfp');
    }
    // resolveRedirect's terminal check against the redirect target itself —
    // a plain 200, no further Location header.
    if (url === 'https://open.spotify.com/album/0c0hlchA9Q66PcL7xlPPfp') return okFinal();
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage());
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'Global Warming');
  // The opaque short code is never stored — the real album page is.
  assert.equal(r.body.links.spotify.url, 'https://open.spotify.com/album/0c0hlchA9Q66PcL7xlPPfp');
  assert.equal(r.body.links.spotify.nativeUri, 'spotify:album:0c0hlchA9Q66PcL7xlPPfp');
});

test('albumRequest: Spotify short link redirecting to a non-album page (track/artist/playlist) → 400 garbage, logged', async () => {
  const SHORT = 'https://spotify.link/aBcD1234';
  const fetchImpl = async (url) => {
    if (url === SHORT) return redirectTo('https://open.spotify.com/track/xyz');
    if (url === 'https://open.spotify.com/track/xyz') return okFinal();
    throw new Error('unexpected fetch: ' + url);
  };
  const warnings = [];
  const r = await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'extraction-failed' });
  assert.ok(warnings.some(([, msg]) => /no album/i.test(msg)));
});

test('albumRequest: Spotify short link with too many redirect hops → 400 garbage (not endlessly retried), logged', async () => {
  const SHORT = 'https://spotify.link/loop0';
  const fetchImpl = async (url) => {
    const n = Number(url.match(/loop(\d+)/)?.[1] ?? 0);
    return redirectTo(`https://spotify.link/loop${n + 1}`);
  };
  const warnings = [];
  const r = await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
    logger: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(r.statusCode, 400);
  // Goes through the generic "permanent upstream failure" path (like a raw
  // 404 does), not the "fetched fine but nothing there" path — the redirect
  // chain itself never resolved to anything fetchable.
  assert.deepEqual(r.body, { _error: 'not-found' });
  assert.ok(warnings.some(([, msg]) => /upstream fetch failed/i.test(msg)));
});

test('albumRequest: Spotify short link — network failure while resolving the redirect is retryable', async () => {
  const SHORT = 'https://spotify.link/aBcD1234';
  const fetchImpl = async () => { throw new Error('ECONNRESET'); };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.body, { _error: 'network' });
});

test('albumRequest: spotify.app.link is also recognised as a Spotify short link', async () => {
  const SHORT = 'https://spotify.app.link/aBcD1234';
  const fetchImpl = async (url) => {
    if (url === SHORT) return redirectTo('https://open.spotify.com/album/0c0hlchA9Q66PcL7xlPPfp');
    if (url === 'https://open.spotify.com/album/0c0hlchA9Q66PcL7xlPPfp') return okFinal();
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage());
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.links.spotify.url, 'https://open.spotify.com/album/0c0hlchA9Q66PcL7xlPPfp');
});

test('albumRequest: Spotify short link redirecting to a non-http(s) scheme is rejected without fetching it', async () => {
  const SHORT = 'https://spotify.link/aBcD1234';
  const fetchImpl = async (url) => {
    if (url === SHORT) return redirectTo('javascript:alert(1)');
    throw new Error('should never fetch a non-http(s) redirect target: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'not-found' });
});

for (const target of [
  'http://192.168.60.60:8123/',
  'http://127.0.0.11/',
  'http://resolver:8787/healthz',
  'https://evil.example/album/abc',
  'https://open.spotify.com.evil.example/album/abc',
]) {
  test(`albumRequest: Spotify short link redirecting off Spotify is never fetched (${target})`, async () => {
    const SHORT = 'https://spotify.link/aBcD1234';
    const fetchImpl = async (url) => {
      if (url === SHORT) return redirectTo(target);
      throw new Error('should never fetch a redirect target off Spotify: ' + url);
    };
    const r = await albumRequest({
      method: 'GET', origin: '', url: SHORT,
      token: makeToken(SHORT), cache: noCache, fetchImpl,
    });
    assert.equal(r.statusCode, 400);
    assert.deepEqual(r.body, { _error: 'extraction-failed' });
  });
}

test('albumRequest: Spotify short link — every redirect hop shares one AbortSignal (one budget, not one per hop)', async () => {
  const SHORT = 'https://spotify.link/hop0';
  const signals = [];
  const fetchImpl = async (url, opts) => {
    signals.push(opts.signal);
    const n = Number(url.match(/hop(\d+)/)?.[1] ?? 0);
    if (n < 2) return redirectTo(`https://spotify.link/hop${n + 1}`);
    return okFinal(); // terminal hop — host doesn't matter for this test
  };
  await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
  });
  assert.ok(signals.length >= 3, 'expected at least 3 hops recorded');
  assert.ok(signals.every(s => s === signals[0]),
    'every hop must share the same AbortSignal, not a fresh one per hop');
});

test('albumRequest: open.spotify.com/s/<code> is a third short-link shape (same host, path-based, relative redirect)', async () => {
  // Confirmed live: https://open.spotify.com/s/kpXKvHx -> 302 with a
  // RELATIVE Location ("/album/<id>?si=...&utm_source=native-share-menu"),
  // not an absolute URL like spotify.link uses.
  const SHORT = 'https://open.spotify.com/s/kpXKvHx';
  const fetchImpl = async (url) => {
    if (url === SHORT) return redirectTo('/album/3dgWhwqZHz4KSUX586c3U4?si=abc&utm_source=native-share-menu');
    if (url === 'https://open.spotify.com/album/3dgWhwqZHz4KSUX586c3U4?si=abc&utm_source=native-share-menu') return okFinal();
    if (url.includes('open.spotify.com/embed/')) return okText(spotifyEmbedPage({ title: 'Aeropsia', artist: 'Steve Hauschildt' }));
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: SHORT,
    token: makeToken(SHORT), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'Aeropsia');
  assert.equal(r.body.artist, 'Steve Hauschildt');
  // The transient /s/ code is never stored — the real album page is.
  assert.equal(r.body.links.spotify.url, 'https://open.spotify.com/album/3dgWhwqZHz4KSUX586c3U4');
  assert.equal(r.body.links.spotify.nativeUri, 'spotify:album:3dgWhwqZHz4KSUX586c3U4');
});

// ── Per-service extraction (through albumRequest) ───────────────────────────

test('albumRequest: Apple — extracts via iTunes lookup, upscales artwork, keeps the genre', async () => {
  const APPLE_URL = 'https://music.apple.com/us/album/ok-computer/1097861328';
  const fetchImpl = async (url) => {
    if (url.includes('itunes.apple.com/lookup')) {
      return okText(JSON.stringify({ results: [{
        wrapperType: 'collection', collectionType: 'Album', collectionId: 1097861328,
        artistName: 'Radiohead', collectionName: 'OK Computer',
        artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/abc/100x100bb.jpg',
        releaseDate: '1997-05-21T00:00:00Z', primaryGenreName: 'Alternative',
      }] }));
    }
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: APPLE_URL,
    token: makeToken(APPLE_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'OK Computer');
  assert.equal(r.body.artist, 'Radiohead');
  assert.equal(r.body.year, '1997');
  assert.equal(r.body.cover, 'https://is1-ssl.mzstatic.com/image/thumb/abc/600x600bb.jpg');
  assert.deepEqual(r.body.tags, ['Alternative']);
  assert.equal(r.body.id, 'apple:1097861328');
});

// An album sold only in one storefront is missing from iTunes' default US
// lookup, but a local store localizes names, so the default always goes first.
const appleAlbum = {
  wrapperType: 'collection', collectionType: 'Album', collectionId: 1443365219,
  artistName: 'Maryla Rodowicz', collectionName: 'Buty 2 1/2',
};
const appleLookups = (inDefaultStore) => {
  const countries = [];
  const fetchImpl = async (url) => {
    if (url.includes('itunes.apple.com/lookup')) {
      const country = new URL(url).searchParams.get('country');
      countries.push(country);
      return okText(JSON.stringify({ results: country || inDefaultStore ? [appleAlbum] : [] }));
    }
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  return { countries, fetchImpl };
};
const requestApple = (url, fetchImpl) => albumRequest({
  method: 'GET', origin: '', url, token: makeToken(url), cache: noCache, fetchImpl,
});

for (const segment of ['pl', 'PL']) {
  test(`albumRequest: Apple — album missing from the default store falls back to /${segment}/`, async () => {
    const { countries, fetchImpl } = appleLookups(false);
    const r = await requestApple(`https://music.apple.com/${segment}/album/buty-2-1-2/1443365219`, fetchImpl);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(countries, [null, 'pl']);
  });
}

test('albumRequest: Apple — album in the default store never asks the local one', async () => {
  const { countries, fetchImpl } = appleLookups(true);
  const r = await requestApple('https://music.apple.com/jp/album/x/1443365219', fetchImpl);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(countries, [null]);
});

test('albumRequest: Apple — link with no storefront only asks the default store', async () => {
  const { countries, fetchImpl } = appleLookups(false);
  const r = await requestApple('https://music.apple.com/album/x/1443365219', fetchImpl);
  assert.equal(r.statusCode, 400);
  assert.deepEqual(countries, [null]);
});

test('albumRequest: Apple — numeric album title picks the LAST numeric path segment as the id', async () => {
  // "/album/1984/1440833608" — a numerically-titled album. The id must be
  // 1440833608 (the last segment), not 1984 (the title, which happens to
  // also be numeric).
  const APPLE_URL = 'https://music.apple.com/us/album/1984/1440833608';
  const fetchImpl = async (url) => {
    if (url.includes('itunes.apple.com/lookup')) {
      assert.match(url, /id=1440833608/);
      return okText(JSON.stringify({ results: [{
        wrapperType: 'collection', collectionType: 'Album', collectionId: 1440833608,
        artistName: 'David Bowie', collectionName: '1984',
      }] }));
    }
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: APPLE_URL,
    token: makeToken(APPLE_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, '1984');
  assert.equal(r.body.id, 'apple:1440833608');
});

test('albumRequest: Apple — rejects a lookup result whose collectionId does not match the requested id', async () => {
  const APPLE_URL = 'https://music.apple.com/us/album/some-album/123456';
  const fetchImpl = async (url) => {
    if (url.includes('itunes.apple.com/lookup')) {
      // iTunes /lookup can return unrelated results for a stale/bad id.
      return okText(JSON.stringify({ results: [{
        wrapperType: 'collection', collectionType: 'Album', collectionId: 999999,
        artistName: 'Someone Else', collectionName: 'Unrelated Album',
      }] }));
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: APPLE_URL,
    token: makeToken(APPLE_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 400);
});

test('albumRequest: Tidal — extracts artist/title from og:title, splitting on the first " - "', async () => {
  const TIDAL_URL = 'https://tidal.com/album/77640617';
  const html = `<html><head>
    <meta property="og:title" content="U2 - Achtung Baby">
    <meta property="og:image" content="https://resources.tidal.com/images/cover.jpg">
  </head></html>`;
  const fetchImpl = async (url) => {
    if (url === TIDAL_URL) return okText(html);
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: TIDAL_URL,
    token: makeToken(TIDAL_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.artist, 'U2');
  assert.equal(r.body.title, 'Achtung Baby');
  assert.equal(r.body.cover, 'https://resources.tidal.com/images/cover.jpg');
  assert.equal(r.body.id, 'tidal:77640617');
});

test('albumRequest: Tidal — og:title survives an unescaped apostrophe in the content attribute', async () => {
  // A naive [^"']* content regex truncates at the apostrophe inside "N'".
  const TIDAL_URL = 'https://tidal.com/album/11111111';
  const html = `<html><head>
    <meta property="og:title" content="Guns N' Roses - Appetite for Destruction">
    <meta property="og:image" content="https://resources.tidal.com/images/cover2.jpg">
  </head></html>`;
  const fetchImpl = async (url) => {
    if (url === TIDAL_URL) return okText(html);
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: TIDAL_URL,
    token: makeToken(TIDAL_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.artist, "Guns N' Roses");
  assert.equal(r.body.title, 'Appetite for Destruction');
});

test('albumRequest: YouTube — extracts via oEmbed, strips the " - Topic" channel suffix', async () => {
  const YT_URL = 'https://music.youtube.com/playlist?list=OLAK5uy_abc123';
  const fetchImpl = async (url) => {
    if (url.includes('youtube.com/oembed')) {
      return okText(JSON.stringify({ title: 'Global Warming', author_name: 'Pitbull - Topic', thumbnail_url: 'https://i.ytimg.com/thumb.jpg' }));
    }
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: YT_URL,
    token: makeToken(YT_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'Global Warming');
  assert.equal(r.body.artist, 'Pitbull');
  assert.equal(r.body.id, 'youtube:OLAK5uy_abc123');
});

test('albumRequest: Pandora — splits og:title on "<Title> by <Artist>"', async () => {
  const PANDORA_URL = 'https://www.pandora.com/artist/daft-punk/discovery/AL123';
  const html = `<meta property="og:title" content="Discovery by Daft Punk">`;
  const fetchImpl = async (url) => {
    if (url === PANDORA_URL) return okText(html);
    if (url.includes('api.deezer.com/search/album')) return noMatch;
    if (url.includes('itunes.apple.com/search')) return noMatch;
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: PANDORA_URL,
    token: makeToken(PANDORA_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.title, 'Discovery');
  assert.equal(r.body.artist, 'Daft Punk');
});

test('albumRequest: Deezer extraction errors when the API returns an error body (not a real album)', async () => {
  const DEEZER_URL = 'https://www.deezer.com/album/999999999';
  const fetchImpl = async (url) => {
    if (url.includes('api.deezer.com/album/999999999')) return okText(JSON.stringify({ error: { message: 'no data' } }));
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: DEEZER_URL,
    token: makeToken(DEEZER_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 400);
});

test('albumRequest: Deezer quota-exceeded (error.code 4) is retryable, not a permanent 400', async () => {
  const DEEZER_URL = 'https://www.deezer.com/album/1234';
  const fetchImpl = async (url) => {
    if (url.includes('api.deezer.com/album/1234')) {
      return okText(JSON.stringify({ error: { code: 4, message: 'Quota limit exceeded' } }));
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const r = await albumRequest({
    method: 'GET', origin: '', url: DEEZER_URL,
    token: makeToken(DEEZER_URL), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 429);
  assert.deepEqual(r.body, { _error: 429 });
});

// ── Artist images ───────────────────────────────────────────────────────────

const PIC = 'https://cdn-images.dzcdn.net/images/artist/09bbbb9b4f4cab65db1e69a7d4005aec/1000x1000-000000-80-0-0.jpg';

test('isBlankArtistImage: both Deezer placeholder forms are treated as absent', () => {
  // Empty id segment, and the MD5 of the empty string — both observed live.
  assert.equal(isBlankArtistImage('https://cdn-images.dzcdn.net/images/artist//1000x1000.jpg'), true);
  assert.equal(isBlankArtistImage('https://cdn-images.dzcdn.net/images/artist/d41d8cd98f00b204e9800998ecf8427e/500x500.jpg'), true);
  assert.equal(isBlankArtistImage(''), true);
  assert.equal(isBlankArtistImage(null), true);
  assert.equal(isBlankArtistImage(PIC), false);
});

test('pickArtistImage: exact normalised name match wins', () => {
  const got = pickArtistImage([{ name: 'Bölzer', picture_xl: PIC }], 'Bolzer');
  assert.equal(got, PIC);
});

test('pickArtistImage: rejects a near-miss rather than showing the wrong artist', () => {
  // Deezer's real top hit for "Black Limbo" is "Black Bomb A".
  const got = pickArtistImage([{ name: 'Black Bomb A', picture_xl: PIC }], 'Black Limbo');
  assert.equal(got, null);
});

test('pickArtistImage: match with only a placeholder image → null', () => {
  const blank = 'https://cdn-images.dzcdn.net/images/artist//1000x1000.jpg';
  const got = pickArtistImage([{ name: 'Betwixt The Stars', picture_xl: blank }], 'Betwixt The Stars');
  assert.equal(got, null);
});

const artistToken = (name, albumId = '') => makeToken(`artist:${name}|${albumId}`);

test('artistRequest: missing/invalid token → 403', async () => {
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Bölzer', albumId: '',
    token: '', cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 403);
});

test('artistRequest: token bound to a different artist is rejected', async () => {
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Bölzer', albumId: '',
    token: artistToken('Someone Else'), cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 403);
});

test('artistRequest: non-numeric albumId → 400 (never reaches the URL path)', async () => {
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Bölzer', albumId: '../../evil',
    token: artistToken('Bölzer', '../../evil'), cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'bad albumId' });
});

test('artistRequest: albumId path is exact — no search call is made', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/related')) return okText(JSON.stringify({ data: [] }));
    return okText(JSON.stringify({ artist: { id: 7, picture_xl: PIC } }));
  };
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Witch Club Satan', albumId: '542142182',
    token: artistToken('Witch Club Satan', '542142182'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { image: PIC, genres: [], related: [] }); // response has no genres field — defaults to []
  assert.equal(calls.length, 2);
  assert.match(calls[0], /\/album\/542142182$/);
  assert.match(calls[1], /\/artist\/7\/related\?limit=6$/);
});

test('artistRequest: returns genres from the same Deezer album response used for the image', async () => {
  const fetchImpl = async () => okText(JSON.stringify(
    { artist: { picture_xl: PIC }, genres: { data: [{ name: 'Rock' }, { name: 'Alternative' }] } }
  ));
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Radiohead', albumId: '302127',
    token: artistToken('Radiohead', '302127'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { image: PIC, genres: ['Rock', 'Alternative'], related: [] });
});

test('artistRequest: falls back to strict search when the album lookup yields nothing (Stage 2 has no genres)', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/album/')) return okText(JSON.stringify({ artist: {} }));
    return okText(JSON.stringify({ data: [{ name: 'Hamulec', picture_xl: PIC }] }));
  };
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Hamulec', albumId: '1',
    token: artistToken('Hamulec', '1'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { image: PIC, genres: [], related: [] });
  assert.equal(calls.length, 2);
});

test('artistRequest: no match → image null, and the negative is cached (with empty genres)', async () => {
  let putKey = null, putBody = null;
  const cache = { get: async () => null, put: async (k, b) => { putKey = k; putBody = b; } };
  const fetchImpl = async () => okText(JSON.stringify({ data: [{ name: 'Black Bomb A', picture_xl: PIC }] }));
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Black Limbo', albumId: '',
    token: artistToken('Black Limbo'), cache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { image: null, genres: [], related: [] });
  assert.equal(putKey, 'artist:v3:black limbo|');
  assert.deepEqual(putBody, { image: null, genres: [], related: [] });
});

test('artistRequest: related artists come from the matched Deezer artist id', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/related')) return okText(JSON.stringify({ data: [
      { id: 664, name: 'Jeff Buckley' }, { name: 'no id' }, { id: 5, name: '' }, { id: 9, name: 'Muse' },
    ] }));
    return okText(JSON.stringify({ data: [{ id: 399, name: 'Radiohead', picture_xl: PIC }] }));
  };
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Radiohead', albumId: '',
    token: artistToken('Radiohead'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.related, [
    { name: 'Jeff Buckley', url: 'https://www.deezer.com/artist/664' },
    { name: 'Muse', url: 'https://www.deezer.com/artist/9' },
  ]);
  assert.match(calls[1], /\/artist\/399\/related/);
});

test('artistRequest: a failed related lookup still returns the image, cached only briefly so it is retried', async () => {
  let putTtl = null;
  const cache = { get: async () => null, put: async (k, b, ttl) => { putTtl = ttl; } };
  const fetchImpl = async (url) => {
    if (url.includes('/related')) throw new Error('boom');
    return okText(JSON.stringify({ artist: { id: 7, picture_xl: PIC } }));
  };
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'X', albumId: '1',
    token: artistToken('X', '1'), cache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { image: PIC, genres: [], related: [] });
  assert.equal(putTtl, PARTIAL_TTL_S);
});

test('artistRequest: a successful lookup is cached for the full artist TTL', async () => {
  let putTtl = null;
  const cache = { get: async () => null, put: async (k, b, ttl) => { putTtl = ttl; } };
  const fetchImpl = async (url) => okText(JSON.stringify(url.includes('/related') ? { data: [] } : { artist: { id: 7, picture_xl: PIC } }));
  await artistRequest({
    method: 'GET', origin: '', name: 'X', albumId: '1',
    token: artistToken('X', '1'), cache, fetchImpl,
  });
  assert.equal(putTtl, ARTIST_TTL_S);
});

test('artistRequest: takes the related-artists id from the album when the album has no photo', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/related')) return okText(JSON.stringify({ data: [] }));
    if (url.includes('/album/')) return okText(JSON.stringify({ artist: { id: 7 } }));
    return okText(JSON.stringify({ data: [{ id: 99, name: 'X', picture_xl: PIC }] }));
  };
  await artistRequest({
    method: 'GET', origin: '', name: 'X', albumId: '1',
    token: artistToken('X', '1'), cache: noCache, fetchImpl,
  });
  assert.match(calls[2], /\/artist\/7\/related/);
});

// ── Tracklists ──────────────────────────────────────────────────────────────

const tracksToken = (albumId) => makeToken(`tracks:${albumId}`);

test('tracksRequest: missing/invalid token → 403', async () => {
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: '', cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 403);
});

test('tracksRequest: token bound to a different albumId is rejected', async () => {
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('999'), cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 403);
});

test('tracksRequest: non-numeric albumId → 400 (never reaches the URL path)', async () => {
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '../../evil',
    token: tracksToken('../../evil'), cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'bad albumId' });
});

test('tracksRequest: cache hit → no upstream fetch at all', async () => {
  const cached = { tracks: [{ number: 1, name: 'Airbag', duration_ms: 284000 }] };
  const cache = { get: async () => cached, put: async () => { throw new Error('should not put on a hit'); } };
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, cached);
});

test('tracksRequest: cache miss → fetches Deezer, maps duration seconds→ms, and caches the result', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return okText(JSON.stringify({ tracks: { data: [
      { track_position: 1, title: 'Airbag', duration: 284 },
      { track_position: 2, title: 'Paranoid Android', duration: 383 },
    ] } }));
  };
  let putKey = null, putBody = null, putTtl = null;
  const cache = { get: async () => null, put: async (k, b, ttl) => { putKey = k; putBody = b; putTtl = ttl; } };
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { tracks: [
    { number: 1, name: 'Airbag', duration_ms: 284000 },
    { number: 2, name: 'Paranoid Android', duration_ms: 383000 },
  ] });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/album\/302127$/);
  assert.equal(putKey, 'tracks:302127');
  assert.deepEqual(putBody, r.body);
  assert.equal(putTtl, 60 * 60 * 24 * 30);
});

test('tracksRequest: Deezer quota-exceeded envelope (HTTP-200, error.code 4) → retryable 429', async () => {
  const fetchImpl = async () => okText(JSON.stringify({ error: { code: 4, message: 'Quota limit exceeded' } }));
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 429);
  assert.deepEqual(r.body, { _error: 429 });
});

test('tracksRequest: unknown album (Deezer error envelope, non-quota) → 400 not-found', async () => {
  const fetchImpl = async () => okText(JSON.stringify({ error: { code: 800, message: 'no data' } }));
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '999999999',
    token: tracksToken('999999999'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'not-found' });
});

test('tracksRequest: upstream 404 is remapped to our own 400 (never trips the ban jail)', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, text: async () => '' });
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'not-found' });
});

test('tracksRequest: upstream 429 is passed through as a retryable error', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, text: async () => '' });
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 429);
  assert.deepEqual(r.body, { _error: 429 });
});

test('tracksRequest: upstream network error → 503 network', async () => {
  const fetchImpl = async () => { throw new Error('ECONNRESET'); };
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 503);
  assert.deepEqual(r.body, { _error: 'network' });
});

test('tracksRequest: album with no tracks field → empty tracks array, not an error', async () => {
  const fetchImpl = async () => okText(JSON.stringify({ title: 'Some Album' }));
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache: noCache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { tracks: [] });
});

test('tracksRequest: an empty tracklist is cached with a short negative TTL, not the full 30 days', async () => {
  // A bad/partial Deezer response used to poison the cache for TRACKS_TTL_S
  // (30 days) with no way to retry short of the entry expiring — this
  // mirrors albumRequest's own PARTIAL_TTL_S treatment of a partial result.
  const fetchImpl = async () => okText(JSON.stringify({ title: 'Some Album' }));
  let putTtl = null;
  const cache = { get: async () => null, put: async (k, b, ttl) => { putTtl = ttl; } };
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache, fetchImpl,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { tracks: [] });
  assert.equal(putTtl, PARTIAL_TTL_S);
});

// A fake streamed Response.body — matches readLimitedText's streaming branch
// (getReader/read/cancel) so MAX_RESPONSE_BYTES truncation is actually
// exercised, unlike okText()'s res.text() path which returns the full body
// unconditionally regardless of size.
function streamedBody(text, chunkBytes = 64 * 1024) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return {
    getReader() {
      return {
        async read() {
          if (offset >= bytes.length) return { done: true, value: undefined };
          const value = bytes.subarray(offset, offset + chunkBytes);
          offset += chunkBytes;
          return { done: false, value };
        },
        cancel: async () => {},
      };
    },
  };
}

test('tracksRequest: a response truncated at MAX_RESPONSE_BYTES fails to parse, logs the reason, and is not silent', async () => {
  const bigJson = JSON.stringify({ tracks: { data: Array.from({ length: 20000 }, (_, i) => ({
    track_position: i + 1, title: 'A'.repeat(50), duration: 200,
  })) } });
  assert.ok(bigJson.length > 512 * 1024, 'fixture must exceed the response cap to actually exercise truncation');
  const fetchImpl = async () => ({ ok: true, status: 200, body: streamedBody(bigJson) });
  const warnings = [];
  const logger = { warn: (fields, msg) => warnings.push({ fields, msg }), error: () => {}, info: () => {}, debug: () => {} };
  const r = await tracksRequest({
    method: 'GET', origin: '', albumId: '302127',
    token: tracksToken('302127'), cache: noCache, fetchImpl, logger,
  });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.body, { _error: 'not-found' });
  assert.ok(warnings.some(w => w.msg === 'tracks response unparseable'),
    'a truncated/unparseable body must be logged, not silently remapped');
});

test('tracksRequest: OPTIONS preflight → 204 with CORS, no token needed', async () => {
  const r = await tracksRequest({
    method: 'OPTIONS', origin: 'https://groovepede.gregolsky.pl',
    albumId: '', token: '', cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers['access-control-allow-origin'], 'https://groovepede.gregolsky.pl');
});

test('tracksRequest: unknown origin gets no CORS headers', async () => {
  const fetchImpl = async () => okText(JSON.stringify({ tracks: { data: [] } }));
  const r = await tracksRequest({
    method: 'GET', origin: 'https://evil.example', albumId: '302127',
    token: tracksToken('302127'), cache: noCache, fetchImpl,
  });
  assert.equal(r.headers['access-control-allow-origin'], undefined);
});

// ── logRequest (/v1/log client error beacon) ─────────────────────────────────

const logToken = () => makeToken('log');

test('logRequest: missing/invalid token → 403, no body echoed', async () => {
  const r = await logRequest({ method: 'POST', origin: '', body: '{}', token: '' });
  assert.equal(r.statusCode, 403);
  assert.equal(r.body, null);
});

test('logRequest: OPTIONS preflight → 204 with CORS, no token needed', async () => {
  const r = await logRequest({
    method: 'OPTIONS', origin: 'https://groovepede.gregolsky.pl', body: '', token: '',
  });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers['access-control-allow-origin'], 'https://groovepede.gregolsky.pl');
});

test('logRequest: valid report is logged with src:client and always answers 204', async () => {
  const warnings = [];
  const logger = { warn: (fields, msg) => warnings.push({ fields, msg }), error: () => {}, info: () => {}, debug: () => {} };
  const body = JSON.stringify({ kind: 'tracklist-empty', msg: 'got 422', route: '/v1/tracks', albumId: '302127' });
  const r = await logRequest({ method: 'POST', origin: '', body, token: logToken(), logger });
  assert.equal(r.statusCode, 204);
  assert.equal(r.body, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields.src, 'client');
  assert.equal(warnings[0].fields.kind, 'tracklist-empty');
  assert.equal(warnings[0].fields.albumId, '302127');
});

test('logRequest: oversized body is rejected (not parsed, not logged) but still answers 204', async () => {
  const warnings = [];
  const logger = { warn: (fields, msg) => warnings.push({ fields, msg }), error: () => {}, info: () => {}, debug: () => {} };
  const body = JSON.stringify({ kind: 'x', msg: 'A'.repeat(LOG_MAX_BODY_BYTES) });
  assert.ok(body.length > LOG_MAX_BODY_BYTES);
  const r = await logRequest({ method: 'POST', origin: '', body, token: logToken(), logger });
  assert.equal(r.statusCode, 204);
  assert.equal(warnings.length, 0);
});

test('logRequest: malformed JSON body is ignored (not logged) but still answers 204', async () => {
  const warnings = [];
  const logger = { warn: (fields, msg) => warnings.push({ fields, msg }), error: () => {}, info: () => {}, debug: () => {} };
  const r = await logRequest({ method: 'POST', origin: '', body: 'not json', token: logToken(), logger });
  assert.equal(r.statusCode, 204);
  assert.equal(warnings.length, 0);
});

test('logRequest: string fields are truncated so a huge stack trace cannot blow up the log line', async () => {
  const warnings = [];
  const logger = { warn: (fields, msg) => warnings.push({ fields, msg }), error: () => {}, info: () => {}, debug: () => {} };
  const body = JSON.stringify({ kind: 'error', msg: 'x', stack: 'A'.repeat(2000) });
  await logRequest({ method: 'POST', origin: '', body, token: logToken(), logger });
  assert.ok(warnings[0].fields.stack.length <= 500);
});

// ── verifyTokenDetailed ───────────────────────────────────────────────────────

test('verifyTokenDetailed: distinguishes an expired token from a bad signature', () => {
  const old = Math.floor(Date.now() / 1000) - 301;
  assert.equal(verifyTokenDetailed(makeToken(SPOTIFY, old), SPOTIFY).reason, 'expired');
  const t = makeToken(SPOTIFY);
  const tampered = t.slice(0, -2) + (t.endsWith('AA') ? 'BB' : 'AA');
  assert.equal(verifyTokenDetailed(tampered, SPOTIFY).reason, 'bad-signature');
  assert.equal(verifyTokenDetailed(makeToken(SPOTIFY), SPOTIFY).ok, true);
});

test('artistRequest: cache hit short-circuits the Deezer call, incl. a pre-genres cached entry', async () => {
  // Simulates an entry cached before the genres field existed (30-day TTL) —
  // it must be returned as-is, with no genres key, not backfilled or crashed on.
  const cache = { get: async () => ({ image: PIC }), put: async () => { throw new Error('no put on hit'); } };
  const r = await artistRequest({
    method: 'GET', origin: '', name: 'Bölzer', albumId: '',
    token: artistToken('Bölzer'), cache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { image: PIC });
});

test('artistRequest: OPTIONS preflight → 204 with CORS, no token needed', async () => {
  const r = await artistRequest({
    method: 'OPTIONS', origin: 'https://groovepede.gregolsky.pl',
    name: '', albumId: '', token: '', cache: noCache, fetchImpl: failFetch,
  });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers['access-control-allow-origin'], 'https://groovepede.gregolsky.pl');
});

test('artistRequest: unknown origin gets no CORS headers', async () => {
  const fetchImpl = async () => okText(JSON.stringify({ data: [] }));
  const r = await artistRequest({
    method: 'GET', origin: 'https://evil.example', name: 'Bölzer', albumId: '',
    token: artistToken('Bölzer'), cache: noCache, fetchImpl,
  });
  assert.equal(r.headers['access-control-allow-origin'], undefined);
});

// ── /v1/tags ────────────────────────────────────────────────────────────────

const TAGS_ALBUM = { title: 'Crystal Castles', artist: 'Crystal Castles', year: 2008, links: {} };

function tagsCall({ stored = {}, added = 'queued', url = SPOTIFY, token, fetchImpl = failFetch, method = 'GET' } = {}) {
  const jobs = [];
  const cache = { get: async k => stored[Object.keys(stored).find(p => k.startsWith(p))] ?? null, put: async () => {} };
  const queue = { add: job => { jobs.push(job); return added; } };
  return tagsRequest({ method, origin: '', url, ip: '192.0.2.1', token: token ?? makeToken(`tags:${url}`), cache, queue, fetchImpl })
    .then(r => ({ r, jobs }));
}

test('tags: a known album is queued and answered with 202 pending', async () => {
  const { r, jobs } = await tagsCall({ stored: { 'album:': TAGS_ALBUM } });
  assert.equal(r.statusCode, 202);
  assert.deepEqual(r.body, { pending: true });
  assert.equal(jobs.length, 1);
  const { key, ...rest } = jobs[0];
  assert.match(key, /^tags:/);
  assert.deepEqual(rest, { artist: 'Crystal Castles', title: 'Crystal Castles', year: 2008, ip: '192.0.2.1' });
});

test('tags: same-titled albums from different years do not share an entry', async () => {
  const keyFor = async year => (await tagsCall({ stored: { 'album:': { ...TAGS_ALBUM, year } } })).jobs[0].key;
  assert.notEqual(await keyFor(2008), await keyFor(2010));
});

test('tags: a differently spelled name cannot plant "no tags" on the real album', async () => {
  const keyFor = async album => (await tagsCall({ stored: { 'album:': { ...TAGS_ALBUM, ...album } } })).jobs[0].key;
  const real = await keyFor({ artist: 'The Beatles', title: 'Abbey Road' });
  assert.notEqual(await keyFor({ artist: 'The Beatles', title: 'Ab.bey Ro.ad' }), real);
  assert.equal(await keyFor({ artist: 'the beatles', title: 'Abbey Road (Remastered)' }), real);
  assert.notEqual(await keyFor({ artist: 'a|b', title: 'c' }), await keyFor({ artist: 'a', title: 'b|c' }));
});

test('tags: cached tags are returned without queueing', async () => {
  const { r, jobs } = await tagsCall({ stored: { 'album:': TAGS_ALBUM, 'tags:': { tags: ['bitpop'] } } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body, { tags: ['bitpop'] });
  assert.equal(jobs.length, 0);
});

test('tags: a full queue answers 503, a client over its share 429', async () => {
  assert.equal((await tagsCall({ stored: { 'album:': TAGS_ALBUM }, added: 'full' })).r.statusCode, 503);
  assert.equal((await tagsCall({ stored: { 'album:': TAGS_ALBUM }, added: 'client-full' })).r.statusCode, 429);
});

test('tags: an album not in the cache is resolved from its link; a failure there queues nothing', async () => {
  const { r, jobs } = await tagsCall({ fetchImpl: failFetch });
  assert.equal(r.statusCode, 503);
  assert.equal(jobs.length, 0);
});

test('tags: a name MusicBrainz cannot match is answered empty, not queued', async () => {
  for (const artist of ['!!!', null]) {
    const { r, jobs } = await tagsCall({ stored: { 'album:': { ...TAGS_ALBUM, artist } } });
    assert.deepEqual([r.statusCode, r.body, jobs.length], [200, { tags: [] }, 0]);
  }
});

test('tags: bad token 403, unsupported link 400, preflight 204 — none reach the queue', async () => {
  const evil = 'https://evil.example/album/1';
  for (const [opts, status] of [[{ token: makeToken(SPOTIFY) }, 403], [{ url: evil }, 400], [{ url: '' }, 400], [{ method: 'OPTIONS' }, 204]]) {
    const { r, jobs } = await tagsCall(opts);
    assert.deepEqual([r.statusCode, jobs.length], [status, 0]);
  }
});
