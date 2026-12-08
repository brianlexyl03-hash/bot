import { createHash, timingSafeEqual } from 'node:crypto';
import { Bot, InlineKeyboard } from 'grammy';
import { handleCommand } from '../core/commands.js';
import { runOutbound } from '../core/rate-limit.js';
import { pool } from '../db.js';
import { approveAccessRequest, findTenant } from '../core/tenants.js';

const token = process.env.TG_BOT_TOKEN;
const WEBHOOK_PATH = '/telegram/webhook';
let bot;
let telegramState = token ? 'starting' : 'disabled';
let webhookSecret;
let webhookActive = false;
let pollingActive = false;
const failedWebhookUpdates = new Set();

const scopeFor = (tenantId, chatId) => tenantId ? `tenant:${tenantId}` : `anonymous:tg:${String(chatId)}`;
const safeError = error => ({ name: error?.name || 'Error', code: error?.code || error?.error_code });

export function deriveTelegramWebhookSecret(botToken) {
  return createHash('sha256').update(`telegram-webhook:${botToken}`).digest('hex');
}

export function isTelegramWebhookSecretValid(expected, received) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(received || ''), 'utf8');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

async function send(ctx, { tenantId = null, chatId, text, buttons, action = 'message', reason = 'core reply' }) {
  if (!text) return { sent: false, reason: 'empty message' };
  const keyboard = buttons?.length ? new InlineKeyboard().text(buttons[0][0].text, buttons[0][0].data) : undefined;
  const chunks = String(text).match(/[\s\S]{1,4000}/g) || [];
  for (let i = 0; i < chunks.length; i++) {
    let result;
    try {
      result = await runOutbound(
        { tenantId, scope: scopeFor(tenantId, chatId), platform: 'telegram', action, target: String(chatId), reason },
        () => ctx.api.sendMessage(chatId, chunks[i], i === chunks.length - 1 && keyboard ? { reply_markup: keyboard } : {})
      );
    } catch (error) {
      console.error('Telegram outbound send failed', safeError(error));
      throw error;
    }
    if (!result.sent) {
      console.warn('Telegram outbound reply skipped by persisted rate limiter', { action, reason: result.reason });
      return result;
    }
  }
  return { sent: true };
}

async function dispatch(ctx, text) {
  let tenantId = null;
  let replied = false;
  try {
    tenantId = await findTenant('telegram', ctx.chat.id);
    const normalized = {
      platform: 'telegram', chatId: ctx.chat.id, userId: ctx.from?.id, tenantId, text,
      reply: response => send(ctx, { tenantId: response.tenantId || tenantId, chatId: ctx.chat.id, text: response.text, buttons: response.buttons })
    };
    const result = await handleCommand(normalized);
    tenantId = result?.tenantId || await findTenant('telegram', ctx.chat.id) || tenantId;
    if (result?.broadcastText) {
      const { rows } = await pool.query("SELECT chat_id,tenant_id FROM tenant_chats WHERE platform='telegram'");
      for (const row of rows) {
        await send(ctx, { tenantId: row.tenant_id, chatId: Number(row.chat_id), text: result.broadcastText, reason: 'owner broadcast' }).catch(error => {
          console.error('Telegram broadcast delivery failed', safeError(error));
        });
      }
    }
    if (result?.text) {
      const delivery = await send(ctx, { tenantId: result.tenantId || tenantId, chatId: ctx.chat.id, text: result.text, buttons: result.buttons });
      replied = delivery?.sent === true;
      if (!replied) {
        const error = new Error('Telegram reply was not delivered');
        error.code = delivery?.reason === 'rate limit' ? 'RATE_LIMITED' : 'UNAVAILABLE';
        throw error;
      }
    }
  } catch (error) {
    console.error('Telegram update handling failed', safeError(error));
    if (replied || !ctx.chat?.id) return;
    try {
      const fallback = await send(ctx, {
        tenantId,
        chatId: ctx.chat.id,
        text: 'I could not process that message right now. Please try again shortly.',
        action: 'error_reply',
        reason: 'safe fallback after update failure'
      });
      if (fallback?.sent) return;
    } catch (sendError) {
      console.error('Telegram fallback reply failed', safeError(sendError));
    }
    throw error;
  }
}

