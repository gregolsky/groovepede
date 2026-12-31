import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveAlbum, parseMbRelease, resolveAlbumMusicBrainz, resolveAlbumResilient, _setThrottles, normalizeAlbumStr, fetchMusicbrainzTags, fetchAudiodbArtist, audiodbBio, audiodbImage, audiodbTags, fetchDeezerArtistData, fetchAlbumTracks, fetchArtistInfo } from './api.js';
import { isApiError } from '../lib/api-error.js';
import { _resetBeaconState } from './beacon.js';

// ── throttle helpers ──────────────────────────────────────────────────────────

/** A no-op throttle: fires immediately, never cools down. */
const noopThrottle = () => ({ run: fn => fn(), coolingDown: () => false });
/** A cooling throttle: always reports coolingDown, but still executes run(fn). */
const coolingThrottle = () => ({ run: fn => fn(), coolingDown: () => true });

/** Reset throttles to no-op before each test so pacing doesn't bleed between tests. */
function resetThrottles() {
  _setThrottles({
    resolver:    noopThrottle(),
    musicbrainz: noopThrottle(),
    spotify:     noopThrottle(),
    audiodb:     noopThrottle(),
    deezer:      noopThrottle(),
  });
}

// ── fixtures ──────────────────────────────────────────────────────────────────

// Shape returned by the resolver's /v1/album (backend/resolver-core.mjs) —
// already normalized server-side, so resolveAlbum just adopts it verbatim.
const RESOLVER_RESPONSE = {
  id: 'spotify:4aawyAB9vmqN3uQ7FjRGTy',
  service: 'spotify',
  title: 'OK Computer',
  artist: 'Radiohead',
  cover: 'https://example.com/cover.jpg',
  year: '1997',
  tags: ['alternative rock'],
  links: {
    spotify: { url: 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy', nativeUri: 'spotify:album:4aawyAB9vmqN3uQ7FjRGTy' },
    apple:   { url: 'https://music.apple.com/us/album/ok-computer/1097861328' },
  },
};

const MB_RESPONSE = {
  resource: 'https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd',
  id: 'url-uuid',
  relations: [{
    'target-type': 'release',
    release: {
      id: 'ce4d1a76-7727-45d7-b61a-21a6e841e21c',
      title: 'Devil Is Fine',
      date: '2016-04-15',
      'artist-credit': [{ name: 'Zeal & Ardor' }],
    },
  }],
};

// ── resolveAlbum ──────────────────────────────────────────────────────────────

/** A fetch that never answers on its own — only the caller's AbortSignal ends it. */
function stalledFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((url, opts = {}) => new Promise((_, reject) => {
    opts.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
}

describe('resolveAlbum', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetThrottles();
  });

  it('gives up with a retryable network error when the resolver stalls, instead of spinning forever', async () => {
    vi.useFakeTimers();
    try {
      stalledFetch();
      const p = resolveAlbum('https://open.spotify.com/album/x');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await p).toEqual({ _error: 'network' });
    } finally { vi.useRealTimers(); }
  });

  it('returns album record with title, artist, cover, year, tags from the resolver', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => RESOLVER_RESPONSE,
    });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result.title).toBe('OK Computer');
    expect(result.artist).toBe('Radiohead');
    expect(result.cover).toBe('https://example.com/cover.jpg');
    expect(result.year).toBe('1997');
    expect(result.tags).toEqual(['alternative rock']);
    expect(result._error).toBeUndefined();
  });

  it("canonicalizes the resolver's service genre names so they match Last.fm's lowercase tags", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ...RESOLVER_RESPONSE, tags: ['Pop', 'Rap/Hip Hop', 'pop', 'Radiohead'] }),
    });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result.tags).toEqual(['pop', 'hip-hop']);
  });

  it('calls the resolver\'s /v1/album endpoint, not the retired /v1/resolve, with no userCountry param', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => RESOLVER_RESPONSE,
    });
    await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(fetchSpy).toHaveBeenCalledOnce();
    const calledUrl = new URL(fetchSpy.mock.calls[0][0]);
    expect(calledUrl.pathname).toBe('/v1/album');
    expect(calledUrl.pathname).not.toBe('/v1/resolve');
    expect(calledUrl.searchParams.has('userCountry')).toBe(false);
  });

  it('uses the resolver-assigned <service>:<id> as album id', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => RESOLVER_RESPONSE,
    });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result.id).toBe('spotify:4aawyAB9vmqN3uQ7FjRGTy');
  });

  it('adopts the links map from the resolver verbatim', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => RESOLVER_RESPONSE,
    });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result.links.spotify.url).toBe('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result.links.spotify.nativeUri).toBe('spotify:album:4aawyAB9vmqN3uQ7FjRGTy');
    expect(result.links.apple.url).toBe('https://music.apple.com/us/album/ok-computer/1097861328');
  });

  it('defaults links/tags to empty when the resolver omits them', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'spotify:x', title: 'X', artist: 'Y' }),
    });
    const result = await resolveAlbum('https://open.spotify.com/album/x');
    expect(result.links).toEqual({});
    expect(result.tags).toEqual([]);
    expect(result.cover).toBeNull();
    expect(result.year).toBeNull();
  });

  it('sets sourceUrl to the input URL', async () => {
    const inputUrl = 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => RESOLVER_RESPONSE,
    });
    const result = await resolveAlbum(inputUrl);
    expect(result.sourceUrl).toBe(inputUrl);
  });

  it('sets addedAt as an ISO string', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => RESOLVER_RESPONSE,
    });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(typeof result.addedAt).toBe('string');
    expect(() => new Date(result.addedAt)).not.toThrow();
  });

  it('returns _error on 429 rate limit', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 429 });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result._error).toBe(429);
  });

  it('returns _error on 404 not found', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 404 });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result._error).toBe(404);
  });

  it('returns _error on network failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network failure'));
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result._error).toBeTruthy();
  });

  it('returns _retryAfter when Retry-After header is present on 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false, status: 429,
      headers: { get: (h) => h === 'retry-after' ? '30' : null },
    });
    const result = await resolveAlbum('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(result._error).toBe(429);
    expect(result._retryAfter).toBe(30);
  });
});

