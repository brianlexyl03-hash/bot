import test from 'node:test';
import assert from 'node:assert/strict';
import { createRetryBackoff, createSingleFlight, isWhatsAppSocketOpen } from '../src/wa/connection-utils.js';

test('detects open Baileys v7 and legacy WebSocket states', () => {
  assert.equal(isWhatsAppSocketOpen({ ws: { isOpen: true } }), true);
  assert.equal(isWhatsAppSocketOpen({ ws: { readyState: 1 } }), true);
  assert.equal(isWhatsAppSocketOpen({ ws: { isOpen: false, readyState: 0 } }), false);
  assert.equal(isWhatsAppSocketOpen(undefined), false);
});

test('shares one in-flight WhatsApp start across concurrent callers', async () => {
  const singleFlight = createSingleFlight();
  let starts = 0;
  let resolveStart;
  const operation = () => {
    starts += 1;
    return new Promise(resolve => { resolveStart = resolve; });
  };

  const first = singleFlight(operation);
  const second = singleFlight(operation);
  assert.strictEqual(first, second);
  await Promise.resolve();
  assert.equal(starts, 1);
  resolveStart('socket');
  assert.equal(await first, 'socket');
});

test('allows another WhatsApp start after a prior attempt fails', async () => {
  const singleFlight = createSingleFlight();
  await assert.rejects(singleFlight(() => Promise.reject(new Error('temporary failure'))), /temporary failure/);
  assert.equal(await singleFlight(() => 'recovered'), 'recovered');
});

test('serializes a new lifecycle behind a stale in-flight WhatsApp initialization', async () => {
  const singleFlight = createSingleFlight();
  const starts = [];
  let active = 0;
  let maxActive = 0;
  let finishOld;

  const oldStart = singleFlight(() => {
    starts.push('old');
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise(resolve => {
      finishOld = () => {
        active -= 1;
        resolve('stale');
      };
    });
  }, 1);
  await Promise.resolve();

  const newStart = singleFlight(() => {
    starts.push('new');
    active += 1;
    maxActive = Math.max(maxActive, active);
    active -= 1;
    return 'fresh';
  }, 2);
  await Promise.resolve();
  assert.deepEqual(starts, ['old']);

  finishOld();
  assert.equal(await oldStart, 'stale');
  assert.equal(await newStart, 'fresh');
  assert.deepEqual(starts, ['old', 'new']);
  assert.equal(maxActive, 1);
});

test('backs off exponentially, caps the delay, and resets after a stable connection', () => {
  const backoff = createRetryBackoff({ initialDelayMs: 2_500, maxDelayMs: 10_000, random: () => 0.5 });
  assert.deepEqual([backoff.next(), backoff.next(), backoff.next(), backoff.next()], [2_500, 5_000, 10_000, 10_000]);
  backoff.reset();
  assert.equal(backoff.next(), 2_500);
});
