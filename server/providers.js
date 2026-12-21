// AI providers besides OpenRouter, called directly with their own keys (Settings → AI models → AI providers):
// any OpenAI-compatible server (OpenAI, Azure-style gateways, Groq, Ollama, LM Studio, vLLM…), Google Gemini and
// Anthropic Claude. A model id "<provider>:<model>" (openai:gpt-4.1, google:gemini-2.5-flash,
// anthropic:claude-opus-5-5) goes to that provider; any other id is an OpenRouter model (openrouter.js chat()).
// The vision model server (modelserver.js: one machine with a graphics card for every site, README "Vision model
// server") is one more provider, `local` (local:<model>, config.js LOCAL_AI_MODEL): no key of a site's own and no
// cost a call.
// Every sender takes the same request and returns { text, usage, model, finish } with OpenAI-style usage, so
// openrouter.js tracks spend and reports errors the same way for all of them.
import Anthropic from '@anthropic-ai/sdk';
import { siteSettings } from './db.js';
import { sameHost, isMasked } from './shared.js';
import { LOCAL_AI_PARALLEL } from './config.js';
import { call, hasModelServer, modelRunning, modelStatus, onModelStop } from './modelserver.js';

export const PROVIDERS = {
  openai: { label: 'OpenAI-compatible', keyUrl: 'https://platform.openai.com/api-keys' },
  google: { label: 'Google Gemini', keyUrl: 'https://aistudio.google.com/apikey' },
  anthropic: { label: 'Anthropic Claude', keyUrl: 'https://platform.claude.com/settings/keys' },
  // keyless: it has no key and no settings of a site's own (the pages show its state instead of a key field). It
  // can be called once a model server is set up (providerReady).
  local: { label: 'Vision model server', keyUrl: '', keyless: true }
};
// Every provider a site can set up, OpenRouter with the direct ones, as Settings lists them (A to Z). None is the
// default: a site starts with no key and no model, and uses only the providers it has a key for.
export const ALL_PROVIDERS = Object.fromEntries(Object.entries({ ...PROVIDERS, openrouter: { label: 'OpenRouter', keyUrl: 'https://openrouter.ai/keys' } })
  .sort(([, a], [, b]) => a.label.localeCompare(b.label)));
export const providerLabel = p => ALL_PROVIDERS[p]?.label || p;
const GOOGLE_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const TIMEOUT = 90000;
// The model server answers on a graphics card, in about a second; the limit covers the waits around it: its own line
// when several sites ask at once, and on a card the host shares in time with other customers (Hostinger's GPU
// servers) their turns, about 75 s each, measured (README "Vision model server"). A camera keeps one look at a time
// (analyzer.js w.busy), so a long wait holds up only its own camera.
const LOCAL = { timeout: 5 * 60e3, tag: 'local' };

// "anthropic:claude-opus-5-5" -> { provider: 'anthropic', id: 'claude-opus-5-5' }; OpenRouter ids have no such prefix.
export function splitModel(model) {
  const m = /^(openai|google|anthropic|local):(.+)$/.exec(String(model || ''));
  return m ? { provider: m[1], id: m[2] } : { provider: 'openrouter', id: String(model || '') };
}

// A provider's saved settings in one site, with an unsaved key or base URL from the form (tests) taking priority.
// Only the OpenAI-compatible provider has a base URL of its own. Its saved key goes only to the host it was saved
// for (shared.js sameHost): a test of another base URL needs the key typed, or runs without one.
export function providerConfig(siteId, p, over = {}) {
  if (p === 'local') return LOCAL;
  const c = siteSettings(siteId).providers?.[p] || {}, own = p === 'openai';
  const typed = over.apiKey && !isMasked(over.apiKey) ? String(over.apiKey).trim() : '';
  const baseUrl = String((own && over.baseUrl) || c.baseUrl || '').trim().replace(/\/$/, '');
  const keep = !own || sameHost(openaiBase(c), baseUrl || openaiBase(c));
  return { ...c, apiKey: typed || (keep ? c.apiKey || '' : ''), baseUrl };
}
// Configured = can be called: a key (an OpenAI-compatible server beside this one, such as Ollama, may need only an
// address). OpenRouter's key is kept with the site's model settings (db.js openrouter.apiKey).
export const providerReady = (siteId, p) => {
  if (p === 'local') return hasModelServer();
  if (p === 'openrouter') return !!siteSettings(siteId).openrouter.apiKey;
  const c = providerConfig(siteId, p); return p === 'openai' ? !!(c.apiKey || c.baseUrl && !/api\.openai\.com/.test(c.baseUrl)) : !!c.apiKey;
};
export const readyProviders = siteId => Object.keys(PROVIDERS).filter(p => providerReady(siteId, p));

