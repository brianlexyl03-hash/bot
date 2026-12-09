import test from 'node:test';
import assert from 'node:assert/strict';
import { isWhatsAppChatRepliesEnabled, shouldProcessWhatsAppText } from '../src/wa/messages.js';

test('WhatsApp chat replies are disabled by default and can be explicitly enabled', () => {
  assert.equal(isWhatsAppChatRepliesEnabled(undefined), false);
  assert.equal(isWhatsAppChatRepliesEnabled('false'), false);
  assert.equal(isWhatsAppChatRepliesEnabled('true'), true);
});

test('disabled WhatsApp replies skip ordinary text but still process commands', () => {
  assert.equal(shouldProcessWhatsAppText('Good morning', false), false);
  assert.equal(shouldProcessWhatsAppText('/status off', false), true);
  assert.equal(shouldProcessWhatsAppText('Good morning', true), true);
});
