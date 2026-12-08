import { Router } from 'express';
import { createHash } from 'node:crypto';
import { pool } from '../db.js';
import { runOutbound } from '../core/rate-limit.js';
import { getTelegramBot } from '../tg/bot.js';
import { getWhatsAppSocket } from '../wa/connect.js';
import { sendWhatsApp } from '../wa/messages.js';

const escapeHtml = s => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const accessRouter = Router();

accessRouter.get('/',(_req,res)=>res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Assistant access</title><style>body{font:16px system-ui;max-width:680px;margin:10vh auto;padding:24px;color:#18202a;background:#f5f7fa}main{background:white;padding:32px;border-radius:16px;box-shadow:0 6px 28px #18202a12}input,button{font:inherit;padding:12px;border:1px solid #ccd3dc;border-radius:8px}input{width:100%;box-sizing:border-box;margin:8px 0 16px}button{background:#1b73e8;color:white;border:0;cursor:pointer}</style><main><h1>Personal assistant</h1><p>Chat across WhatsApp and Telegram, customize its name and persona, and set reminders. Access is invite-only.</p><form method="post" action="/request"><label>Your WhatsApp number or Telegram username</label><input name="contact" required maxlength="120" autocomplete="off"><button type="submit">Request access</button></form></main></html>`));

accessRouter.post('/request',async(req,res)=>{
  const contact=String(req.body?.contact||'').trim().slice(0,120);
  if (!contact || /[<>\r\n]/.test(contact)) return res.status(400).send('Enter a valid contact.');
  const address=String(req.socket.remoteAddress||'unknown').slice(0,128);
  const ipHash=createHash('sha256').update(address).digest('hex');
  const submission=await runOutbound({scope:`access-request:${ipHash}`,platform:'web',action:'access_request',target:'web-form',reason:'public access request submitted',capacity:5,windowSeconds:86400},async()=>{
    const {rows}=await pool.query("INSERT INTO access_requests(contact,platform) VALUES($1,'web') RETURNING id",[contact]);
    return rows[0].id;
  });
  if (!submission.sent) return res.status(429).type('text').send('Too many requests. Please try again later.');
  const id=submission.result;
  const text=`Access request #${id}\nContact: ${contact}`;
  const ownerIds=(process.env.OWNER_JIDS||'').split(',').map(x=>x.trim()).filter(Boolean);
  const tg=getTelegramBot();
  for (const owner of ownerIds) {
    if (/^\d+$/.test(owner) && tg) {
      await runOutbound({scope:'owner-access-requests',platform:'telegram',action:'access_request_notice',target:owner,reason:'new website access request',capacity:20},
        ()=>tg.api.sendMessage(Number(owner),text,{reply_markup:{inline_keyboard:[[{text:'Approve and mint code',callback_data:`approve-request:${id}`}]]}})).catch(error=>console.error('Could not notify Telegram owner:',error.message));
    } else if (owner.includes('@') && getWhatsAppSocket()) {
      await sendWhatsApp(getWhatsAppSocket(),{chatId:owner,text,buttons:[[{text:'Approve and mint code',data:`/approve ${id}`}]],action:'access_request_notice',reason:'new website access request'}).catch(error=>console.error('Could not notify WhatsApp owner:',error.message));
    }
  }
  res.type('html').send('<!doctype html><meta charset="utf-8"><title>Request sent</title><p>Your access request has been sent to the owner.</p>');
});
