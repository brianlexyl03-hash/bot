import test from 'node:test';
import assert from 'node:assert/strict';
import { statusReactionArgs, statusReactionRecipients } from '../src/wa/status.js';

test('status reaction uses Baileys content and options arguments', () => {
  const key = { remoteJid: 'status@broadcast', id: 'status-id', participant: 'poster@lid' };
  const [content, options] = statusReactionArgs({ user: { id: 'bot@lid' } }, 'poster@lid', key, '\u2764\ufe0f');
  assert.deepEqual(content, { react: { text: '\u2764\ufe0f', key } });
  assert.deepEqual(options, { statusJidList: ['poster@lid', 'bot@lid'] });
  assert.equal('statusJidList' in content, false);
});

test('status reaction recipient list safely omits missing or duplicate JIDs', () => {
  assert.deepEqual(statusReactionRecipients({ user: { id: 'poster@lid' } }, 'poster@lid'), ['poster@lid']);
  assert.deepEqual(statusReactionRecipients({}, 'poster@lid'), ['poster@lid']);
  assert.deepEqual(statusReactionRecipients({}, undefined), []);
});