const fail = (msg, status) => Object.assign(new Error(msg), { status });
const b64 = img => img.toString('base64');
// The request as plain parts: system text, and the conversation with the images on the last user message.
function parts(messages, images) {
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const turns = messages.filter(m => m.role !== 'system').map(m => ({ role: m.role, text: String(m.content), images: [] }));
  if (images.length && turns.length) turns[turns.length - 1].images = images;
  return { system, turns };
}

// The output limit to send: models that think count their thinking against it and can spend the whole limit before
// answering, which cuts the answer off (a frame's objects, boxes and rule verdicts). So the limit is at least
// MIN_REPLY_ROOM; a model stops when its answer ends, so this costs nothing extra for models that do not think.
const MIN_REPLY_ROOM = 4096;
export const replyRoom = maxTokens => Math.max(maxTokens || 0, MIN_REPLY_ROOM);

// ---------- OpenAI-compatible (also used for OpenRouter by openrouter.js) ----------
// Chat Completions with the request adapted when a server refuses a field: response_format (no JSON mode),
// max_tokens (newer OpenAI models want max_completion_tokens), temperature (reasoning models) and reasoning (a
// model that cannot take the thinking budget or switch thinking off). Each is retried once.
export async function sendOpenAI(url, headers, body, timeout = TIMEOUT) {
  for (let tries = 0; ; tries++) {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    const data = await res.json().catch(() => ({}));
    if (res.ok && !data.error) return data;
    const msg = data.error?.message || (typeof data.error === 'string' ? data.error : '') || `HTTP ${res.status}`;
    // An error some servers send under HTTP 200 (OpenRouter passing on its provider's): the code is in the body.
    const status = res.ok ? Number(data.error?.code) || 502 : res.status;
    if (tries < 4 && (status === 400 || status === 422)) {
      if (body.response_format && /response_format|json/i.test(msg)) { delete body.response_format; continue; }
      if (body.max_tokens && /max_tokens|max_completion_tokens/i.test(msg)) { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; continue; }
      if (body.temperature !== undefined && /temperature/i.test(msg)) { delete body.temperature; continue; }
      if (body.reasoning && /reasoning|thinking/i.test(msg)) { delete body.reasoning; continue; }
    }
    throw fail(msg, status);
  }
}
// OpenAI-format messages: images as data URLs in the last user message.
export function openAIMessages(messages, images) {
  const msgs = structuredClone(messages);
  if (images.length) {
    const last = msgs[msgs.length - 1];
    last.content = [{ type: 'text', text: String(last.content) }, ...images.map(img => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64(img) } }))];
  }
  return msgs;
}
const openaiHeaders = c => ({ 'Content-Type': 'application/json', ...(c.apiKey ? { Authorization: `Bearer ${c.apiKey}` } : {}) });
const openaiBase = c => c.baseUrl || 'https://api.openai.com/v1';

