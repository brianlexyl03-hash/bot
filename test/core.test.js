import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { inTimeRange, validateTimeRange } from '../src/core/schedule.js';
import { handleCommand } from '../src/core/commands.js';

test('validates hour ranges and permits clearing them', () => {
  assert.equal(validateTimeRange('09:00-17:30'),'09:00-17:30');
  assert.equal(validateTimeRange(''),'');
  assert.throws(()=>validateTimeRange('9-5'));
});

test('handles overnight and daytime windows in the selected timezone', () => {
  assert.equal(inTimeRange('22:00-07:00','UTC',DateTime.fromISO('2026-12-08T23:00:00Z')),true);
  assert.equal(inTimeRange('22:00-07:00','UTC',DateTime.fromISO('2026-12-08T08:00:00Z')),false);
  assert.equal(inTimeRange('09:00-17:00','America/New_York',DateTime.fromISO('2026-12-08T15:00:00Z')),true);
});

test('rejects a command context that does not meet the shared adapter contract', async () => {
  await assert.rejects(()=>handleCommand({}),TypeError);
});
