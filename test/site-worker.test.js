// Actual worker process, HTTPS controller and loopback stand-in for a vision
// model. Does not expose, download or access a real DVR, VPS, or AI provider.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-worker-test-'));
process.env.DATA_DIR = path.join(dir, 'controller');
const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
const { db, initSite, siteSettings, flushAll } = await import('../server/db.js');
const { tokenHash } = await import('../server/site-servers.js');
const { siteEdgeApi } = await import('../server/site-edge-api.js');
const { edgeLiveUpgrade, edgeRequest } = await import('../server/site-edge-live.js');
const s = { id: 's_edge_demo', name: 'Dedicated demo' }, token = 'e'.repeat(64);
db.sites = [s]; db.rules = []; db.cameras = []; db.recorders = []; db.alerts = [];
initSite(s);
const cam = { id: 'c_edge_demo', siteId: s.id, name: 'Demo', sourceType: 'demo', enabled: true, ai: { stream: 'sub' } };
db.cameras.push(cam);
const rule = db.rules.find(r => r.key === 'fire'); rule.enabled = true; rule.cameraIds = [cam.id]; rule.cooldownSec = 120;
rule.actions = { text: rule.prompt, detect: rule.prompt, mark: 'auto', alert: true, notify: null, zones: 'only', plates: false, v: 999 };
Object.assign(siteSettings(s.id).analysis, { motionGate: false, defaultIntervalSec: 5, personCheck: false, personTrack: false, cashWatch: false, motionStrip: false, heartbeatSec: 0 });
siteSettings(s.id).clips.enabled = false;
db.siteServers = { [s.id]: { siteId: s.id, tokenHash: tokenHash(token), active: false, model: 'vision-test', status: 'installing' } };

let mock, central, child, logs = '', modelCalls = [];
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', r));
const waitFor = async (predicate, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (predicate()) return; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out: ' + logs.slice(-4000)); };
after(async () => {
  if (child?.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
  for (const x of [mock, central]) if (x) { x.closeAllConnections(); await new Promise(r => x.close(r)); }
  flushAll(); fs.rmSync(dir, { recursive: true, force: true });
});

test('worker passes a local image probe, starts its site engine, forwards a real rule alert and routes manual AI without a cloud key', { timeout: 50000 }, async () => {
  try { execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' }); }
  catch { throw new Error('OpenSSL is required to run the local TLS integration test'); }
  mock = http.createServer((req,res) => {
    if (req.url === '/api/show') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ capabilities: ['vision'] }));
    let data = ''; req.on('data', c => data += c); req.on('end', () => {
      const q = JSON.parse(data), user = q.messages.at(-1).content, text = typeof user === 'string' ? user : user.find(p => p.type === 'text').text;
      modelCalls.push(q.model);
      const content = text.includes('What colour is this picture') ? 'red' : text === 'Manual check' ? 'Local answer' :
        JSON.stringify({ description: 'Simulated fire', people: 0, vehicles: 0, tags: [], objects: [{ label: 'fire', box: [0.3,0.3,0.2,0.2], rules: ['R1'] }], rules: [{ id: 'R1', matched: true, confidence: 0.95, evidence: 'visible flame', summary: 'Simulated test event' }] });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ model: q.model, choices: [{ message: { content }, finish_reason: 'stop' }], usage: { total_tokens: 20 } }));
    });
  });
  await listen(mock);
  const app = express(); app.use(express.json({ limit: '2mb' })); app.use('/api/site-edge', siteEdgeApi);
  central = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, app); edgeLiveUpgrade(central); await listen(central);
  child = spawn(process.execPath, ['server/site-worker.js'], { env: { ...process.env, DATA_DIR: path.join(dir, 'worker'), DFS_EDGE_ORIGIN: 'https://127.0.0.1:' + central.address().port,
      DFS_EDGE_SITE: s.id, DFS_EDGE_TOKEN: token, DFS_EDGE_MODEL: 'vision-test', DFS_EDGE_OLLAMA_PORT: String(mock.address().port), NODE_EXTRA_CA_CERTS: cert }, stdio: ['ignore','pipe','pipe'] });
  child.stdout.on('data', d => logs += d); child.stderr.on('data', d => logs += d);
  await waitFor(() => db.siteServers[s.id].active);
  await waitFor(() => db.alerts.some(a => a.ruleId === rule.id && a.source === 'site-vps'));
  const alert = db.alerts.find(a => a.ruleId === rule.id);
  assert.equal(alert.camId, cam.id);
  assert.ok(alert.frame);
  let answer;
  for (let i = 0; i < 20 && !answer; i++) {
    try { answer = await edgeRequest(s.id, 'chat', { messages: [{ role: 'user', content: 'Manual check' }] }); } catch { await new Promise(r => setTimeout(r, 500)); }
  }
  assert.equal(answer?.text, 'Local answer');
  assert.ok(modelCalls.length >= 3);
  assert.ok(modelCalls.every(x => x === 'vision-test'));
});