async function sendCompatible({ id, messages, images, maxTokens, temperature, json }, c) {
  const body = { model: id, messages: openAIMessages(messages, images), max_tokens: replyRoom(maxTokens), temperature };
  if (json) body.response_format = { type: 'json_object' };
  const data = await sendOpenAI(`${openaiBase(c)}/chat/completions`, openaiHeaders(c), body, c.timeout);
  const choice = data.choices?.[0] || {}, raw = choice.message?.content ?? '';
  return { text: Array.isArray(raw) ? raw.map(p => p.text || '').join('') : String(raw), usage: data.usage, model: `${c.tag || 'openai'}:${data.model || id}`, finish: choice.finish_reason };
}
// ---------- the vision model server (Ollama's own chat call, modelserver.js call) ----------
// Its own call and not the OpenAI-compatible one, for what only it takes and tells: thinking switched off (a model
// that can think, as Nemotron 3.5 Bolt can, does so before every answer when left to itself: many times the time of
// a look), so the reply's real limit (no replyRoom), and how long the prompt and the answer each took (localLast, for
// Settings and the log). LOCAL_AI_PARALLEL at a time, as many as the model server answers at once; this server's
// further calls wait here, and each call's time limit starts when its turn comes. They wait only while the model
// runs (modelserver.js modelRunning): a call to a model that is not running is not sent, and the calls waiting for a
// turn when it stops are not sent either (notRunning).
// localBusy: whether a call would not be answered now: every place is taken, or the model is not running
// (analyzer.js shadow looks ask only a free model).
let localCalls = 0, last = null;
const localLine = [];
export const localBusy = () => !modelRunning() || localCalls >= LOCAL_AI_PARALLEL;
// A call that was not sent because its model is not running (owner, 2026-12-20: "Never queue any calls while no
// model is running"): it fails at once and is not counted as a call (openrouter.js send).
export const notRunning = why => Object.assign(new Error(`The model is not running (${why}): this call was not sent.`), { status: 503, code: 'NOT_RUNNING' });
const localDown = () => { const s = modelStatus(); return s.loading ? 'it is being loaded on the vision model server' : s.state === 'ready' ? 'it is not loaded on the vision model server' : (s.error || 'no vision model server is set up').replace(/\.$/, ''); };
onModelStop(() => { for (const w of localLine.splice(0)) w.drop(notRunning(localDown())); });
const mustRun = () => { if (!modelRunning()) throw notRunning(localDown()); };
export const localLast = () => last && { ...last, waiting: Math.max(0, localCalls - LOCAL_AI_PARALLEL) };
async function askLocal({ id, messages, images, maxTokens, temperature, json }, c) {
  const msgs = messages.map(m => ({ role: m.role, content: String(m.content) }));
  if (images.length) msgs[msgs.length - 1].images = images.map(b64);
  const body = { model: id, messages: msgs, stream: false, think: false, ...(json && { format: 'json' }), options: { temperature, num_predict: maxTokens || 1024 } };
  const began = Date.now(), sec = ns => Math.round((ns || 0) / 1e8) / 10;
  try {
    const data = await call('/api/chat', body, c.timeout);
    const usage = { prompt_tokens: data.prompt_eval_count || 0, completion_tokens: data.eval_count || 0 };
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    last = { t: Date.now(), ok: true, pictures: images.length, promptTokens: usage.prompt_tokens, promptSec: sec(data.prompt_eval_duration), answerTokens: usage.completion_tokens, answerSec: sec(data.eval_duration), loadSec: sec(data.load_duration), totalSec: sec((Date.now() - began) * 1e6) };
    console.log(`[ai] local ${id}: ${last.totalSec} s (prompt ${last.promptTokens} tokens ${last.promptSec} s, answer ${last.answerTokens} tokens ${last.answerSec} s, ${last.pictures} pictures)`);
    return { text: String(data.message?.content ?? ''), usage, model: `${c.tag}:${data.model || id}`, finish: data.done_reason === 'length' ? 'length' : 'stop' };
  } catch (e) {
    const late = e.name === 'TimeoutError';
    last = { t: Date.now(), ok: false, pictures: images.length, totalSec: sec((Date.now() - began) * 1e6), error: late ? `no answer within ${c.timeout / 60e3} minutes` : e.message };
    throw late ? fail(`The vision model server gave no answer within ${c.timeout / 60e3} minutes`, 504) : e;
  }
}
async function sendLocal(req, c) {
  mustRun();
  localCalls++;
  try {
    if (localCalls > LOCAL_AI_PARALLEL) { await new Promise((turn, drop) => localLine.push({ turn, drop })); mustRun(); }
    return await askLocal(req, c);
  } finally { localCalls--; localLine.shift()?.turn(); }
}

