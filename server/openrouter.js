// OpenRouter client: one API key gives access to any model (Gemini, GPT, Claude, Qwen-VL, Llama...).
// Uses the OpenAI-compatible chat completions endpoint with image_url data URLs for camera frames.
import { db, saveDb } from './db.js';
import { APP_NAME } from './config.js';

const BASE = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
let modelCache = { at: 0, list: [] };

function headers(key) {
  const k = key || db.settings.openrouter.apiKey || process.env.OPENROUTER_API_KEY;
  if (!k) throw new Error('OpenRouter API key is not set. Add it in Settings → AI models.');
  return {
    Authorization: `Bearer ${k}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': db.settings.openrouter.referer || 'http://localhost',
    'X-Title': APP_NAME
  };
}

export const hasKey = () => !!(db.settings.openrouter.apiKey || process.env.OPENROUTER_API_KEY);

export async function listModels(force = false) {
  if (!force && Date.now() - modelCache.at < 3600e3 && modelCache.list.length) return modelCache.list;
  const res = await fetch(`${BASE}/models`, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`OpenRouter models: HTTP ${res.status}`);
  const { data } = await res.json();
  const list = data.map(m => ({
    id: m.id, name: m.name, context: m.context_length,
    vision: (m.architecture?.input_modalities || []).includes('image') || /image/.test(m.architecture?.modality || ''),
    promptPrice: Number(m.pricing?.prompt || 0) * 1e6,       // USD per 1M input tokens
    completionPrice: Number(m.pricing?.completion || 0) * 1e6,
    imagePrice: Number(m.pricing?.image || 0)
  })).sort((a, b) => a.name.localeCompare(b.name));
  modelCache = { at: Date.now(), list };
  return list;
}

function track(usage, ok) {
  const u = db.usage, day = new Date().toISOString().slice(0, 10);
  u.calls++; if (!ok) u.errors++;
  const d = u.byDay[day] || (u.byDay[day] = { calls: 0, errors: 0, tokens: 0, cost: 0 });
  d.calls++; if (!ok) d.errors++;
  if (usage) {
    u.promptTokens += usage.prompt_tokens || 0; u.completionTokens += usage.completion_tokens || 0;
    d.tokens += usage.total_tokens || 0;
    if (typeof usage.cost === 'number') { u.cost += usage.cost; d.cost += usage.cost; }
  }
  const days = Object.keys(u.byDay).sort(); while (days.length > 60) delete u.byDay[days.shift()];
  saveDb(2000);
}

// messages: OpenAI-style. images: optional JPEG buffers attached to the last user message.
export async function chat({ messages, model, json = false, maxTokens, temperature, images = [], key } = {}) {
  const cfg = db.settings.openrouter;
  const msgs = structuredClone(messages);
  if (images.length) {
    const last = msgs[msgs.length - 1];
    const parts = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
    for (const img of images) parts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + img.toString('base64') } });
    last.content = parts;
  }
  const body = {
    model: model || cfg.model, messages: msgs,
    max_tokens: maxTokens ?? cfg.maxTokens, temperature: temperature ?? cfg.temperature,
    // Reasoning ("thinking") models count their reasoning against max_tokens and can spend all of it before
    // answering: keep reasoning short and out of the reply. Models without reasoning ignore this.
    reasoning: { effort: 'low', exclude: true },
    usage: { include: true }
  };
  if (json && cfg.jsonMode) body.response_format = { type: 'json_object' };
  const send = async b => {
    const res = await fetch(`${BASE}/chat/completions`, { method: 'POST', headers: headers(key), body: JSON.stringify(b), signal: AbortSignal.timeout(90000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const msg = data.error?.message || `HTTP ${res.status}`;
      const err = new Error(`OpenRouter: ${msg}`); err.status = res.status || data.error?.code; throw err;
    }
    return data;
  };
  let data;
  try {
    try { data = await send(body); }
    catch (e) {
      // Some providers reject response_format; retry once without it.
      if (body.response_format && (e.status === 400 || /response_format|json/i.test(e.message))) { delete body.response_format; data = await send(body); }
      else throw e;
    }
  } catch (e) { track(null, false); throw e; }
  track(data.usage, true);
  const choice = data.choices?.[0] || {}, raw = choice.message?.content ?? '';
  const text = Array.isArray(raw) ? raw.map(p => p.text || '').join('') : String(raw);
  // An empty reply is an error, not an empty scene: say why so the operator can fix the model or the limit.
  if (!text.trim()) {
    const used = data.usage?.completion_tokens, thought = data.usage?.completion_tokens_details?.reasoning_tokens;
    throw new Error(`OpenRouter: ${data.model || body.model} returned an empty answer` + (choice.finish_reason === 'length'
      ? ` (it used the whole ${body.max_tokens}-token reply limit${thought ? `, ${thought} of ${used} tokens on reasoning` : ''}). Raise "Max output tokens" in Settings → AI models or pick a model without reasoning.`
      : ` (finish reason: ${choice.finish_reason || 'none'}). Try again or pick another vision model.`));
  }
  return { text, usage: data.usage, model: data.model };
}

// Pull the first JSON object out of a model reply (handles ``` fences and chatter).
export function parseJson(text) {
  const t = String(text || '').replace(/```(?:json)?/gi, '');
  const s = t.indexOf('{'), e = t.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('Model reply had no JSON');
  return JSON.parse(t.slice(s, e + 1));
}

export async function testKey(key) {
  const res = await fetch(`${BASE}/key`, { headers: headers(key), signal: AbortSignal.timeout(15000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.data || data;
}
