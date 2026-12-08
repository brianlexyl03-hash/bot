import 'dotenv/config';
import express from 'express';
import { pool, runMigrations, closeDb } from './db.js';
import { connectWhatsApp, getWhatsAppSocket, stopWhatsApp } from './wa/connect.js';
import { startTelegram, getTelegramBot, getTelegramState, stopTelegram } from './tg/bot.js';
import { startTelegramUserbot, stopTelegramUserbot } from './tg/userbot.js';
import { accessRouter } from './http/access.js';
import { startReminderWorker } from './core/reminders.js';
import { runOutbound } from './core/rate-limit.js';
import { sendWhatsApp } from './wa/messages.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended:false, limit:'32kb' }));
app.use(express.json({ limit:'32kb' }));
app.get('/health',async(_req,res)=>{
  try {
    await pool.query('SELECT 1');
    const sock=getWhatsAppSocket();
    const waState=process.env.WA_SESSION_ID ? (sock?.ws?.readyState===1?'connected':'starting') : 'disabled';
    res.status(200).json({ok:true,service:'assistant',database:'connected',whatsapp:waState,telegram:getTelegramState()});
  } catch { res.status(503).json({ok:false,service:'assistant'}); }
});
app.use(accessRouter);

const port=Number(process.env.PORT||3000);
let server;
let stopReminders=()=>{};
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

async function shutdown(signal) {
  console.log(`${signal} received; shutting down`);
  stopReminders();
  stopWhatsApp();
  await stopTelegram().catch(()=>{});
  await stopTelegramUserbot().catch(()=>{});
  if (server) await new Promise(resolve=>server.close(resolve));
  await closeDb();
  process.exit(0);
}
process.once('SIGINT',()=>shutdown('SIGINT'));
process.once('SIGTERM',()=>shutdown('SIGTERM'));

async function main() {
  await runMigrations();
  server=app.listen(port,'0.0.0.0',()=>console.log(`HTTP server listening on ${port}`));
  stopReminders=startReminderWorker(deliverReminder);
  if (process.env.WA_SESSION_ID) await connectWhatsApp();
  else console.warn('WA_SESSION_ID is unset; WhatsApp adapter is disabled.');
  startTelegram().catch(error=>console.error('Telegram adapter stopped:',error));
  startTelegramUserbot().catch(error=>console.error('Optional Telegram userbot stopped:',error));
}
main().catch(error=>{
  console.error('Startup failed:',error);
  process.exitCode=1;
});
