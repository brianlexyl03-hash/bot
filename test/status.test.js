import test from 'node:test';
import assert from 'node:assert/strict';
import { statusReactionArgs, statusReactionRecipients } from '../src/wa/status.js';

test('status reaction uses Baileys content and options arguments', () => {
  const key = { remoteJid: 'status@broadcast', id: 'status-id', participant: 'poster@lid' };
  const [content, options] = statusReactionArgs({ user: { id: 'bot:1@lid' } }, 'poster@lid', key, '\u2764\ufe0f');
  assert.deepEqual(content, { react: { text: '\u2764\ufe0f', key } });
  assert.deepEqual(options, { statusJidList: ['poster@lid', 'bot:1@lid'] });
  assert.equal('statusJidList' in content, false);
});

test('LID status recipients use the bot LID, not its phone-number JID', () => {
  const recipients = statusReactionRecipients({ user: { id: '254700000000:1@s.whatsapp.net', lid: '275900000000001:1@lid' } }, '275800000000002:3@lid');
  assert.deepEqual(recipients, ['275800000000002:3@lid', '275900000000001:1@lid']);
});

test('PN status recipients use the bot PN, not its LID', () => {
  const recipients = statusReactionRecipients({ user: { id: '275900000000001:1@lid', phoneNumber: '254700000000:1@s.whatsapp.net' } }, '254711111111:2@s.whatsapp.net');
  assert.deepEqual(recipients, ['254711111111:2@s.whatsapp.net', '254700000000:1@s.whatsapp.net']);
});

test('status reaction recipient list safely omits missing or duplicate JIDs', () => {
  assert.deepEqual(statusReactionRecipients({ user: { id: 'poster@lid' } }, 'poster@lid'), ['poster@lid']);
  assert.deepEqual(statusReactionRecipients({}, 'poster@lid'), ['poster@lid']);
  assert.deepEqual(statusReactionRecipients({}, undefined), []);
  assert.deepEqual(statusReactionRecipients({ user: { id: 'bot@lid' } }, 'status@broadcast'), ['status@broadcast']);
});