// ── parseMbRelease ────────────────────────────────────────────────────────────

describe('parseMbRelease', () => {
  it('maps title, artist, year from MB response', () => {
    const rec = parseMbRelease(MB_RESPONSE, 'https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec.title).toBe('Devil Is Fine');
    expect(rec.artist).toBe('Zeal & Ardor');
    expect(rec.year).toBe('2016');
  });

  it('sets cover to Cover Art Archive URL', () => {
    const rec = parseMbRelease(MB_RESPONSE, 'https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec.cover).toContain('coverartarchive.org/release/ce4d1a76');
    expect(rec.cover).toContain('front-500');
  });

  it('reconstructs spotify nativeUri from sourceUrl', () => {
    const rec = parseMbRelease(MB_RESPONSE, 'https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec.links.spotify.url).toBe('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd');
    expect(rec.links.spotify.nativeUri).toBe('spotify:album:5Oc87gybQZkVeqogIFXzMd');
  });

  it('uses mb: prefix for id', () => {
    const rec = parseMbRelease(MB_RESPONSE, 'https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec.id).toBe('mb:ce4d1a76-7727-45d7-b61a-21a6e841e21c');
  });

  it('returns null when no release relation exists', () => {
    expect(parseMbRelease({ relations: [] }, 'url', 'spotify')).toBeNull();
    expect(parseMbRelease({}, 'url', 'spotify')).toBeNull();
  });

  it('initialises tags as an empty array', () => {
    const rec = parseMbRelease(MB_RESPONSE, 'https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec.tags).toEqual([]);
  });
});

// ── resolveAlbumMusicBrainz ───────────────────────────────────────────────────

describe('resolveAlbumMusicBrainz', () => {
  beforeEach(() => { vi.restoreAllMocks(); resetThrottles(); });

  it('carries Retry-After on a 429, so the MusicBrainz throttle honours it', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false, status: 429, headers: { get: h => (h === 'retry-after' ? '20' : null) },
    });
    expect(await resolveAlbumMusicBrainz('https://open.spotify.com/album/x', 'spotify'))
      .toEqual({ _error: 429, _retryAfter: 20 });
  });

  it('gives up with a network error when MusicBrainz stalls', async () => {
    vi.useFakeTimers();
    try {
      stalledFetch();
      const p = resolveAlbumMusicBrainz('https://open.spotify.com/album/x', 'spotify');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await p).toEqual({ _error: 'network' });
    } finally { vi.useRealTimers(); }
  });

  it('returns album record on success', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => MB_RESPONSE });               // /url lookup
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ genres: [] }) });          // /release genres
    const rec = await resolveAlbumMusicBrainz('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec.title).toBe('Devil Is Fine');
    expect(rec._error).toBeUndefined();
  });

  it('attaches genres from the second /release lookup', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => MB_RESPONSE });
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ genres: [{ name: 'black metal' }, { name: 'avant-garde' }] }) });
    const rec = await resolveAlbumMusicBrainz('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec.tags).toEqual(['black metal', 'avant-garde']);
    const genreUrl = fetchMock.mock.calls[1][0];
    expect(genreUrl).toContain('/release/ce4d1a76-7727-45d7-b61a-21a6e841e21c');
    expect(genreUrl).toContain('inc=genres');
  });

  it('degrades to empty tags (not a failed resolve) when the genre lookup fails', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => MB_RESPONSE });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });
    const rec = await resolveAlbumMusicBrainz('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec._error).toBeUndefined();
    expect(rec.title).toBe('Devil Is Fine');
    expect(rec.tags).toEqual([]);
  });

  it('degrades to empty tags when the genre lookup throws', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => MB_RESPONSE });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const rec = await resolveAlbumMusicBrainz('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', 'spotify');
    expect(rec._error).toBeUndefined();
    expect(rec.tags).toEqual([]);
  });

  it('returns { _error } on HTTP error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 503 });
    const rec = await resolveAlbumMusicBrainz('https://url', 'spotify');
    expect(rec._error).toBe(503);
  });

  it('returns { _error: "not-found" } when MB has no release relation', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true, json: async () => ({ relations: [] }),
    });
    const rec = await resolveAlbumMusicBrainz('https://url', 'spotify');
    expect(rec._error).toBe('not-found');
  });

  it('returns { _error: "network" } on fetch exception', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('net'));
    const rec = await resolveAlbumMusicBrainz('https://url', 'spotify');
    expect(rec._error).toBe('network');
  });
});

