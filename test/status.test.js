import test from 'node:test';
import assert from 'node:assert/strict';
import { statusReactionRecipients } from '../src/wa/status.js';

test('status reaction recipients include the poster and the bot own JID once each', () => {
  const recipients = statusReactionRecipients({ user: { id: 'bot@lid' } }, 'poster@lid');
  assert.deepEqual(recipients, ['poster@lid', 'bot@lid']);
});

test('status reaction recipient list safely omits missing or duplicate JIDs', () => {
  assert.deepEqual(statusReactionRecipients({ user: { id: 'poster@lid' } }, 'poster@lid'), ['poster@lid']);
  assert.deepEqual(statusReactionRecipients({}, 'poster@lid'), ['poster@lid']);
  assert.deepEqual(statusReactionRecipients({}, undefined), []);
});
