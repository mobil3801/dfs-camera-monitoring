import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { WebSocket } from 'ws';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-edge-test-'));
process.env.DATA_DIR = dir;
const { db, initSite, siteSettings, flushAll } = await import('../server/db.js');
const { tokenHash, tokenMatches, edgeAssigned, edgeConfig, publicEdge, validateProvision } = await import('../server/site-servers.js');
const { siteEdgeApi } = await import('../server/site-edge-api.js');
const { edgeLiveUpgrade, edgeFollow } = await import('../server/site-edge-live.js');
const { chat } = await import('../server/openrouter.js');

const a = { id: 's_test_a', name: 'Store A' }, b = { id: 's_test_b', name: 'Store B' };
db.sites = [a,b]; db.cameras = []; db.rules = []; db.recorders = []; db.alerts = [];
for (const s of db.sites) initSite(s);
const ca = { id: 'c_test_a', siteId: a.id, name: 'Register', enabled: false }, cb = { id: 'c_test_b', siteId: b.id, name: 'Other', enabled: false };
db.cameras = [ca, cb];
const rule = db.rules.find(r => r.siteId === a.id); rule.cameraIds = [ca.id]; rule.enabled = true;
const secret = 'a'.repeat(64), other = 'b'.repeat(64);
db.siteServers = { [a.id]: { siteId: a.id, tokenHash: tokenHash(secret), active: false, model: 'local-vision', status: 'installing' }, [b.id]: { siteId: b.id, tokenHash: tokenHash(other), active: false, model: 'other-vision' } };
siteSettings(a.id).openrouter.apiKey = 'SECRET_CLOUD_KEY';
siteSettings(a.id).providers.google.apiKey = 'SECRET_GOOGLE_KEY';
siteSettings(a.id).notifications.telegramToken = 'SECRET_TELEGRAM';
siteSettings(a.id).pos.token = 'SECRET_POS';
siteSettings(a.id).agents.models[rule.id] = 'cloud/model';
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/site-edge', siteEdgeApi);
const server = http.createServer(app);
edgeLiveUpgrade(server);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const call = (site, token, route, body) => fetch(origin + '/api/site-edge/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'X-DFS-Site': site }, body: JSON.stringify(body) });
after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); flushAll(); fs.rmSync(dir, { recursive: true, force: true }); });

test('site worker config contains exactly its own cameras, rules, zones and local model, no cloud or notification keys', () => {
  const conf = edgeConfig(a.id, 'local-vision');
  assert.deepEqual(conf.cameras.map(c => c.id), [ca.id]);
  assert.ok(conf.rules.every(r => r.siteId === a.id));
  assert.equal(conf.settings.openrouter.model, 'openai:local-vision');
  assert.deepEqual(conf.settings.agents.models, {});
  assert.equal(conf.settings.providers.openai.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.ok(!JSON.stringify(conf).includes('SECRET_'));
  assert.equal(tokenMatches(db.siteServers[a.id], secret), true);
  assert.equal(tokenMatches(db.siteServers[a.id], other), false);
  assert.ok(!JSON.stringify(publicEdge(db.siteServers[a.id])).includes(tokenHash(secret)));
});
test('a worker needs authentication and a successful vision check before it gets monitoring ownership', async () => {
  assert.equal((await call(a.id, other, 'sync', { ready: true })).status, 401);
  let res = await call(a.id, secret, 'sync', { ready: false });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).active, false); assert.equal(edgeAssigned(a.id), false);
  res = await call(a.id, secret, 'sync', { ready: true });
  assert.equal((await res.json()).active, true); assert.equal(edgeAssigned(a.id), true);
  assert.equal(edgeAssigned(b.id), false);
  await assert.rejects(chat({ siteId: a.id, messages: [{ role: 'user', content: 'test' }] }), /dedicated VPS/i);
});
test('remote alerts are isolated by site and idempotently persisted', async () => {
  const alert = { id: 'a_edge_test', siteId: a.id, camId: ca.id, ruleId: rule.id, kind: 'rule', severity: 'warning', title: 'Test', time: Date.now(), confidence: 0.8 };
  assert.equal((await call(a.id, secret, 'alerts', { alert: { ...alert, camId: cb.id } })).status, 422);
  assert.equal((await call(b.id, other, 'alerts', { alert })).status, 422);
  assert.equal((await call(a.id, secret, 'alerts', { alert })).status, 200);
  assert.equal((await call(a.id, secret, 'alerts', { alert })).status, 200);
  assert.equal(db.alerts.filter(x => x.id === alert.id).length, 1);
  db.alerts = db.alerts.filter(x => x.id !== alert.id);
  assert.equal((await call(a.id, secret, 'alerts', { alert })).status, 200);
  assert.equal(db.alerts.filter(x => x.id === alert.id).length, 0, 'deleted alert is not resurrected by a retry');
});
test('worker live subscriptions deliver a frame only for the assigned site', async () => {
  const url = origin.replace('http:', 'ws:') + '/site-edge-live';
  const ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + secret, 'X-DFS-Site': a.id } });
  await new Promise((resolve,reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const jpeg = Buffer.from([255,216,255,217]);
  let un;
  try {
    const frame = new Promise(resolve => { un = edgeFollow(ca.id, 'sub', resolve); });
    const k = Buffer.from(ca.id + ':sub');
    ws.send(Buffer.concat([Buffer.from([k.length]), k, jpeg]));
    assert.deepEqual(await frame, jpeg);
  } finally { un?.(); ws.close(); await new Promise(r => ws.once('close', r)); }
});
test('installer refuses cloud tags, non-HTTPS controller URLs, and unpinned SSH hosts', () => {
  const options = { host: 'vps.example.com', user: 'root', port: 22, origin: 'https://console.example.com', model: 'vision-model:8b', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nxxx\n', hostKey: 'ssh-ed25519 AAAA' };
  assert.equal(validateProvision(options).host, options.host);
  assert.throws(() => validateProvision({ ...options, origin: 'http://console.example.com' }), /HTTPS/);
  assert.throws(() => validateProvision({ ...options, hostKey: '' }), /host public key/);
  assert.throws(() => validateProvision({ ...options, model: 'model:cloud' }), /model/);
});
