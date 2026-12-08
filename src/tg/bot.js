import { Bot, InlineKeyboard } from 'grammy';
import { handleCommand } from '../core/commands.js';
import { runOutbound } from '../core/rate-limit.js';
import { pool } from '../db.js';
import { approveAccessRequest, findTenant } from '../core/tenants.js';

const token = process.env.TG_BOT_TOKEN;
let bot;
let telegramState = token ? 'starting' : 'disabled';
const scopeFor = (tenantId, chatId) => tenantId ? `tenant:${tenantId}` : `anonymous:tg:${String(chatId)}`;

async function send(ctx, { tenantId = null, chatId, text, buttons, action = 'message', reason = 'core reply' }) {
  if (!text) return;
  const keyboard = buttons?.length ? new InlineKeyboard().text(buttons[0][0].text, buttons[0][0].data) : undefined;
  const chunks = String(text).match(/[\s\S]{1,4000}/g) || [];
  for (let i=0;i<chunks.length;i++) {
    const result = await runOutbound({tenantId,scope:scopeFor(tenantId,chatId),platform:'telegram',action,target:String(chatId),reason},
      () => ctx.api.sendMessage(chatId,chunks[i],i===chunks.length-1 && keyboard ? {reply_markup:keyboard} : {}));
    if (!result.sent) break;
  }
}

async function dispatch(ctx, text) {
  let tenantId = await findTenant('telegram',ctx.chat.id);
  const normalized = {
    platform:'telegram', chatId:ctx.chat.id, userId:ctx.from?.id, tenantId, text,
    reply: response => send(ctx,{tenantId:response.tenantId || tenantId,chatId:ctx.chat.id,text:response.text,buttons:response.buttons})
  };
  const result = await handleCommand(normalized);
  tenantId = result?.tenantId || await findTenant('telegram',ctx.chat.id) || tenantId;
  if (result?.broadcastText) {
    const { rows } = await pool.query("SELECT chat_id,tenant_id FROM tenant_chats WHERE platform='telegram'");
    for (const row of rows) await send(ctx,{tenantId:row.tenant_id,chatId:Number(row.chat_id),text:result.broadcastText,reason:'owner broadcast'}).catch(()=>{});
  }
  if (result?.text) await send(ctx,{tenantId:result.tenantId || tenantId,chatId:ctx.chat.id,text:result.text,buttons:result.buttons});
}

export async function startTelegram() {
  if (!token) {
    telegramState = 'disabled';
    console.warn('TG_BOT_TOKEN is unset; Telegram adapter is disabled.');
    return null;
  }
  telegramState = 'starting';
  bot = new Bot(token);
  bot.command('start', ctx => dispatch(ctx,ctx.message.text));
  bot.on('message:text', ctx => dispatch(ctx,ctx.message.text));
  bot.on('callback_query:data', async ctx => {
    const data = ctx.callbackQuery.data || '';
    await runOutbound({scope:`telegram-callback:${ctx.from.id}`,platform:'telegram',action:'callback_ack',target:String(ctx.from.id),reason:'acknowledge interactive command'},()=>ctx.answerCallbackQuery());
    if (data.startsWith('approve-request:')) {
      const id = data.slice('approve-request:'.length);
      const isOwner = (process.env.OWNER_JIDS || '').split(',').map(x=>x.trim()).includes(String(ctx.from.id));
      if (!isOwner) return send(ctx,{tenantId:null,chatId:ctx.chat.id,text:'Owner only.'});
      const { rows } = await pool.query("SELECT id,contact,platform FROM access_requests WHERE id=$1 AND status='pending'",[id]);
      if (!rows.length) return send(ctx,{tenantId:null,chatId:ctx.chat.id,text:'Request is no longer pending.'});
      const code = await approveAccessRequest(id,ctx.from.id);
      if (!code) return send(ctx,{tenantId:null,chatId:ctx.chat.id,text:'Request is no longer pending.'});
      return send(ctx,{tenantId:null,chatId:ctx.chat.id,text:`Approved. One-time invite code for ${rows[0].contact}: ${code}`,action:'owner_approval',reason:'owner approved access request'});
    }
    return dispatch(ctx, data);
  });
  bot.catch(error => console.error('Telegram handler failed:',error));
  try {
    await bot.start({ onStart: info => { telegramState = 'connected'; console.log(`Telegram polling started as @${info.username}`); } });
  } catch (error) {
    telegramState = 'failed';
    throw error;
  }
  telegramState = 'stopped';
  return bot;
}

export function getTelegramBot() { return bot; }
export function getTelegramState() { return telegramState; }
export async function stopTelegram() { if (bot) await bot.stop(); telegramState = 'stopped'; }
