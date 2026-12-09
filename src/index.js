import 'dotenv/config';
import express from 'express';
import { pool, runMigrations, closeDb } from './db.js';
import { connectWhatsApp, getWhatsAppSocket, getWhatsAppState, stopWhatsApp } from './wa/connect.js';
import { startTelegram, getTelegramBot, getTelegramState, stopTelegram, handleTelegramWebhook } from './tg/bot.js';
import { startTelegramUserbot, stopTelegramUserbot } from './tg/userbot.js';
import { accessRouter } from './http/access.js';
import { startReminderWorker } from './core/reminders.js';
import { runOutbound } from './core/rate-limit.js';
import { aiProviderConfigured } from './core/ai.js';
import { sendWhatsApp } from './wa/messages.js';
import { releaseBotRuntimeLock, tryAcquireBotRuntimeLock } from './core/runtime-lock.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended:false, limit:'32kb' }));
app.use(express.json({ limit:'32kb' }));
app.get('/health',async(_req,res)=>{
  try {
    await pool.query('SELECT 1');
    const waState=process.env.WA_SESSION_ID ? getWhatsAppState() : 'disabled';
    res.status(200).json({ok:true,service:'assistant',database:'connected',whatsapp:waState,telegram:getTelegramState(),aiProvider:aiProviderConfigured()?'configured':'missing_key'});
  } catch { res.status(503).json({ok:false,service:'assistant'}); }
});
app.post('/telegram/webhook',async(req,res)=>{
  const status=await handleTelegramWebhook(req.body,req.get('x-telegram-bot-api-secret-token'));
  res.sendStatus(status);
});
app.use(accessRouter);

const port=Number(process.env.PORT||3000);
let server;
let stopReminders=()=>{};
let runtimeLockClient;
let runtimeLockRetryTimer;
let runtimeLockWaitLogged=false;
let shuttingDown=false;
const RUNTIME_LOCK_RETRY_MS=5_000;

async function deliverReminder(job) {
  if (job.platform==='whatsapp') {
    const sock=getWhatsAppSocket();
    if (!sock) { const error=new Error('WhatsApp is not connected'); error.code='UNAVAILABLE'; throw error; }
    const result=await sendWhatsApp(sock,{tenantId:job.tenant_id,chatId:job.chat_id,text:`Reminder: ${job.body}`,reason:'due reminder'});
    if (!result?.sent) { const error=new Error('Reminder was rate limited'); error.code='RATE_LIMITED'; throw error; }
    return;
  }
  if (job.platform==='telegram') {
    const bot=getTelegramBot();
    if (!bot) { const error=new Error('Telegram adapter is not running'); error.code='UNAVAILABLE'; throw error; }
    const result=await runOutbound({tenantId:job.tenant_id,scope:`tenant:${job.tenant_id}`,platform:'telegram',action:'reminder',target:job.chat_id,reason:'due reminder'},
      ()=>bot.api.sendMessage(Number(job.chat_id),`Reminder: ${job.body}`));
    if (!result.sent) { const error=new Error('Reminder was rate limited'); error.code='RATE_LIMITED'; throw error; }
    return;
  }
  throw new Error(`Unsupported reminder platform: ${job.platform}`);
}

function scheduleRuntimeLockRetry() {
  if (shuttingDown || runtimeLockRetryTimer) return;
  runtimeLockRetryTimer=setTimeout(()=>{
    runtimeLockRetryTimer=undefined;
    claimRuntimeLock().catch(error=>console.error('Runtime lock retry failed:',error));
  },RUNTIME_LOCK_RETRY_MS);
  runtimeLockRetryTimer.unref?.();
}

async function claimRuntimeLock() {
  if (shuttingDown || runtimeLockClient) return;
  let client;
  try {
    client=await tryAcquireBotRuntimeLock(pool);
  } catch (error) {
    console.error('Could not acquire bot runtime lock; adapters remain stopped and will retry:',error);
    scheduleRuntimeLockRetry();
    return;
  }
  if (!client) {
    if (!runtimeLockWaitLogged) {
      console.warn('Another process owns the bot runtime lock; this instance will not start platform adapters.');
      runtimeLockWaitLogged=true;
    }
    scheduleRuntimeLockRetry();
    return;
  }

  runtimeLockClient=client;
  runtimeLockWaitLogged=false;
  client.on('error',error=>{
    console.error('Bot runtime lock connection failed; shutting down to prevent duplicate adapters:',error);
    void shutdown('runtime lock connection lost');
  });
  console.log('Bot runtime lock acquired; starting platform adapters.');
  stopReminders=startReminderWorker(deliverReminder);
  if (process.env.WA_SESSION_ID) await connectWhatsApp();
  else console.warn('WA_SESSION_ID is unset; WhatsApp adapter is disabled.');
  startTelegram().catch(error=>console.error('Telegram adapter stopped:',error));
  startTelegramUserbot().catch(error=>console.error('Optional Telegram userbot stopped:',error));
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown=true;
  console.log(`${signal} received; shutting down`);
  clearTimeout(runtimeLockRetryTimer);
  runtimeLockRetryTimer=undefined;
  stopReminders();
  stopWhatsApp();
  await stopTelegram().catch(()=>{});
  await stopTelegramUserbot().catch(()=>{});
  if (server) await new Promise(resolve=>server.close(resolve));
  if (runtimeLockClient) {
    const client=runtimeLockClient;
    runtimeLockClient=undefined;
    await releaseBotRuntimeLock(client).catch(error=>console.warn('Could not release bot runtime lock cleanly:',error));
  }
  await closeDb();
  process.exit(0);
}
process.once('SIGINT',()=>shutdown('SIGINT'));
process.once('SIGTERM',()=>shutdown('SIGTERM'));

async function main() {
  await runMigrations();
  console.info(`AI provider credentials: ${aiProviderConfigured() ? 'configured' : 'missing AI_KEYS'}`);
  server=app.listen(port,'0.0.0.0',()=>console.log(`HTTP server listening on ${port}`));
  await claimRuntimeLock();
}
main().catch(error=>{
  console.error('Startup failed:',error);
  process.exitCode=1;
});
