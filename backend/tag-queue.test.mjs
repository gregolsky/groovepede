/**
 * Tests for tag-queue.mjs — run with: node --test
 * Real in-memory SQLite, injected clock and fetch; no timers, no network.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTagQueue, MAX_JOBS, MAX_JOBS_PER_CLIENT, TAGS_TTL_S, NO_TAGS_TTL_S } from './tag-queue.mjs';

const group = (title, artist, tags, year = '2008') => ({
  title, 'first-release-date': `${year}-03-18`, 'artist-credit': [{ name: artist }],
  tags: Object.entries(tags).map(([name, count]) => ({ name, count })),
});
const answer = (...groups) => ({ ok: true, status: 200, text: async () => JSON.stringify({ 'release-groups': groups }) });
const busy = { ok: false, status: 503 };

function setup(respond, { put } = {}) {
  const calls = [], puts = [], logs = [];
  let time = 1_000_000;
  const rec = level => (fields, msg) => logs.push({ level, msg, ...fields });
  const logger = { debug: rec('debug'), info: rec('info'), warn: rec('warn'), error: rec('error') };
  const queue = createTagQueue(':memory:', {
    cache: { get: async () => null, put: put ?? (async (k, body, ttlS) => { puts.push({ k, body, ttlS }); }) },
    fetchImpl: async url => { calls.push(new URL(url)); return respond(calls.length); },
    logger, now: () => time,
  });
  return { queue, calls, puts, logs, tick: s => { time += s; } };
}

const job = (n, ip = '192.0.2.1') => ({ key: `k${n}`, artist: 'Crystal Castles', title: `Album ${n}`, year: 2008, ip });
const CC = { key: 'cc', artist: 'Crystal Castles', title: 'Crystal Castles', year: 2008, ip: '192.0.2.1' };

test('a queued album gets its tags, most votes first, and leaves the queue', async () => {
  const { queue, puts, calls } = setup(() => answer(group('Crystal Castles', 'Crystal Castles', { electro: 2, bitpop: 9, wrong: 0 })));
  assert.equal(queue.add(CC), 'queued');
  await queue.step();
  assert.deepEqual(puts, [{ k: 'cc', body: { tags: ['bitpop', 'electro'] }, ttlS: TAGS_TTL_S }]);
  await queue.step();
  assert.equal(calls.length, 1, 'a finished job must not be asked again');
});

test('the same-titled album of the right year wins', async () => {
  const { queue, puts } = setup(() => answer(
    group('Crystal Castles', 'Crystal Castles', { later: 5 }, '2010'),
    group('Crystal Castles', 'Crystal Castles', { first: 1 }, '2008')));
  queue.add(CC);
  await queue.step();
  assert.deepEqual(puts[0].body, { tags: ['first'] });
});

test('another artist\'s album is not accepted; the miss is cached for the short time', async () => {
  const { queue, puts } = setup(() => answer(group('Crystal Castles', 'Somebody Else', { rock: 9 })));
  queue.add(CC);
  await queue.step();
  assert.deepEqual(puts, [{ k: 'cc', body: { tags: [] }, ttlS: NO_TAGS_TTL_S }]);
});

test('another album by the same artist is not accepted', async () => {
  const { queue, puts } = setup(() => answer(group('Amnesty (I)', 'Crystal Castles', { rock: 9 })));
  queue.add(CC);
  await queue.step();
  assert.deepEqual(puts[0].body, { tags: [] });
});

test('the search drops edition noise and escapes quotes', async () => {
  const { queue, calls } = setup(() => answer());
  queue.add({ ...CC, artist: 'The "X"', title: 'Kid A (Deluxe Edition)' });
  await queue.step();
  assert.equal(calls[0].searchParams.get('query'), 'releasegroup:"Kid A" AND artist:"The \\"X\\""');
});

test('a busy MusicBrainz keeps the job, waits longer each time, then succeeds', async () => {
  const { queue, calls, puts, logs, tick } = setup(n => (n < 3 ? busy : answer(group('Crystal Castles', 'Crystal Castles', { bitpop: 1 }))));
  queue.add(CC);
  await queue.step();
  await queue.step();
  assert.equal(calls.length, 1, 'not due yet');
  assert.ok(logs.some(l => l.level === 'warn' && l.status === 503));
  tick(5);  await queue.step(); assert.equal(calls.length, 2);
  tick(5);  await queue.step(); assert.equal(calls.length, 2, 'second wait is longer');
  tick(25); await queue.step(); assert.equal(calls.length, 3);
  assert.equal(puts.length, 1);
});

test('a malformed answer is retried, not cached as "no tags"', async () => {
  for (const text of ['<html>', '{}', 'null']) {
    const { queue, calls, puts, tick } = setup(() => ({ ok: true, status: 200, text: async () => text }));
    queue.add(CC);
    await queue.step();
    assert.equal(puts.length, 0, text);
    tick(5);
    await queue.step();
    assert.equal(calls.length, 2, text);
  }
});

test('a job still waiting after a day is dropped without another try, and can be queued again', async () => {
  const { queue, calls, tick, logs } = setup(() => busy);
  queue.add(CC);
  await queue.step();
  tick(24 * 3600 + 1);
  await queue.step();
  assert.equal(calls.length, 1);
  assert.equal(queue._rows().length, 0);
  assert.ok(logs.some(l => l.msg === 'tag jobs given up' && l.jobs === 1));
  queue.add(CC);
  await queue.step();
  assert.equal(calls.length, 2);
});

test('new jobs go before retries', async () => {
  const { queue, calls, tick } = setup(() => busy);
  queue.add(job(1));
  await queue.step();
  tick(60);
  queue.add(job(2));
  await queue.step();
  assert.match(calls[1].searchParams.get('query'), /Album 2/);
});

test('a steady stream of new jobs does not starve another client\'s retry', async () => {
  const { queue, calls, tick } = setup(n => (n === 1 ? busy : answer()));
  queue.add(CC);
  await queue.step();
  for (let n = 0; n < 40; n++) { // missing it by luck: 1 in 2^35
    tick(1);
    queue.add(job(n, '192.0.2.2'));
    await queue.step();
  }
  assert.ok(calls.slice(1).some(u => /releasegroup:"Crystal Castles"/.test(u.searchParams.get('query'))));
});

test('one client may only have so many waiting; others still get in', () => {
  const { queue } = setup(() => busy);
  for (let n = 0; n < MAX_JOBS_PER_CLIENT; n++) assert.equal(queue.add(job(n)), 'queued');
  assert.equal(queue.add(job('extra')), 'client-full');
  assert.equal(queue.add(job(0)), 'queued', 'asking about a waiting album is always fine');
  assert.equal(queue.add(job('extra', '192.0.2.2')), 'queued');
});

test('IPv6 addresses of one network share one limit; IPv4 and other networks do not', () => {
  const { queue } = setup(() => busy);
  for (let n = 0; n < MAX_JOBS_PER_CLIENT; n++) queue.add(job(n, `2001:db8:0:7:${n.toString(16)}::1`));
  assert.equal(queue.add(job('a', '2001:db8:0:7:ffff:1:2:3')), 'client-full');
  assert.equal(queue.add(job('b', '2001:db8:0:8::1')), 'queued');
  assert.equal(queue.add(job('c', '2001:db8::7')), 'queued'); // network 2001:db8:0:0
});

test('the whole queue is bounded, and warns once on the way there', () => {
  const { queue, logs } = setup(() => busy);
  for (let n = 0; n < MAX_JOBS; n++) assert.equal(queue.add(job(n, `c${Math.floor(n / MAX_JOBS_PER_CLIENT)}`)), 'queued');
  assert.equal(queue.add(job('extra', 'late')), 'full');
  assert.equal(logs.filter(l => l.msg === 'tag queue nearly full').length, 1);
});

test('a long list from one client does not hold up another', async () => {
  const { queue, calls } = setup(() => answer());
  for (let n = 0; n < MAX_JOBS_PER_CLIENT; n++) queue.add(job(n));
  queue.add({ ...CC, title: 'Other', ip: '192.0.2.2' });
  for (let n = 0; n < 35; n++) await queue.step(); // missing it by luck: 1 in 2^35
  assert.ok(calls.some(u => u.searchParams.get('query').includes('"Other"')));
});

test('the client address never reaches the job table or the logs', async () => {
  const { queue, logs } = setup(() => busy);
  queue.add(CC);
  await queue.step();
  assert.ok(queue._rows().length);
  assert.doesNotMatch(JSON.stringify([queue._rows(), logs]), /192\.0\.2\.1/);
});

test('tags that cannot be saved are retried later, not asked for every second', async () => {
  const { queue, calls, logs } = setup(() => answer(), { put: async () => { throw new Error('disk full'); } });
  queue.add(CC);
  await queue.step();
  await queue.step();
  assert.equal(calls.length, 1);
  assert.ok(logs.some(l => l.err === 'disk full'));
});

test('an internal error is logged and does not stop the worker', async () => {
  const { logs, queue } = setup(() => answer());
  queue.add(CC);
  queue._close();
  await queue.step();
  assert.ok(logs.some(l => l.level === 'error'));
});
