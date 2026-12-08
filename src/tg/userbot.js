import { pool } from '../db.js';
import { runOutbound } from '../core/rate-limit.js';

let client;
let Api;

export async function startTelegramUserbot() {
  if (process.env.TG_USERBOT !== '1') return null;
  try {
    if (!process.env.TG_API_ID || !process.env.TG_API_HASH || !process.env.TG_USERBOT_SESSION) {
      throw new Error('TG_API_ID, TG_API_HASH and TG_USERBOT_SESSION are required when TG_USERBOT=1');
    }
    const gramjs = await import('teleproto');
    const { StringSession } = await import('teleproto/sessions');
    Api = gramjs.Api;
    client = new gramjs.TelegramClient(new StringSession(process.env.TG_USERBOT_SESSION), Number(process.env.TG_API_ID), process.env.TG_API_HASH, { connectionRetries: 5 });
    await client.connect();
    if (!await client.checkAuthorization()) throw new Error('TG_USERBOT_SESSION is not authorized');
    console.log('Optional Telegram MTProto userbot connected.');
    return client;
  } catch (error) {
    console.error('Optional Telegram userbot failed to start; bot adapters remain available:',error.message);
    client = null;
    return null;
  }
}

async function limited(action, channel, work) {
  const { rows } = await pool.query("SELECT tenant_id FROM tenant_chats WHERE platform='telegram' AND chat_id=$1 LIMIT 1",[String(channel)]);
  const tenantId = rows[0]?.tenant_id || null;
  return runOutbound({tenantId,scope:tenantId?`tenant:${tenantId}`:`tg-story:${String(channel)}`,platform:'telegram',action,target:String(channel),reason:'owner requested Telegram story operation'},work);
}

export async function postChannelStory(channel, mediaPath, caption = '') {
  if (!client) throw new Error('TG_USERBOT=1 and a valid MTProto session are required to post channel stories');
  const peer = await client.getEntity(channel);
  const check = await client.invoke(new Api.stories.CanSendStory({peer}));
  if (check?.count === 0) throw new Error('Telegram reports no available story slots; check channel boosts and story limits');
  return limited('tg_story_post',channel,async()=>{
    const file = await client.uploadFile({file:mediaPath,workers:1});
    const media = new Api.InputMediaUploadedPhoto({file});
    return client.invoke(new Api.stories.SendStory({
      peer,media,caption:String(caption).slice(0,200),
      privacyRules:[new Api.InputPrivacyValueAllowAll()],
      randomId:BigInt(Date.now()),period:86400
    }));
  });
}

export async function reactToStory(peerId, storyId, emoji = '❤️') {
  if (!client) throw new Error('TG_USERBOT=1 and a valid MTProto session are required for story reactions');
  const peer = await client.getEntity(peerId);
  return limited('tg_story_reaction',peerId,()=>client.invoke(new Api.stories.SendReaction({
    peer,storyId:Number(storyId),reaction:new Api.ReactionEmoji({emoticon:emoji}),addToRecent:true
  })));
}

export async function stopTelegramUserbot() {
  if (client) { try { await client.disconnect(); } catch {} }
  client = null;
}
