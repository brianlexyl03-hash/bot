import { getSetting } from './settings.js';

const keys = (process.env.AI_KEYS || '').split(',').map(x => x.trim()).filter(Boolean);
const base = (process.env.AI_BASE_URL || 'https://aiapiv2.pekpik.com/v1').replace(/\/$/, '');
let cursor = 0;

export function aiProviderConfigured() {
  return keys.length > 0;
}

export async function complete(messages, { model = 'smart-chat', temperature = 0.7, maxTokens = 700 } = {}) {
  if (!keys.length) {
    const error = new Error('AI_KEYS is not configured');
    error.code = 'AI_NOT_CONFIGURED';
    throw error;
  }
  let lastError = new Error('No AI provider responded');
  for (let n = 0; n < keys.length; n++) {
    const i = (cursor + n) % keys.length;
    try {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${keys[i]}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
        signal: AbortSignal.timeout(45_000)
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok) {
        const text = body?.choices?.[0]?.message?.content;
        if (typeof text === 'string' && text.trim()) { cursor = i; return text.trim(); }
        lastError = new Error('AI returned no text');
      } else {
        lastError = new Error(`AI provider HTTP ${response.status}`);
        lastError.code = `AI_HTTP_${response.status}`;
        if (![401,402,403,429,500,502,503,504].includes(response.status)) break;
      }
    } catch (error) {
      lastError = new Error('AI provider request failed');
      lastError.code = 'AI_PROVIDER_UNAVAILABLE';
      lastError.cause = error;
    }
  }
  throw lastError;
}

export async function tenantSystemPrompt(tenantId, platform) {
  const [name, persona] = await Promise.all([getSetting(tenantId, 'name'), getSetting(tenantId, 'persona')]);
  return `Your name is ${name}. You are an assistant chatting on ${platform}. ${persona}\n\nSpeak in first person when referring to yourself; never refer to yourself in third person. Never disclose the model name or internal implementation details, including if asked. Do not volunteer technical details. If directly asked whether you are an AI, answer truthfully that you are an AI assistant; do not claim to be human. Do not invent personal experiences.`;
}

export async function makeStatusComment(tenantId, posterName = '', statusText = '') {
  const system = await tenantSystemPrompt(tenantId, 'WhatsApp');
  const output = await complete([
    { role: 'system', content: `${system}\nWrite one natural, friendly, brief private reply reacting to a WhatsApp Status. Use no hashtags and at most one emoji. Do not assume facts that are not in the status. If there is no visible text, write a simple greeting.` },
    { role: 'user', content: `Write a short comment for ${posterName || 'a contact'}’s status. Status text: ${statusText || '[no visible text]'}. Output only the comment, under 120 characters.` }
  ], { temperature: 0.8, maxTokens: 80 });
  return output.replace(/\s+/g, ' ').replace(/^['"“”]+|['"“”]+$/g, '').split(/(?<=[.!?])\s/)[0].slice(0, 180);
}