// ── resolveAlbumResilient ─────────────────────────────────────────────────────

describe('resolveAlbumResilient', () => {
  beforeEach(() => { vi.restoreAllMocks(); resetThrottles(); });

  it('returns the resolver result immediately when the resolver succeeds', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true, json: async () => RESOLVER_RESPONSE,
    });
    const rec = await resolveAlbumResilient('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(rec.title).toBe('OK Computer');
    expect(rec._error).toBeUndefined();
  });

  it('MusicBrainz is not called when the resolver succeeds', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => RESOLVER_RESPONSE });
    await resolveAlbumResilient('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to MusicBrainz when the resolver returns any error', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 }); // resolver error
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => MB_RESPONSE }); // MB success
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ genres: [] }) }); // MB genres
    const rec = await resolveAlbumResilient('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', { service: 'spotify' });
    expect(rec.title).toBe('Devil Is Fine');
    expect(rec.id).toMatch(/^mb:/);
  });

  it('falls back to MusicBrainz when the resolver 429s', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429 }); // resolver 429
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => MB_RESPONSE }); // MB success
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ genres: [] }) }); // MB genres
    const rec = await resolveAlbumResilient('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', { service: 'spotify' });
    expect(rec.title).toBe('Devil Is Fine');
  });

  it('skips the resolver and goes straight to MusicBrainz when it is cooling down', async () => {
    _setThrottles({ resolver: coolingThrottle() });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => MB_RESPONSE }); // MB lookup
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ genres: [] }) }); // MB genres
    const rec = await resolveAlbumResilient('https://open.spotify.com/album/5Oc87gybQZkVeqogIFXzMd', { service: 'spotify' });
    expect(rec.title).toBe('Devil Is Fine');
    expect(fetchMock).toHaveBeenCalledTimes(2); // resolver fetch never called; MB lookup + MB genres
  });

  it('returns the resolver error when both the resolver and MusicBrainz fail', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429 }); // resolver 429
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 }); // MB fails
    const rec = await resolveAlbumResilient('https://url');
    expect(rec._error).toBe(429);
  });

  it('returns synthetic 429 error when the resolver is cooling and MB also fails', async () => {
    _setThrottles({ resolver: coolingThrottle() });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 }); // MB fails
    const rec = await resolveAlbumResilient('https://url');
    expect(rec._error).toBe(429); // cooling = effectively 429
  });
});

