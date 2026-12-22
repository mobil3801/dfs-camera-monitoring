// AI usage (Settings → AI models → AI usage), end to end: the real server on a spare port with an empty data folder
// and a local stand-in for OpenRouter. Shows that GET /api/ai/usage passes on what the provider reports for the key
// and nothing else, that every call is counted under the model its reply names with the token kinds and cost of
// that reply, that a failed call is counted without tokens or cost, and that calls counted before models were
// recorded come as rows without a model. And that the model list is what the site's key may use (OpenRouter's
// GET /models/user with that key), with a model's price per call, and that every call asks for the cheapest host of
// its model first. And that a provider whose list does not say which models see pictures (an OpenAI-compatible
// server's) gets no guess: the picture check asks each model with the provider's key. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-usage-test-'));
const PORT = 26000 + Math.floor(Math.random() * 2000), AI_PORT = PORT + 1;
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1', OPENROUTER_BASE_URL: `http://127.0.0.1:${AI_PORT}` });
delete process.env.APP_PASSWORD;
const BASE = `http://127.0.0.1:${PORT}`, PW = 'Correct-Horse-9';
const realLog = console.log, realWarn = console.warn; console.log = () => {}; console.warn = () => {};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- the provider's stand-in ----------
// What it reports for the key, and the usage it sends with a reply. keyDown: it refuses the key.
const KEY = { label: 'sk-or-v1-abc...123', usage: 12.5, usage_daily: 0.25, usage_weekly: 1.5, usage_monthly: 6, limit: 20, limit_remaining: 7.5, limit_reset: 'monthly', is_free_tier: false, free_model_daily_requests: { used: 3, limit: 1000, remaining: 997 } };
const REPLY_USAGE = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20, cost: 0.0015, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } };
const THOUGHT_AWAY = { prompt_tokens: 12, completion_tokens: 4608, total_tokens: 4620, cost: 0.002, completion_tokens_details: { reasoning_tokens: 4608 } };
const thinkers = [], sent = []; // the requests the two thinking models got; every chat request
let keyDown = false;
// The models this key may use (GET /models/user), one of them a music model priced per call, and the public list,
// which has one more.
const model = (id, pricing, outputs = ['text'], inputs = ['text', 'image']) => ({ id, name: id, context_length: 1000, architecture: { input_modalities: inputs, output_modalities: outputs }, pricing, top_provider: { max_completion_tokens: 500 } });
const KEY_MODELS = [model('vendor/eye', { prompt: '0.000001', completion: '0.000002' }, ['text'], ['text', 'image', 'video']), model('vendor/song', { prompt: '0', completion: '0', request: '0.04' }, ['text', 'audio'])];
let modelsAuth = '';
const json =(res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
// An OpenAI-compatible server set up directly, under /direct: its list names the models and nothing else. eye-model
// sees the picture and names its colour, the server refuses pictures for blind-model (as OpenAI words it), and
// gone-model is not there. pictureAsks: [model, whether the request had a picture, the key it came with].
const DIRECT = ['eye-model', 'blind-model', 'gone-model'], pictureAsks = [];
function direct(req, asked, res) {
  const picture = !!asked.messages.at(-1).content.find?.(p => p.type === 'image_url');
  pictureAsks.push([asked.model, picture, req.headers.authorization]);
  if (asked.model === 'gone-model') return json(res, 404, { error: { message: 'The model `gone-model` does not exist or you do not have access to it.' } });
  if (asked.model === 'blind-model' && picture) return json(res, 400, { error: { message: 'Invalid content type. image_url is only supported by certain models.' } });
  json(res, 200, { model: asked.model, choices: [{ message: { content: picture ? 'Red.' : 'OK' }, finish_reason: 'stop' }], usage: REPLY_USAGE });
}
const ai = http.createServer((req, res) => {
  if (req.url === '/direct/models') return json(res, 200, { data: DIRECT.map(id => ({ id, object: 'model' })) });
  if (req.url === '/models/user') { modelsAuth = req.headers.authorization; return json(res, 200, { data: KEY_MODELS }); }
  if (req.url === '/models') return json(res, 200, { data: [...KEY_MODELS, model('vendor/not-for-this-key', { prompt: '0.000001', completion: '0.000001' })] });
  if (req.url === '/key') return keyDown ? json(res, 401, { error: { message: 'No auth credentials found' } }) : json(res, 200, { data: KEY });
  let body = ''; req.on('data', d => { body += d; });
  req.on('end', () => {
    const asked = JSON.parse(body);
    if (req.url === '/direct/chat/completions') return direct(req, asked, res);
    sent.push(asked);
    if (asked.model === 'bad/model') return json(res, 500, { error: { message: 'The model is down' } });
    // vendor/thinker thinks its whole reply limit away whenever it may think; vendor/mute answers nothing either way.
    if (['vendor/thinker', 'vendor/mute'].includes(asked.model)) {
      thinkers.push(asked);
      if (asked.reasoning?.max_tokens || asked.model === 'vendor/mute') return json(res, 200, { model: asked.model, choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: THOUGHT_AWAY });
      return json(res, 200, { model: asked.model, choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }], usage: REPLY_USAGE });
    }
    json(res, 200, { model: 'vendor/model-a', choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }], usage: REPLY_USAGE });
  });
});