// ---------- Google Gemini (generateContent) ----------
async function google(c, path, init = {}) {
  const res = await fetch(`${GOOGLE_BASE}/${path}`, { ...init, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': c.apiKey }, signal: AbortSignal.timeout(TIMEOUT) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw fail(googleError(data.error?.message || `HTTP ${res.status}`, res.status), res.status);
  return data;
}
// Google answers "You exceeded your current quota" also for a model the key's free tier leaves out (every limit of
// it 0, seen with gemini-2.5-computer-use-preview): no wait makes that one work, so it is said as such.
const googleError = (msg, status) => status === 429 && /limit: 0\b/.test(msg) && /free tier/i.test(msg)
  ? `${/model: ([\w.-]+)/.exec(msg)?.[1] || 'this model'} is not in this key's free tier (Google allows it 0 calls). Pick another Gemini model, or turn on billing for the key's Google project.`
  : msg;
async function sendGoogle({ id, messages, images, maxTokens, temperature, json }, c) {
  const { system, turns } = parts(messages, images);
  const body = {
    contents: turns.map(t => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.text }, ...t.images.map(img => ({ inlineData: { mimeType: 'image/jpeg', data: b64(img) } }))] })),
    // Gemini 2.5 and later think before answering, inside this limit (replyRoom).
    generationConfig: { maxOutputTokens: replyRoom(maxTokens), temperature, ...(json ? { responseMimeType: 'application/json' } : {}) }
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const data = await google(c, `models/${encodeURIComponent(id)}:generateContent`, { method: 'POST', body: JSON.stringify(body) });
  if (data.promptFeedback?.blockReason) throw fail(`Google blocked the request (${data.promptFeedback.blockReason})`, 400);
  const cand = data.candidates?.[0] || {}, u = data.usageMetadata || {};
  return {
    text: (cand.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join(''), model: 'google:' + (data.modelVersion || id),
    finish: cand.finishReason === 'MAX_TOKENS' ? 'length' : String(cand.finishReason || '').toLowerCase(),
    usage: { prompt_tokens: u.promptTokenCount || 0, completion_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), total_tokens: u.totalTokenCount || 0, completion_tokens_details: { reasoning_tokens: u.thoughtsTokenCount || 0 } }
  };
}