export async function handleTelegramWebhook(update, presentedSecret) {
  if (!bot || !webhookActive) return 503;
  if (!isTelegramWebhookSecretValid(webhookSecret, presentedSecret)) return 401;
  const updateId = update?.update_id;
  if (Number.isInteger(updateId)) failedWebhookUpdates.delete(updateId);
  try {
    await bot.handleUpdate(update);
    return Number.isInteger(updateId) && failedWebhookUpdates.delete(updateId) ? 500 : 200;
  } catch (error) {
    console.error('Telegram webhook update failed', safeError(error));
    return 500;
  }
}

export async function startTelegram() {
  if (!token) {
    telegramState = 'disabled';
    console.warn('TG_BOT_TOKEN is unset; Telegram adapter is disabled.');
    return null;
  }
  telegramState = 'starting';
  webhookActive = false;
  pollingActive = false;
  failedWebhookUpdates.clear();
  bot = new Bot(token);
  bot.command('start', ctx => dispatch(ctx, ctx.message.text));
  bot.on('message:text', ctx => dispatch(ctx, ctx.message.text));
  bot.on('callback_query:data', async ctx => {
    const data = ctx.callbackQuery.data || '';
    await runOutbound({ scope: `telegram-callback:${ctx.from.id}`, platform: 'telegram', action: 'callback_ack', target: String(ctx.from.id), reason: 'acknowledge interactive command' }, () => ctx.answerCallbackQuery());
    if (data.startsWith('approve-request:')) {
      const id = data.slice('approve-request:'.length);
      const isOwner = (process.env.OWNER_JIDS || '').split(',').map(x => x.trim()).includes(String(ctx.from.id));
      if (!isOwner) return send(ctx, { tenantId: null, chatId: ctx.chat.id, text: 'Owner only.' });
      const { rows } = await pool.query("SELECT id,contact,platform FROM access_requests WHERE id=$1 AND status='pending'", [id]);
      if (!rows.length) return send(ctx, { tenantId: null, chatId: ctx.chat.id, text: 'Request is no longer pending.' });
      const code = await approveAccessRequest(id, ctx.from.id);
      if (!code) return send(ctx, { tenantId: null, chatId: ctx.chat.id, text: 'Request is no longer pending.' });
      return send(ctx, { tenantId: null, chatId: ctx.chat.id, text: `Approved. One-time invite code for ${rows[0].contact}: ${code}`, action: 'owner_approval', reason: 'owner approved access request' });
    }
    return dispatch(ctx, data);
  });
  bot.catch(({ ctx, error }) => {
    console.error('Telegram handler failed', safeError(error));
    const updateId = ctx?.update?.update_id;
    if (webhookActive && Number.isInteger(updateId)) failedWebhookUpdates.add(updateId);
  });

  const externalUrl = process.env.RENDER_EXTERNAL_URL?.trim();
  if (externalUrl) {
    try {
      await bot.init();
      const webhookUrl = new URL(WEBHOOK_PATH, externalUrl).toString();
      webhookSecret = deriveTelegramWebhookSecret(token);
      await bot.api.setWebhook(webhookUrl, { secret_token: webhookSecret });
      webhookActive = true;
      telegramState = 'connected';
      console.log('Telegram webhook registered for inbound updates.');
      return bot;
    } catch (error) {
      webhookActive = false;
      telegramState = 'failed';
      console.error('Telegram webhook setup failed', safeError(error));
      throw error;
    }
  }

  try {
    pollingActive = true;
    await bot.start({ onStart: info => { telegramState = 'connected'; console.log(`Telegram polling started as @${info.username}`); } });
  } catch (error) {
    pollingActive = false;
    telegramState = 'failed';
    throw error;
  }
  telegramState = 'stopped';
  return bot;
}

export function getTelegramBot() { return bot; }
export function getTelegramState() { return telegramState; }
export async function stopTelegram() {
  if (bot && pollingActive) await bot.stop();
  pollingActive = false;
  webhookActive = false;
  webhookSecret = undefined;
  telegramState = 'stopped';
}