// ── normalizeAlbumStr ─────────────────────────────────────────────────────────

describe('normalizeAlbumStr', () => {
  it('lowercases and strips punctuation', () => {
    expect(normalizeAlbumStr('OK Computer')).toBe('ok computer');
  });

  it('strips diacritics', () => {
    expect(normalizeAlbumStr('Björk')).toBe('bjork');
  });

  it('removes (Deluxe Edition) suffix', () => {
    expect(normalizeAlbumStr('Dopethrone (Deluxe Edition)')).toBe('dopethrone');
  });

  it('removes (Remastered) suffix', () => {
    expect(normalizeAlbumStr('Dark Side of the Moon (Remastered)')).toBe('dark side of the moon');
  });

  it('removes trailing - Remastered', () => {
    expect(normalizeAlbumStr('Nevermind - Remastered')).toBe('nevermind');
  });

  it('keeps non-Latin letters (a Latin-only filter folded them all to "")', () => {
    expect(normalizeAlbumStr('Кино')).toBe('кино');
    expect(normalizeAlbumStr('宇多田ヒカル')).not.toBe('');
    expect(normalizeAlbumStr('宇多田ヒカル')).not.toBe(normalizeAlbumStr('Кино'));
  });

  it('returns empty string for null/undefined', () => {
    expect(normalizeAlbumStr(null)).toBe('');
    expect(normalizeAlbumStr(undefined)).toBe('');
  });
});

// ── artist info ─────────────────────────────────────────────────────────────

const DZ_PIC = 'https://cdn-images.dzcdn.net/images/artist/09bbbb9b4f4cab65db1e69a7d4005aec/1000x1000-000000-80-0-0.jpg';
const ADB_PIC = 'https://r2.theaudiodb.com/images/media/artist/thumb/blzer-566becc4435d3.jpg';

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