let cookie = '', site;
const call = async (method, url, body) => {
  const res = await fetch(BASE + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  return { status: res.status, data: await res.json() };
};
const usage = async () => (await call('GET', `/api/ai/usage?siteId=${site}`)).data;
const { dayOf } = await import('../public/js/time.js');
const today = dayOf(); // calls are counted under New York days

before(async () => {
  await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r));
  await import('../server/index.js');
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/api/session'); return; } catch { await sleep(100); } }
  throw new Error('The server did not start');
});
after(() => { console.log = realLog; console.warn = realWarn; setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200); });

test('before any call: the provider\'s key report as it came, and no rows', async () => {
  assert.equal((await call('POST', '/api/auth/setup', { username: 'owner', email: 'owner@example.com', name: 'Owner', password: PW, confirm: PW })).status, 200);
  site = (await call('GET', '/api/bootstrap')).data.siteId;
  // No provider is the default: a new site lists no model, and its AI says why it is off, until it has a key and a
  // vision model of a provider with a key.
  const missing = async () => (await call('GET', `/api/bootstrap?siteId=${site}`)).data.ai.missing;
  assert.deepEqual((await call('GET', `/api/openrouter/models?siteId=${site}`)).data, { models: [], failed: [] });
  assert.equal(await missing(), 'no AI provider has an API key');
  assert.equal((await call('PUT', `/api/settings?siteId=${site}`, { openrouter: { apiKey: 'test-key' } })).status, 200);
  assert.equal(await missing(), 'no default vision model is picked');
  assert.equal((await call('PUT', `/api/settings?siteId=${site}`, { openrouter: { model: 'google:gemini-x' } })).status, 200);
  assert.equal(await missing(), 'the default vision model\'s provider (Google Gemini) has no API key');
  assert.equal((await call('PUT', `/api/settings?siteId=${site}`, { openrouter: { model: 'test/vision' } })).status, 200);
  assert.equal(await missing(), '');
  const u = await usage();
  assert.deepEqual(u.key, KEY);
  assert.equal(u.keyError, '');
  assert.deepEqual(u.rows, []);
  assert.deepEqual(u.allTime, { calls: 0, errors: 0, promptTokens: 0, completionTokens: 0, cost: 0 });
});

test('a call is counted under the model its reply names, with that reply\'s tokens and cost', async () => {
  const r = await call('POST', `/api/openrouter/test?siteId=${site}`, { model: 'vendor/asked' });
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  const u = await usage();
  assert.deepEqual(u.rows, [{ day: today, camId: '', model: 'vendor/model-a', calls: 1, errors: 0, tokens: 20, cost: 0.0015, promptTokens: 12, completionTokens: 8, reasoningTokens: 3, cachedTokens: 4 }]);
  assert.deepEqual(u.allTime, { calls: 1, errors: 0, promptTokens: 12, completionTokens: 8, cost: 0.0015 });
});

test('a failed call is counted under the model asked for, without tokens or cost', async () => {
  assert.equal((await call('POST', `/api/openrouter/test?siteId=${site}`, { model: 'bad/model' })).data.ok, false);
  const row = (await usage()).rows.find(x => x.model === 'bad/model');
  assert.deepEqual(row, { day: today, camId: '', model: 'bad/model', calls: 1, errors: 1, tokens: 0, cost: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0 });
});

