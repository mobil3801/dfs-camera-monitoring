// AI usage (Settings → AI models → AI usage), end to end: the real server on a spare port with an empty data folder
// and a local stand-in for OpenRouter. Shows that GET /api/ai/usage passes on what the provider reports for the key
// and nothing else, that every call is counted under the model its reply names with the token kinds and cost of
// that reply, that a failed call is counted without tokens or cost, and that calls counted before models were
// recorded come as rows without a model. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-usage-test-'));
const PORT = 26000 + Math.floor(Math.random() * 2000), AI_PORT = PORT + 1;
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1', OPENROUTER_BASE_URL: `http://127.0.0.1:${AI_PORT}`, OPENROUTER_API_KEY: 'test-key' });
delete process.env.APP_PASSWORD;
const BASE = `http://127.0.0.1:${PORT}`, PW = 'Correct-Horse-9';
const realLog = console.log, realWarn = console.warn; console.log = () => {}; console.warn = () => {};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- the provider's stand-in ----------
// What it reports for the key, and the usage it sends with a reply. keyDown: it refuses the key.
const KEY = { label: 'sk-or-v1-abc...123', usage: 12.5, usage_daily: 0.25, usage_weekly: 1.5, usage_monthly: 6, limit: 20, limit_remaining: 7.5, limit_reset: 'monthly', is_free_tier: false, free_model_daily_requests: { used: 3, limit: 1000, remaining: 997 } };
const REPLY_USAGE = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20, cost: 0.0015, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } };
let keyDown = false;
const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const ai = http.createServer((req, res) => {
  if (req.url === '/models') return json(res, 200, { data: [] });
  if (req.url === '/key') return keyDown ? json(res, 401, { error: { message: 'No auth credentials found' } }) : json(res, 200, { data: KEY });
  let body = ''; req.on('data', d => { body += d; });
  req.on('end', () => {
    if (JSON.parse(body).model === 'bad/model') return json(res, 500, { error: { message: 'The model is down' } });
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
  assert.equal(u.rows.length, 4);
});