describe('fetchMusicbrainzTags', () => {
  beforeEach(() => { resetThrottles(); vi.restoreAllMocks(); });
  const group = (year, tags, extra = {}) => ({
    title: 'Crystal Castles', 'first-release-date': `${year}-03-18`, 'artist-credit': [{ name: 'Crystal Castles' }],
    tags: Object.entries(tags).map(([name, count]) => ({ name, count })), ...extra,
  });
  const answer = (...groups) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(okJson({ 'release-groups': groups }));

  it('picks the same-titled album by year and ranks its tags by votes, dropping voted-down ones', async () => {
    answer(group(2010, { rock: 9 }), group(2008, { trance: 1, noise: 0, bitpop: 6, electropop: 5 }));
    expect(await fetchMusicbrainzTags('Crystal Castles', 'Crystal Castles', '2008')).toEqual(['bitpop', 'electropop', 'trance']);
  });

  it('takes the best match when no year fits, and never another artist or title', async () => {
    answer(group(2008, { bitpop: 1 }));
    expect(await fetchMusicbrainzTags('Crystal Castles', 'Crystal Castles', null)).toEqual(['bitpop']);
    answer(group(2008, { bitpop: 1 }, { 'artist-credit': [{ name: 'Tribute Band' }] }), group(2008, { rock: 1 }, { title: 'Other' }));
    expect(await fetchMusicbrainzTags('Crystal Castles', 'Crystal Castles', '2008')).toEqual([]);
  });

  it('searches without the edition suffix and escapes quotes', async () => {
    const spy = answer();
    await fetchMusicbrainzTags('A "B" C', 'Title (Deluxe Edition)', null);
    expect(new URL(spy.mock.calls[0][0]).searchParams.get('query')).toBe('releasegroup:"Title" AND artist:"A \\"B\\" C"');
  });

  it('asks again when MusicBrainz is busy, and gives up with an ApiError', async () => {
    const busy = { ok: false, status: 503 };
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(busy)
      .mockResolvedValueOnce(okJson({ 'release-groups': [group(2008, { bitpop: 1 })] }));
    expect(await fetchMusicbrainzTags('Crystal Castles', 'Crystal Castles', '2008')).toEqual(['bitpop']);
    spy.mockReset().mockResolvedValue(busy);
    expect(isApiError(await fetchMusicbrainzTags('Crystal Castles', 'Crystal Castles', '2008'))).toBe(true);
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('fetchAudiodbArtist', () => {
  beforeEach(() => { resetThrottles(); vi.restoreAllMocks(); });

  it('returns the record for an exact (normalised) name match', async () => {
    const rec = { strArtist: 'Bölzer', strArtistThumb: ADB_PIC };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({ artists: [rec] }));
    expect(await fetchAudiodbArtist('Bolzer')).toEqual(rec);
  });

  it('rejects a near-miss rather than returning the wrong artist', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okJson({ artists: [{ strArtist: 'Black Bomb A', strArtistThumb: ADB_PIC }] }));
    expect(await fetchAudiodbArtist('Black Limbo')).toBeNull();
  });

  it('does not match a different non-Latin artist', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okJson({ artists: [{ strArtist: '宇多田ヒカル', strArtistThumb: ADB_PIC }] }));
    expect(await fetchAudiodbArtist('Кино')).toBeNull();
  });

  it('never matches a name that folds to nothing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okJson({ artists: [{ strArtist: '???', strArtistThumb: ADB_PIC }] }));
    expect(await fetchAudiodbArtist('!!!')).toBeNull();
  });

  it('returns null (a real "no artists found") when the API answers with none', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({ artists: null }));
    expect(await fetchAudiodbArtist('Nobody')).toBeNull();
  });

  it('returns an ApiError, not null, on an HTTP error or network failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 500 });
    expect(isApiError(await fetchAudiodbArtist('Nobody'))).toBe(true);

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
    expect(isApiError(await fetchAudiodbArtist('Nobody'))).toBe(true);
  });

  it('surfaces a 429 with Retry-After so the throttle can back off', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false, status: 429, headers: { get: h => (h === 'retry-after' ? '30' : null) },
    });
    expect(await fetchAudiodbArtist('X')).toEqual({ _error: 429, _retryAfter: 30 });
  });
});

describe('TheAudioDB record fields', () => {
  it('audiodbImage upgrades http to https and treats blanks as no image', () => {
    expect(audiodbImage({ strArtistThumb: ADB_PIC.replace('https:', 'http:') })).toBe(ADB_PIC);
    expect(audiodbImage({ strArtistThumb: '', strArtistWideThumb: ADB_PIC })).toBe(ADB_PIC);
    expect(audiodbImage({ strArtistThumb: '' })).toBeNull();
    expect(audiodbImage(null)).toBeNull();
  });

  it('audiodbBio prefers the English field, strips markup, and caps length at a word boundary', () => {
    expect(audiodbBio({ strBiographyEN: ' <b>Hi</b> there ', strBiography: 'other' })).toBe('Hi there');
    expect(audiodbBio({ strBiography: 'Plain.' })).toBe('Plain.');
    expect(audiodbBio(null)).toBe('');
    expect(audiodbBio({ strBiography: 42 })).toBe('');
    const long = audiodbBio({ strBiography: 'word '.repeat(400) });
    expect(long.length).toBeLessThanOrEqual(901);
    expect(long.endsWith('word…')).toBe(true);
  });

  it('audiodbTags splits "A/B" styles, drops junk and the artist\'s own name', () => {
    expect(audiodbTags({ strGenre: 'Alternative Rock', strStyle: 'Rock/Pop' }, 'Radiohead'))
      .toEqual(['alternative rock', 'rock', 'pop']);
    expect(audiodbTags({ strGenre: 'Radiohead', strStyle: null }, 'Radiohead')).toEqual([]);
    expect(audiodbTags(null, 'X')).toEqual([]);
  });
});

