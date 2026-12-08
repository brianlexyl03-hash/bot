import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { inTimeRange, validateTimeRange } from '../src/core/schedule.js';
import { handleCommand } from '../src/core/commands.js';
import { deriveTelegramWebhookSecret, isTelegramWebhookSecretValid } from '../src/tg/bot.js';
import { releaseBotRuntimeLock, tryAcquireBotRuntimeLock } from '../src/core/runtime-lock.js';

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

test('authenticates Telegram webhooks without exposing the bot token', () => {
  const secret=deriveTelegramWebhookSecret('unit-test-token');
  assert.match(secret,/^[a-f0-9]{64}$/);
  assert.notEqual(secret,'unit-test-token');
  assert.equal(isTelegramWebhookSecretValid(secret,secret),true);
  assert.equal(isTelegramWebhookSecretValid(secret,`${secret}x`),false);
  assert.equal(isTelegramWebhookSecretValid(secret,''),false);
});

test('does not start a second bot runtime when another process holds the lock', async () => {
  let releases=0;
  const client={query:async()=>({rows:[{acquired:false}]}),release:()=>{releases++;}};
  const pool={connect:async()=>client};

  assert.equal(await tryAcquireBotRuntimeLock(pool),null);
  assert.equal(releases,1);
});

test('keeps the runtime-lock connection until explicitly released', async () => {
  let releases=0;
  const queries=[];
  const client={
    query:async(sql)=>{queries.push(sql);return{rows:[{acquired:true}]};},
    release:()=>{releases++;}
  };
  const pool={connect:async()=>client};

  assert.equal(await tryAcquireBotRuntimeLock(pool),client);
  assert.equal(releases,0);
  await releaseBotRuntimeLock(client);
  assert.equal(releases,1);
  assert.match(queries[0],/pg_try_advisory_lock/);
  assert.match(queries[1],/pg_advisory_unlock/);
});