// ---------- Anthropic Claude (official SDK, Messages API) ----------
const anthropicClient = c => new Anthropic({ apiKey: c.apiKey, timeout: TIMEOUT, maxRetries: 1 });
// Models that take the server-side fallback: when a safety check declines a frame, the API reruns it on another model.
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);
async function sendAnthropic({ id, messages, images, maxTokens, json }, c) {
  const client = anthropicClient(c), { system, turns } = parts(messages, images);
  // Current Claude models reject temperature and always think; low effort keeps camera calls quick and cheap.
  // Older models without effort get the request again without it.
  const params = {
    model: id, max_tokens: replyRoom(maxTokens), output_config: { effort: 'low' },
    ...(system || json ? { system: `${system}${json ? '\n\nReply with the JSON object only.' : ''}`.trim() } : {}),
    messages: turns.map(t => ({ role: t.role, content: [...t.images.map(img => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64(img) } })), { type: 'text', text: t.text }] }))
  };
  const create = p => FALLBACK_MODELS.has(id)
    ? client.beta.messages.create({ ...p, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
    : client.messages.create(p);
  let r;
  try {
    try { r = await create(params); }
    catch (e) {
      if (!(e instanceof Anthropic.BadRequestError) || !/effort|output_config/i.test(e.message)) throw e;
      delete params.output_config; r = await create(params);
    }
  } catch (e) {
    if (e instanceof Anthropic.APIError) throw fail(e.error?.error?.message || e.message, e.status);
    throw e;
  }
  if (r.stop_reason === 'refusal') throw fail(`Claude declined this request${r.stop_details?.category ? ` (${r.stop_details.category})` : ''}${r.stop_details?.explanation ? ': ' + r.stop_details.explanation : ''}`, 400);
  return {
    text: r.content.filter(b => b.type === 'text').map(b => b.text).join(''), model: 'anthropic:' + r.model,
    finish: r.stop_reason === 'max_tokens' ? 'length' : r.stop_reason,
    usage: { prompt_tokens: r.usage.input_tokens + (r.usage.cache_read_input_tokens || 0) + (r.usage.cache_creation_input_tokens || 0), completion_tokens: r.usage.output_tokens, total_tokens: r.usage.input_tokens + r.usage.output_tokens }
  };
}

const SENDERS = { openai: sendCompatible, google: sendGoogle, anthropic: sendAnthropic, local: sendLocal };
// One call to a direct provider with the site's key. req: { id, messages, images, maxTokens, temperature, json }.
export function sendDirect(siteId, provider, req) {
  if (!providerReady(siteId, provider)) throw provider === 'local' ? fail('No vision model server is set up (Admin Panel → Site servers). Pick another model in Settings → AI models.', 400)
    : fail(`${PROVIDERS[provider].label} is not set up. Add its API key in Settings → AI models → AI providers.`, 401);
  return SENDERS[provider](req, providerConfig(siteId, provider));
}

// The maker of a provider's models as OpenRouter's list names it ("google/…"), to look their list prices up there
// (openrouter.js withListInfo). Empty for an OpenAI-compatible server that is not OpenAI: its models are its own.
export const listVendor = (siteId, p) => p === 'local' ? '' : p !== 'openai' ? p : /api\.openai\.com/.test(openaiBase(providerConfig(siteId, p))) ? 'openai' : '';

// A provider's models as its own API lists them for the key, in the shape of openrouter.js listModels. No provider
// lists prices; listModels adds them from OpenRouter's list where the model is there too.
// vision: whether the model sees pictures, only as the provider says it: Anthropic's list does
// (capabilities.image_input); an OpenAI-compatible server's and Google's lists do not, so their models come with
// vision null until the picture check has asked each one through the key (openrouter.js checkPictures).
// over: an unsaved key or base URL from the settings form, to test it.
export async function providerModels(siteId, p, over) {
  const c = providerConfig(siteId, p, over), tag = m => ({ provider: p, promptPrice: 0, completionPrice: 0, imagePrice: 0, priced: false, ...m, id: `${p}:${m.id}` });
  if (p === 'openai') {
    const res = await fetch(`${openaiBase(c)}/models`, { headers: openaiHeaders(c), signal: AbortSignal.timeout(20000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw fail(data.error?.message || `HTTP ${res.status}`, res.status);
    return (data.data || data.models || []).map(m => m.id || m.name).filter(Boolean)
      .filter(id => !/embed|whisper|tts|dall-e|moderation|transcribe|audio|realtime|search|image-|davinci|babbage/i.test(id))
      .map(id => tag({ id, name: id, vision: null }));
  }
  // The model server's models cost nothing a call, and it says what each can do (Ollama: /api/show capabilities);
  // one it says nothing for is left to the picture check.
  if (p === 'local') return Promise.all(((await call('/api/tags')).models || []).map(m => m.name).filter(Boolean).map(async id => {
    const caps = await call('/api/show', { model: id }).then(x => x.capabilities, () => null);
    return tag({ id, name: id, priced: true, vision: Array.isArray(caps) ? caps.includes('vision') : null });
  }));
  if (p === 'google') {
    const data = await google(c, 'models?pageSize=1000');
    return (data.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => tag({ id: m.name.replace(/^models\//, ''), name: m.displayName || m.name, context: m.inputTokenLimit, maxOutput: m.outputTokenLimit, vision: null }));
  }
  if (p === 'anthropic') {
    const out = [];
    for await (const m of anthropicClient(c).models.list()) out.push(tag({ id: m.id, name: m.display_name || m.id, context: m.max_input_tokens, maxOutput: m.max_tokens, vision: m.capabilities ? !!m.capabilities.image_input?.supported : null }));
    return out;
  }
  return [];
}