describe('fetchDeezerArtistData', () => {
  beforeEach(() => { resetThrottles(); vi.restoreAllMocks(); });

  it('passes albumId through and returns the resolver image', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({ image: DZ_PIC, genres: [] }));
    expect(await fetchDeezerArtistData('Witch Club Satan', '542142182')).toEqual({ image: DZ_PIC, genres: [], related: [] });
    const url = spy.mock.calls[0][0];
    expect(url).toContain('/v1/artist?');
    expect(url).toContain('albumId=542142182');
  });

  it('omits albumId when there is none', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({ image: DZ_PIC, genres: [] }));
    await fetchDeezerArtistData('Hamulec', null);
    expect(spy.mock.calls[0][0]).not.toContain('albumId');
  });

  it('treats a Deezer placeholder as no image', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okJson({ image: 'https://cdn-images.dzcdn.net/images/artist//1000x1000.jpg', genres: [] }));
    expect(await fetchDeezerArtistData('Betwixt The Stars', null)).toEqual({ image: null, genres: [], related: [] });
  });

  it('passes genres through when present', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({ image: DZ_PIC, genres: ['Rock', 'Metal'] }));
    expect(await fetchDeezerArtistData('Witch Club Satan', '542142182')).toEqual({ image: DZ_PIC, genres: ['Rock', 'Metal'], related: [] });
  });

  it('defaults genres and related to [] when the resolver response predates the fields', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({ image: DZ_PIC }));
    expect(await fetchDeezerArtistData('X', null)).toEqual({ image: DZ_PIC, genres: [], related: [] });
  });

  it('passes related artists through', async () => {
    const related = [{ name: 'Muse', url: 'https://www.deezer.com/artist/9' }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({ image: null, genres: [], related }));
    expect((await fetchDeezerArtistData('X', null)).related).toEqual(related);
  });

  it('surfaces 429 so the throttler can back off', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false, status: 429, headers: { get: h => (h === 'retry-after' ? '12' : null) },
    });
    expect(await fetchDeezerArtistData('X', null)).toEqual({ _error: 429, _retryAfter: 12 });
  });

  it('returns an ApiError, not null, on other errors and on network failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 403 });
    expect(await fetchDeezerArtistData('X', null)).toEqual({ _error: 403 });

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
    expect(await fetchDeezerArtistData('X', null)).toEqual({ _error: 'network' });
  });
});

describe('fetchAlbumTracks', () => {
  beforeEach(() => { resetThrottles(); _resetBeaconState(); vi.restoreAllMocks(); });

  it('returns [] without calling fetch when albumId is missing', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(await fetchAlbumTracks(null)).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('passes albumId through and maps the resolver response', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      okJson({ tracks: [{ number: 1, name: 'Airbag', duration_ms: 284000 }] }));
    expect(await fetchAlbumTracks('302127')).toEqual([{ number: 1, name: 'Airbag', duration_ms: 284000 }]);
    const url = spy.mock.calls[0][0];
    expect(url).toContain('/v1/tracks?');
    expect(url).toContain('albumId=302127');
  });

  it('defaults to [] when the response has no tracks key', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okJson({}));
    expect(await fetchAlbumTracks('302127')).toEqual([]);
  });

  // A 429 (or any other failure) used to surface as a raw marker object
  // ({_error:429,...} or []) stored directly in album-details.js's tracklist cache, where
  // its truthiness permanently blocked any retry for the rest of the
  // session — see loadAlbumDetails (services/album-details.js). An ApiError is the one shape
  // every failure now collapses to, so callers can retry on it uniformly.
  it('collapses a 429 into an ApiError (the throttle itself still sees the raw marker to back off)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false, status: 429, headers: { get: h => (h === 'retry-after' ? '12' : null) },
    });
    expect(await fetchAlbumTracks('302127')).toEqual({ _error: 429, _retryAfter: 12 });
  });

  it('collapses other HTTP errors and network failures into an ApiError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({ ok: false, status: 422 });
    expect(await fetchAlbumTracks('302127')).toEqual({ _error: 422 });

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
    expect(await fetchAlbumTracks('302127')).toEqual({ _error: 'network' });
  });

  it('fails fast to an ApiError when the shared deezer throttle is cooling down, without calling fetch', async () => {
    _setThrottles({ deezer: coolingThrottle() });
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(isApiError(await fetchAlbumTracks('302127'))).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('aborts and returns an ApiError if the request takes too long', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const promise = fetchAlbumTracks('302127');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(promise).resolves.toEqual({ _error: 'timeout' });
    vi.useRealTimers();
  });
});

