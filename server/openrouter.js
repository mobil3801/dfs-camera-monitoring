// AI client for the whole app, with the keys and models of one site (siteId, db.js siteSettings): chat() sends every
// AI call to the provider of the model it is for, with the site's key for that provider: OpenRouter (one key,
// hundreds of models, through its OpenAI-compatible chat completions endpoint) or, for a model id "openai:…",
// "google:…" or "anthropic:…", straight to that provider (providers.js). No provider is the default: a site uses only
// the ones it has a key for, and the models picked in its settings. listModels() lists the models of those providers.
import { saveDb, siteSettings, siteUsage, siteModelChecks } from './db.js';
import { APP_NAME } from './config.js';
import { once, digest } from './shared.js';
import { dayOf } from '../public/js/time.js';
import { ALL_PROVIDERS, splitModel, sendDirect, sendOpenAI, openAIMessages, replyRoom, providerModels, providerReady, providerLabel, readyProviders, listVendor, providerConfig } from './providers.js';

const BASE = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
const modelCache = new Map(); // siteId -> { at, list }: each site lists the models of its own providers

// key: an unsaved key from the settings form (tests); none = the site's own. The server has no key of its own.
function headers(siteId, key) {
  const k = key || siteSettings(siteId).openrouter.apiKey;
  if (!k) throw Object.assign(new Error('this site has no OpenRouter API key. Add it in Settings → AI models → AI providers, or pick a model of a provider that has one.'), { status: 401 });
  return {
    Authorization: `Bearer ${k}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': siteSettings(siteId).openrouter.referer || 'http://localhost',
    'X-Title': APP_NAME
  };
}

const openRouterKey = siteId => providerReady(siteId, 'openrouter');
// The providers the site can call (a key, or an address for a local OpenAI-compatible server), in Settings' order.
export const keyedProviders = siteId => Object.keys(ALL_PROVIDERS).filter(p => providerReady(siteId, p));
// What keeps the site's AI from being called, '' when nothing does. No provider or model is the default, so a site
// needs a provider's API key and a default vision model picked from that provider's models (Settings → AI models).
// The analysis runs only when this is '' (analyzer.js reconcile), and the pages say it when it is not.
export function aiMissing(siteId) {
  if (!keyedProviders(siteId).length) return 'no AI provider has an API key';
  const model = siteSettings(siteId).openrouter.model, { provider } = splitModel(model);
  if (!model) return 'no default vision model is picked';
  if (!providerReady(siteId, provider)) return `the default vision model's provider (${providerLabel(provider)}) has no API key`;
  // Every look carries a video: a default model that takes none can look at nothing (videoGap).
  const gap = videoGap(siteId, model);
  return gap && `the default vision ${gap}`;
}
export const hasKey = siteId => !aiMissing(siteId); // the site's AI can be called

// Every model the site's keys can use, and only those: the models its OpenRouter key may use, plus the models each
// set-up provider lists for its own key. OpenRouter's public list is read only as the price list for the direct
// providers' models (withListInfo): its models are not listed for a site without an OpenRouter key.
// { models, failed }: a provider whose list could not be read is left out and named in failed ({ provider, error }),
// and such a list is read again next time instead of being kept for an hour.
export async function listModels(siteId, force = false) {
  const cached = modelCache.get(siteId);
  const list = !force && cached && Date.now() - cached.at < 3600e3 ? cached.list
    : await once(`models:${siteId}`, () => fetchModels(siteId)); // several settings pages opening at once fetch one list
  return withChecks(siteId, list);
}
async function fetchModels(siteId) {
  const ready = readyProviders(siteId), keyed = openRouterKey(siteId), failed = [];
  const [own, ref, ...direct] = await Promise.allSettled([keyed ? openRouterModels(siteId) : [], ready.length ? openRouterModels() : [], ...ready.map(p => providerModels(siteId, p))]);
  const models = own.status === 'fulfilled' ? [...own.value] : [], prices = ref.status === 'fulfilled' ? ref.value : [];
  const fail = (p, e) => { console.warn('[ai] model list', providerLabel(p), e?.message); failed.push({ provider: providerLabel(p), error: e?.message || String(e) }); };
  if (own.status === 'rejected') fail('openrouter', own.reason);
  if (ref.status === 'rejected') console.warn('[ai] model list OpenRouter (list prices)', ref.reason?.message);
  direct.forEach((r, i) => { if (r.status === 'rejected') fail(ready[i], r.reason); else models.push(...withListInfo(r.value, prices, listVendor(siteId, ready[i]))); });
  models.sort((a, b) => a.name.localeCompare(b.name));
  if (own.status === 'fulfilled' && keyed) Object.assign(videoOf(siteId), { at: Date.now(), ids: new Set(own.value.filter(m => m.video).map(m => m.id)) });
  const list = { models, failed };
  if (!failed.length) modelCache.set(siteId, { at: Date.now(), list }); else modelCache.delete(siteId);
  return list;
}
// After a provider's settings change, the next list is fetched again.
export const resetModels = siteId => { modelCache.delete(siteId); videoModels.delete(siteId); };
// OpenRouter's models. With a site: the ones its key may use (GET /models/user, with the account's guardrails,
// provider preferences and privacy settings applied: a model the key cannot call is not listed); key: an unsaved key
// from the settings form, to test it. Without a site: the public list.
export async function openRouterModels(siteId, key) {
  const res = await fetch(`${BASE}/models${siteId ? '/user' : ''}`, { ...(siteId && { headers: headers(siteId, key) }), signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`OpenRouter models: HTTP ${res.status}`);
  const { data } = await res.json();
  return data.map(m => ({
    id: m.id, name: m.name, context: m.context_length, maxOutput: m.top_provider?.max_completion_tokens || 0, provider: 'openrouter', priced: true,
    vision: takes(m.architecture, 'image'), video: takes(m.architecture, 'video'),
    promptPrice: Number(m.pricing?.prompt || 0) * 1e6,       // USD per 1M input tokens; -1 for a router (the price of the model it picks)
    completionPrice: Number(m.pricing?.completion || 0) * 1e6,
    requestPrice: Number(m.pricing?.request || 0),           // USD per call, on top (music models: $0.04 and more a call)
    imagePrice: Number(m.pricing?.image || 0)
  }));
}
// Whether an OpenRouter model takes a kind of input ('image': it sees pictures; 'video': it takes a video), as its
// list says: that kind among the kinds it takes, and text among the kinds it gives where the list names them (a
// camera look's answer is text). architecture: { input_modalities, output_modalities } or the older modality
// "text+image->text".
function takes(a = {}, kind) {
  const [given = '', gives = ''] = String(a.modality || '').split('->');
  const ins = a.input_modalities || given.split('+'), outs = a.output_modalities || (gives ? gives.split('+') : null);
  return ins.includes(kind) && (!outs || outs.includes('text'));
}
// ---------- video ----------
// Every camera look carries a video (analyzer.js lookClip), so its model must take one: an OpenRouter model whose
// entry in the list of the site's key names video among what it takes (openRouterModels). The direct providers' lists
// do not say which of their models do, and their calls carry none (send), so no look goes to them.
// videoGap: why a look cannot go to a model (model: as an agent names it; none: the site's default vision model), in
// words for the pages ("model x takes no video: ..."); '' when it can, or when that is not known yet. Answered at
// once from the list the site last read (videoModels, kept apart from modelCache, which is dropped when another
// provider's list fails): nothing waits for a list. While there is none, or it is VIDEO_LIST_MS old, it is read
// meanwhile, at most every VIDEO_ASK_MS; until the first one is in nothing is held back (a model that takes no video
// then fails its call, with the provider's own words).
const VIDEO_LIST_MS = 3600e3, VIDEO_ASK_MS = 60e3;
const VIDEO_PICK = 'every look sends the AI a video clip, so pick a model marked "video" under Settings → AI models → Browse models';
const videoModels = new Map(); // siteId -> { at, askedAt, ids: Set of the model ids that take video }
const videoOf = siteId => videoModels.get(siteId) || videoModels.set(siteId, { at: 0, askedAt: 0, ids: new Set() }).get(siteId);
export function videoGap(siteId, model) {
  const { provider, id } = splitModel(model || siteSettings(siteId).openrouter.model);
  if (!id || !providerReady(siteId, provider)) return ''; // aiMissing says what is missing
  if (provider !== 'openrouter') return `model ${id} of ${providerLabel(provider)} gets no video (only OpenRouter models do): ${VIDEO_PICK}`;
  const known = videoOf(siteId), now = Date.now();
  if (now - known.at > VIDEO_LIST_MS && now - known.askedAt > VIDEO_ASK_MS) { known.askedAt = now; listModels(siteId, true).catch(() => { /* asked again in a minute */ }); }
  return !known.at || known.ids.has(id) || known.ids.has(id.replace(/:(nitro|floor|online)$/, '')) ? '' : `model ${id} takes no video: ${VIDEO_PICK}`;
}
// A model's name as both lists can be compared: "claude-sonnet-4-5-20250929" (the provider's id) and
// "claude-sonnet-4.5" (OpenRouter's, after the vendor) give the same.
const plainId = id => id.toLowerCase().replace(/\./g, '-');
const undated = id => plainId(id).replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, '');
// Fills in what a provider's own model list does not tell (prices, context, reply limit) from the same model in
// OpenRouter's list (ref), which carries the provider's list prices. Whether it sees pictures is not taken from
// there: only the model's own provider says that (providers.js providerModels, checkPictures). vendor: the model's
// maker as OpenRouter names it (providers.js listVendor); a model that is not in the list stays as it came.
function withListInfo(models, ref, vendor) {
  if (!vendor || !ref.length) return models;
  const exact = new Map(), loose = new Map();
  for (const r of ref) {
    if (!r.id.startsWith(vendor + '/') || r.id.includes(':')) continue; // ":free" and other variants have their own prices
    const id = plainId(r.id.slice(vendor.length + 1));
    exact.set(id, r);
    if (!loose.has(undated(id)) || undated(id) === id) loose.set(undated(id), r);
  }
  return models.map(m => {
    const id = m.id.slice(m.id.indexOf(':') + 1), r = exact.get(plainId(id)) || loose.get(undated(id));
    if (!r) return m;
    const price = r.promptPrice || r.completionPrice ? { promptPrice: r.promptPrice, completionPrice: r.completionPrice, imagePrice: r.imagePrice, priced: true, listPrice: true } : {};
    return { ...m, ...price, context: m.context || r.context, maxOutput: m.maxOutput || r.maxOutput };
  });
}

// ---------- the picture check ----------
// A model whose provider's list does not say whether it sees pictures (Google's, an OpenAI-compatible server's) is
// asked through the provider's key what colour a small red picture is, the way a camera look is sent (chat, counted
// in the usage like any call). Its answer is kept per site and model (db.js siteModelChecks) for the key and address
// it was given with (key: a digest; a changed key's models are not checked yet): it saw the picture (vision true), it
// answered without seeing it or the provider refused the picture for it (false), or the call failed for another
// reason (vision null, error: the provider's words), which the next check asks again.
const PICTURE = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgMDA4MDhAQEBAQEBMSExQUFBMTExMUFBQVFRUZGRkVFRUUFBUVGBgZGRscGxoaGRocHB4eHiQkIiIqKiszMz7/xABNAAEBAAAAAAAAAAAAAAAAAAAABgEBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAIAAgAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AiwEo38AAAAAB/9k=', 'base64'); // 32×32, red
const CHECK_BATCH = 6, CHECK_WAIT = 25000; // models asked at once in one call; the longest wait for one
const checkKey = (siteId, p) => { const c = providerConfig(siteId, p); return digest(p, c.apiKey || '', c.baseUrl || '').slice(0, 16); };
// A provider that will not take a picture for a model says so: "Image input modality is not enabled for models/…"
// (Google), "image_url is only supported by certain models" (OpenAI), "model does not support images" (Ollama, LM
// Studio), "is not a multimodal model" (vLLM), "content must be a string" (Groq). Only these words count: a model's
// name in another error ("…-vision-preview has been decommissioned") says nothing about pictures.
const REFUSED = /modality is not (enabled|supported)|only supported by certain models|(does not|doesn't|cannot) (support|accept|take) (images?|pictures?|vision)|(images?|vision|pictures?) (input )?(is|are) not supported|not a multimodal model|content.{0,12}must be a string/i;
const refusedPicture = e => [400, 422].includes(e.status) && REFUSED.test(e.message);
async function askPicture(siteId, model) {
  const asked = chat({ siteId, model, images: [PICTURE], maxTokens: 20, think: false, messages: [{ role: 'user', content: 'What colour is this picture? Answer with one word.' }] });
  asked.catch(() => {}); // a call still running after CHECK_WAIT ends unwatched
  try {
    const r = await Promise.race([asked, new Promise((_, no) => setTimeout(() => no(new Error(`no answer within ${CHECK_WAIT / 1000} s`)), CHECK_WAIT))]);
    return /\b(red|crimson|scarlet)\b/i.test(r.text) ? { vision: true, error: '' } : { vision: false, error: `answered “${r.text.trim().slice(0, 40)}”: it did not see the picture` };
  } catch (e) { return refusedPicture(e) ? { vision: false, error: '' } : { vision: null, error: e.message.replace(/^[^:]+: /, '') }; }
}
// The models a list names with vision null take the answer kept for the key now saved.
function withChecks(siteId, list) {
  const checks = siteModelChecks(siteId), keys = {};
  return { ...list, models: list.models.map(m => {
    const c = m.vision == null && checks[m.id];
    return c && c.key === (keys[m.provider] ??= checkKey(siteId, m.provider)) ? { ...m, vision: c.vision, checked: c.at, ...(c.error && { checkError: c.error }) } : m;
  }) };
}
// One call of a check run: up to CHECK_BATCH of the provider's models that are still without an answer, or whose
// check failed before this run began (since: the run's start, as the first call answered it). The page calls again
// while models are left, so no one request runs long. Answers for an older key of the provider are dropped.
export async function checkPictures(siteId, provider, since = 0) {
  const run = since || Date.now(), checks = siteModelChecks(siteId), key = checkKey(siteId, provider);
  const due = (await listModels(siteId)).models.filter(m => m.provider === provider && m.vision == null && !(m.checked >= run));
  const batch = due.slice(0, CHECK_BATCH), n = { vision: 0, noPictures: 0, failed: 0 };
  for (const [id, c] of Object.entries(checks)) if (id.startsWith(provider + ':') && c.key !== key) delete checks[id];
  await Promise.all(batch.map(async m => {
    const a = await askPicture(siteId, m.id);
    checks[m.id] = { ...a, at: Date.now(), key };
    n[a.vision ? 'vision' : a.vision === false ? 'noPictures' : 'failed']++;
  }));
  saveDb(2000);
  return { since: run, checked: batch.length, left: due.length - batch.length, ...n };
}

// The models that are quiet (send): "site model" -> { trying: whether their one call is out }. A call gets no answer
// (noAnswer) when none comes in time, its server cannot be reached, or the server says it cannot answer now (HTTP
// 502, 503, 504); an answer, even an error, ends the quiet.
const silent = new Map();
const noAnswer = e => e.name === 'TimeoutError' || [502, 503, 504].includes(e.status)
  || (!e.status && /fetch failed|cannot be reached|ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|socket/i.test(`${e.message} ${e.cause?.code || ''}`));

// The day a call is counted under (siteUsage.byDay): a New York day, like every day in the project. And one camera's counters of today ({ calls, errors, tokens, cost }).
export const usageDay = () => dayOf();
const newCount = () => ({ calls: 0, errors: 0, tokens: 0, cost: 0 });
export const camUsageToday = (siteId, camId) => siteUsage(siteId).byDay[usageDay()]?.cams?.[camId] || newCount();
// camId: the camera the call was made for (its looks and plate close-ups), counted per day under cams.
// model: the model the provider's reply names, or the one asked for when the call failed. Every call is also counted
// per day under by[camId or ''][model], with the token kinds the reply reports: the rows of usageRows.
function track(siteId, usage, ok, camId, model) {
  const u = siteUsage(siteId), day = usageDay();
  u.calls++; if (!ok) u.errors++;
  const d = u.byDay[day] || (u.byDay[day] = newCount());
  const counts = [d]; if (camId) { d.cams ||= {}; counts.push(d.cams[camId] ||= newCount()); }
  const by = ((d.by ||= {})[camId || ''] ||= {})[model] ||= { ...newCount(), promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0 };
  counts.push(by);
  for (const c of counts) { c.calls++; if (!ok) c.errors++; }
  if (usage) {
    u.promptTokens += usage.prompt_tokens || 0; u.completionTokens += usage.completion_tokens || 0;
    for (const c of counts) c.tokens += usage.total_tokens || 0;
    if (typeof usage.cost === 'number') { u.cost += usage.cost; for (const c of counts) c.cost += usage.cost; }
    by.promptTokens += usage.prompt_tokens || 0; by.completionTokens += usage.completion_tokens || 0;
    by.reasoningTokens += usage.completion_tokens_details?.reasoning_tokens || 0; by.cachedTokens += usage.prompt_tokens_details?.cached_tokens || 0;
  }
  const days = Object.keys(u.byDay).sort(); while (days.length > 60) delete u.byDay[days.shift()];
  saveDb(2000);
}

// A rule's detection funnel on a camera, counted per look under the day's funnel[ruleId][camId] (analyzer.js analyze;
// Reports' detection funnel, reports.js): keys, the counts this look adds one to ('looks', 'people': the look saw
// someone, 'cue:<kind>': a cue asked for it, 'local': the server decided the rule by itself, with no look (analyzer.js
// localAlert, with 'alerts' or 'cooled'), 'matched', 'held': a theft match vetoed by the motion
// strip, 'untaken': one whose item neither the AI nor the item tracker saw being taken, 'outside': a match whose evidence was all outside the zones the rule is bound to, 'unseen': a match of a rule about people the person detector found no person for, 'alerts', 'checks', 'cooled': a match in the rule's cooldown). Kept as long as the usage days.
export function countLook(siteId, camId, ruleId, keys) {
  const u = siteUsage(siteId), day = usageDay(), d = u.byDay[day] || (u.byDay[day] = newCount());
  const f = ((d.funnel ||= {})[ruleId] ||= {})[camId] ||= {};
  for (const k of keys) f[k] = (f[k] || 0) + 1;
  saveDb(2000);
}

// The site's AI calls of the days kept (60), for Settings → AI models → AI usage: one row per day, camera
// ('' = a call for no camera: search, reports, Ask AI) and model, exactly as counted from the providers' replies
// (track). Nothing is estimated. Calls counted before models were recorded come as rows with model null: their
// calls, errors, tokens and cost are known, their model and the split into input and output tokens are not.
const COUNTED = ['calls', 'errors', 'tokens', 'cost'];
const rest = (total, parts) => Object.fromEntries(COUNTED.map(k => [k, Math.max(0, (total[k] || 0) - parts.reduce((n, p) => n + (p[k] || 0), 0))]));
export function usageRows(siteId) {
  const rows = [];
  for (const [day, d] of Object.entries(siteUsage(siteId).byDay)) {
    const totals = { ...(d.cams || {}), '': rest(d, Object.values(d.cams || {})) };
    for (const [camId, total] of Object.entries(totals)) {
      const known = Object.entries(d.by?.[camId] || {});
      for (const [model, c] of known) rows.push({ day, camId, model, ...c });
      const old = rest(total, known.map(([, c]) => c));
      if (old.calls) rows.push({ day, camId, model: null, ...old });
    }
  }
  return rows;
}

// messages: OpenAI-style. images: optional JPEG buffers attached to the last user message. video: an optional MP4
// after them, sent only to an OpenRouter model (videoGap says which take one). model: an OpenRouter id
// or "<provider>:<model>" (providers.js); empty = the site's default vision model. key: an unsaved OpenRouter key
// (tests). siteId: the site whose keys, models and usage counters the call uses. think: false = this call does not
// think, whatever the site's Thinking switch says (the analyzer's fast first look). camId: the camera the call is
// for, when it is for one (usage per camera).
// The same request asked again while it is still being answered (two users, two tabs, a double click) is sent once:
// every asker gets that one answer, and it is counted once (shared.js once).
export function chat(o = {}) {
  return once('chat:' + digest(o.siteId, o.model || '', o.messages, !!o.json, o.maxTokens ?? null, o.temperature ?? null, o.key || '', o.think !== false, ...(o.images || []), o.video || ''), () => send(o));
}
// A call that was not sent because its model is not running: it fails at once and is not counted as a call.
const notRunning = why => Object.assign(new Error(`The model is not running (${why}): this call was not sent.`), { status: 503, code: 'NOT_RUNNING' });
async function send({ siteId, camId, messages, model, json = false, maxTokens, temperature, images = [], video = null, key, think = true } = {}) {
  const cfg = siteSettings(siteId).openrouter;
  const { provider, id } = splitModel(model || cfg.model);
  if (!id) throw Object.assign(new Error('No AI model is picked for this site. Pick a default vision model in Settings → AI models.'), { status: 400 });
  const req = { id, messages, images, video: provider === 'openrouter' ? video : null, maxTokens: maxTokens ?? cfg.maxTokens, temperature: temperature ?? cfg.temperature, json: json && cfg.jsonMode, thinkTokens: cfg.thinking && think ? cfg.thinkingTokens : 0 };
  const label = providerLabel(provider);
  const asked = provider === 'openrouter' ? id : `${provider}:${id}`;
  // One call to the provider, counted as it went. None goes to a model that is not running (owner, 2026-12-20:
  // "Never queue any calls while no model is running"): a model whose last call got no answer (noAnswer) is quiet
  // (silent) until a call is answered: meanwhile it gets one call at a time (probe), and the others are not sent but
  // fail at once (NOT_RUNNING, notRunning), uncounted, so nothing waits for that model, here or at its server.
  const gate = `${siteId} ${asked}`;
  const ask = async req => {
    const quiet = silent.get(gate), probe = !!quiet && !quiet.trying;
    let out;
    try {
      if (quiet && !probe) throw notRunning('its last call got no answer, and until a call is answered, one at a time goes to it');
      if (probe) quiet.trying = true;
      out = provider === 'openrouter' ? await sendOpenRouter(siteId, req, key) : await sendDirect(siteId, provider, req);
    } catch (e) {
      if (e.code !== 'NOT_RUNNING') {
        track(siteId, null, false, camId, asked);
        if (!noAnswer(e)) silent.delete(gate); else if (!silent.has(gate)) silent.set(gate, { trying: false });
      }
      // A new error: a timeout's own (a DOMException) has a message that cannot be set.
      throw Object.assign(new Error(`${label}: ${e.message}`, { cause: e }), { status: e.status, code: e.code, name: e.name });
    } finally { if (probe) quiet.trying = false; }
    silent.delete(gate);
    track(siteId, out.usage, true, camId, out.model || asked);
    return out;
  };
  let out = await ask(req);
  // A model that spent its whole reply limit thinking has answered nothing, and asked the same again it does the
  // same (seen with Qwen on busy scenes: 4,608 of 4,608 tokens on reasoning, 40 s, one camera look in seven; each
  // was a failed look, made again twice the same way). So it is asked once more without thinking: the quick, cheap
  // call, which answers. Only OpenRouter's request has the thinking switch (sendOpenRouter).
  if (provider === 'openrouter' && req.thinkTokens && !out.text.trim() && out.finish === 'length') out = await ask({ ...req, thinkTokens: 0 });
  // An empty reply is an error, not an empty scene: say why so the operator can fix the model or the limit.
  if (!out.text.trim()) {
    const used = out.usage?.completion_tokens, thought = out.usage?.completion_tokens_details?.reasoning_tokens;
    throw new Error(`${label}: ${out.model || id} returned an empty answer` + (out.finish === 'length'
      ? ` (it used the whole reply limit${thought ? `, ${thought} of ${used} tokens on reasoning` : ''}). Switch "Thinking" off or raise "Max output tokens" in Settings → AI models, or pick a model without reasoning.`
      : ` (finish reason: ${out.finish || 'none'}). Try again or pick another vision model.`));
  }
  // finish: why the reply ended ('length': cut off at the reply limit), for the error of a reply that cannot be read.
  return { text: out.text, usage: out.usage, model: out.model, finish: out.finish };
}

// thinkTokens: the most tokens the model may spend thinking, 0 = no thinking (the site's Thinking switch and limit).
async function sendOpenRouter(siteId, { id, messages, images, video, maxTokens, temperature, json, thinkTokens }, key) {
  const body = {
    model: id, messages: openAIMessages(messages, images, video), max_tokens: replyRoom(maxTokens) + thinkTokens, temperature,
    // Reasoning ("thinking") models count their reasoning against max_tokens and can spend all of it before
    // answering, which leaves an empty reply and costs many times the answer. A token budget holds on models that
    // ignore an effort hint (Qwen thought 1,500-4,000 tokens per frame at effort low), so thinking gets the site's
    // budget on top of the reply room, or is switched off, and stays out of the reply. Models without reasoning ignore this; a model that
    // refuses the field is asked again without it (sendOpenAI).
    reasoning: thinkTokens ? { max_tokens: thinkTokens, exclude: true } : { enabled: false },
    // The model asked for, at its cheapest host: OpenRouter tries the hosts of that one model from the lowest price
    // up, the next one when a host is down. Its own spread over the hosts cost 1.41 times the list price (seen live).
    provider: { sort: 'price' },
    usage: { include: true }
  };
  if (json) body.response_format = { type: 'json_object' };
  const data = await sendOpenAI(`${BASE}/chat/completions`, headers(siteId, key), body);
  const choice = data.choices?.[0] || {}, raw = choice.message?.content ?? '';
  return { text: Array.isArray(raw) ? raw.map(p => p.text || '').join('') : String(raw), usage: data.usage, model: data.model, finish: choice.finish_reason };
}

// Pull the first JSON object out of a model reply (handles ``` fences and chatter).
export function parseJson(text) {
  const t = String(text || '').replace(/```(?:json)?/gi, '');
  const s = t.indexOf('{'), e = t.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('Model reply had no JSON');
  return JSON.parse(t.slice(s, e + 1));
}

// What OpenRouter reports for a key (GET /key): its label, spend of today, this week, this month and all time,
// credit limit and budgets, and today's free-model requests. key: an unsaved key (tests); none = the site's.
export async function testKey(siteId, key) {
  const res = await fetch(`${BASE}/key`, { headers: headers(siteId, key), signal: AbortSignal.timeout(15000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.data || data;
}
// The same for the site's saved key, read live for the usage page (askers at the same moment share one request);
// null for a site without an OpenRouter key.
export const keyInfo = siteId => openRouterKey(siteId) ? once(`key:${siteId}`, () => testKey(siteId)) : Promise.resolve(null);