test('a model that thought its whole reply limit away is asked once more without thinking, and both calls are counted', async () => {
  const r = await call('POST', `/api/openrouter/test?siteId=${site}`, { model: 'vendor/thinker' });
  assert.deepEqual([r.data.ok, r.data.reply], [true, 'OK'], JSON.stringify(r.data));
  assert.deepEqual(thinkers.map(b => b.reasoning), [{ max_tokens: 512, exclude: true }, { enabled: false }], 'first with the site\'s thinking limit, then without thinking');
  assert.equal(thinkers[1].max_tokens, thinkers[0].max_tokens - 512, 'the second call has the reply room alone');
  const row = (await usage()).rows.find(x => x.model === 'vendor/thinker');
  assert.deepEqual([row.calls, row.errors, row.reasoningTokens, row.completionTokens], [2, 0, 4608 + 3, 4608 + 8]);
  // A model that answers nothing without thinking either: the error says so, after those two calls and no more.
  thinkers.length = 0;
  const mute = await call('POST', `/api/openrouter/test?siteId=${site}`, { model: 'vendor/mute' });
  assert.equal(mute.data.ok, false);
  assert.match(mute.data.error, /returned an empty answer \(it used the whole reply limit/);
  assert.equal(thinkers.length, 2);
});

test('calls counted before models were recorded come as rows without a model', async () => {
  const { siteUsage } = await import('../server/db.js');
  siteUsage(site).byDay['2026-01-05'] = { calls: 5, errors: 1, tokens: 100, cost: 0.5, cams: { c1: { calls: 3, errors: 0, tokens: 60, cost: 0.25 } } };
  const old = (await usage()).rows.filter(x => x.day === '2026-01-05');
  assert.deepEqual(old, [{ day: '2026-01-05', camId: 'c1', model: null, calls: 3, errors: 0, tokens: 60, cost: 0.25 }, { day: '2026-01-05', camId: '', model: null, calls: 2, errors: 1, tokens: 40, cost: 0.25 }]);
});

test('when the provider refuses the key: its error, no account numbers, the rows as they are', async () => {
  keyDown = true;
  const u = await usage();
  assert.equal(u.key, null);
  assert.match(u.keyError, /No auth credentials found/);
  assert.equal(u.rows.length, 6);
});

test('the model list is what the site\'s key may use, a price per call included', async () => {
  const { models, failed } = (await call('GET', `/api/openrouter/models?siteId=${site}&refresh=1`)).data;
  assert.equal(modelsAuth, 'Bearer test-key', 'read with the site\'s key');
  assert.deepEqual(models.map(m => [m.id, m.vision, m.video, m.requestPrice]), [['vendor/eye', true, true, 0], ['vendor/song', true, false, 0.04]], 'only the key\'s models, the one that takes video marked, the music model with its price per call');
  assert.deepEqual(failed, []);
});

test('every call asks for the cheapest host of its model first', async () => {
  assert.ok(sent.length >= 4, `${sent.length} calls were made`);
  assert.ok(sent.every(b => b.provider?.sort === 'price'), JSON.stringify(sent.map(b => b.provider)));
});

test('a list that does not say which models see pictures: no guess, the picture check asks each one with the key', async () => {
  const set = apiKey => call('PUT', `/api/settings?siteId=${site}`, { providers: { openai: { label: 'Direct', baseUrl: `http://127.0.0.1:${AI_PORT}/direct`, apiKey } } });
  const listed = async () => (await call('GET', `/api/openrouter/models?siteId=${site}`)).data.models.filter(m => m.provider === 'openai').map(m => [m.id, m.vision, m.checkError || '']);
  assert.equal((await set('direct-key')).status, 200);
  assert.deepEqual(await listed(), [['openai:blind-model', null, ''], ['openai:eye-model', null, ''], ['openai:gone-model', null, '']], 'not marked either way');
  const run = (await call('POST', `/api/openrouter/models/check?siteId=${site}`, { provider: 'openai' })).data;
  assert.deepEqual({ ...run, since: typeof run.since }, { since: 'number', checked: 3, left: 0, vision: 1, noPictures: 1, failed: 1 });
  assert.deepEqual(pictureAsks.map(a => a.join(' ')).sort(), ['blind-model true Bearer direct-key', 'eye-model true Bearer direct-key', 'gone-model true Bearer direct-key'], 'each asked once, with the picture, through the provider\'s key');
  assert.deepEqual(await listed(), [['openai:blind-model', false, ''], ['openai:eye-model', true, ''], ['openai:gone-model', null, 'The model `gone-model` does not exist or you do not have access to it.']]);
  // The same run asked again does not ask the failed model twice; a later run does.
  assert.equal((await call('POST', `/api/openrouter/models/check?siteId=${site}`, { provider: 'openai', since: run.since })).data.checked, 0);
  assert.equal((await call('POST', `/api/openrouter/models/check?siteId=${site}`, { provider: 'openai', since: run.since + 1e6 })).data.checked, 1);
  // The answers were given for that key: with another, nothing is known again.
  assert.equal((await set('another-key')).status, 200);
  assert.deepEqual((await listed()).map(([, vision]) => vision), [null, null, null]);
});