describe('fetchArtistInfo', () => {
  beforeEach(() => { resetThrottles(); vi.restoreAllMocks(); });

  /** Answer by host: the two sources are asked in parallel, so call order isn't fixed. */
  const route = ({ audiodb, resolver }) => vi.spyOn(globalThis, 'fetch').mockImplementation(async url =>
    String(url).includes('theaudiodb.com') ? audiodb : resolver);

  const RELATED = [{ name: 'Muse', url: 'https://www.deezer.com/artist/9' }];

  it('takes bio, photo and genres from TheAudioDB, related artists and extra genres from Deezer', async () => {
    route({
      audiodb:  okJson({ artists: [{ strArtist: 'Radiohead', strBiographyEN: 'English band.', strArtistThumb: ADB_PIC, strGenre: 'Alternative Rock' }] }),
      resolver: okJson({ image: DZ_PIC, genres: ['Rock'], related: RELATED }),
    });
    expect(await fetchArtistInfo({ artist: 'Radiohead' })).toEqual({
      bio: 'English band.', image: ADB_PIC, tags: ['alternative rock', 'rock'], similar: RELATED,
    });
  });

  it('falls back to the Deezer photo when TheAudioDB has none', async () => {
    route({ audiodb: okJson({ artists: [] }), resolver: okJson({ image: DZ_PIC }) });
    expect(await fetchArtistInfo({ artist: 'Hamulec' })).toEqual({ bio: '', image: DZ_PIC, tags: [], similar: [] });
  });

  it('asks both sources about the primary artist only', async () => {
    const spy = route({ audiodb: okJson({ artists: [] }), resolver: okJson({}) });
    await fetchArtistInfo({ artist: 'Neurosis, Jarboe' });
    const urls = spy.mock.calls.map(c => String(c[0]));
    expect(urls).toHaveLength(2);
    expect(urls.every(u => u.includes('Neurosis') && !u.includes('Jarboe'))).toBe(true);
  });

  it('returns an empty result without any network call when the album has no artist', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(await fetchArtistInfo({ artist: '' })).toEqual({ bio: '', image: null, tags: [], similar: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it('keeps what one source gave when the other fails', async () => {
    route({ audiodb: okJson({ artists: [{ strArtist: 'X', strBiography: 'Bio.' }] }), resolver: { ok: false, status: 503 } });
    expect(await fetchArtistInfo({ artist: 'X' })).toEqual({ bio: 'Bio.', image: null, tags: [], similar: [] });
  });

  it('surfaces an ApiError only when BOTH sources fail to run', async () => {
    route({ audiodb: { ok: false, status: 500 }, resolver: { ok: false, status: 503 } });
    expect(isApiError(await fetchArtistInfo({ artist: 'X' }))).toBe(true);
  });
});

// ── ApiError (isApiError) ──────────────────────────────────────────────────────
// The one failure shape every function above returns on a transport failure —
// see api.js's apiError()/isApiError(). Exercised indirectly by every ".toEqual({
// _error: ... })" / "isApiError(...)" assertion above; this block checks the
// predicate itself against shapes a caller might plausibly compare it to.

describe('isApiError', () => {
  it('is true for a value with an _error property', () => {
    expect(isApiError({ _error: 429 })).toBe(true);
    expect(isApiError({ _error: 'network' })).toBe(true);
    expect(isApiError(Object.freeze({ _error: 500 }))).toBe(true);
  });

  it('is false for a genuine "nothing found" result, and for non-error values', () => {
    expect(isApiError(null)).toBe(false);
    expect(isApiError(undefined)).toBe(false);
    expect(isApiError([])).toBe(false);
    expect(isApiError('')).toBe(false);
    expect(isApiError(0)).toBe(false);
    expect(isApiError({ bio: '', similar: [], tags: [], image: null })).toBe(false);
  });
});
