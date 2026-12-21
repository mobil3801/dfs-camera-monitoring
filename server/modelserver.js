// The vision model server (README "Vision model server"): one machine with a graphics card that runs the vision
// model (Ollama) for every site, the console's own and each site server's. No server runs a model beside the app.
//
// It is set up with one command, run once on that machine (scripts/setup-model-server.sh, as Admin Panel → Site
// servers shows it): the model server then answers over https on one port, and only to a caller that shows this
// console's certificate (db.modelClient: made here once, its key never leaves the console and its site servers).
// The console in turn accepts only the certificate the model server showed when it was added (db.modelServer.cert).
// So no password or key is typed anywhere. A site server gets both from its console (servers.js, api.js
// PUT /hub/model-server) and calls the model server itself.
//
// Or it is reached through Open WebUI, with an API key and no command (db.modelServer { url, apiKey }): Hostinger's GPU
// servers with a model come with Open WebUI beside Ollama, and Open WebUI passes Ollama's own API on under /ollama to
// whoever shows one of its API keys (docs.openwebui.com/reference/api). The key must be an administrator's: only an
// administrator is shown which models are running (/ollama/api/ps). A site server gets the address and the key.
//
// LOCAL_AI_URL (config.js) names a model server by its plain address instead: a developer's PC, the tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { db, saveDb } from './db.js';
import { ROOT, LOCAL_AI_URL, LOCAL_AI_MODEL, LOCAL_AI_PARALLEL } from './config.js';
import { masked, isMasked, sameHost } from './shared.js';

export const MODEL_PORT = 11443;

// ---------- the link ----------
// How this server reaches the model server: { url, tls, headers }, the request options: this side's certificate and
// the model server's alone (one set up with the command), or Open WebUI's API key; null when there is none.
function link() {
  const m = db.modelServer, c = db.modelClient;
  if (m?.apiKey) return { url: `${m.url}/ollama`, tls: {}, headers: { authorization: `Bearer ${m.apiKey}` } };
  if (m?.cert && c?.key) return { url: `https://${m.host}:${m.port}`, tls: { ca: [m.cert], cert: c.cert, key: c.key, checkServerIdentity: () => undefined }, headers: {} };
  return LOCAL_AI_URL ? { url: LOCAL_AI_URL, tls: {}, headers: {} } : null;
}
export const hasModelServer = () => !!link();
const fail = (msg, status) => Object.assign(new Error(msg), { status });
// Why a request did not get through, in words an operator can act on.
const why = e => (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(e.code || '') ? 'it shows another certificate than when it was added (set up again? Remove it under Admin Panel → Site servers and add it again)'
  : e.code === 'ECONNREFUSED' ? 'nothing answers on its port' : ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND'].includes(e.code) ? 'no way to its address' : e.message);
// One JSON call to the model server (Ollama's own API: /api/chat, /api/tags, /api/ps, /api/show): a POST with body,
// a GET without. Rejects with what it said (err.status), with a TimeoutError after timeoutMs, or with why it could
// not be reached.
export function call(pathname, body, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const l = link();
    if (!l) return reject(fail('No vision model server is set up (Admin Panel → Site servers).', 400));
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = (l.url.startsWith('https:') ? https : http).request(l.url + pathname, { method: data ? 'POST' : 'GET', agent: false, ...l.tls, headers: { ...l.headers, ...(data && { 'content-type': 'application/json', 'content-length': data.length }) } });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('The vision model server did not answer in time.'), { name: 'TimeoutError' })), timeoutMs);
    req.on('error', e => { clearTimeout(timer); reject(e.name === 'TimeoutError' ? e : new Error(`The vision model server cannot be reached: ${why(e)}.`)); });
    req.on('response', res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('end', () => {
        clearTimeout(timer);
        let j = null; try { j = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* not JSON */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && j && !j.error) return resolve(j);
        // Ollama says what went wrong in error, Open WebUI in detail.
        reject(fail(String(j?.error?.message || j?.error || (typeof j?.detail === 'string' && j.detail) || `The vision model server answered HTTP ${res.statusCode}`), res.statusCode >= 400 ? res.statusCode : 502));
      });
    });
    req.end(data || undefined);
  });
}

// ---------- its state ----------
// What Settings and the Admin Panel show of it: state 'off' (none set up), 'unreachable', 'missing' (it answers, but
// has not got the model), 'ready'; running: the model is loaded there (its /api/ps), loading: this server is having
// it loaded; where the loaded model runs (gpu: the share of it on the graphics card, in percent; null while it is
// not loaded) and the last error. Read every CHECK_MS.
// No call goes to a model that is not running (owner, 2026-12-20: "Never queue any calls while no model is running";
// providers.js sendLocal asks modelRunning): a model server that has the model and is not running it is asked once to
// load it (a chat call without messages: Ollama loads the model, and the setup keeps it loaded for good), and nothing
// else is sent to it meanwhile. onModelStop: told when the model stops running, for the calls waiting for a turn.
const CHECK_MS = 30e3, LOAD_MS = 10 * 60e3;
const status = { model: LOCAL_AI_MODEL, state: 'off', running: false, loading: false, gpu: null, error: '', t: 0 };
const stops = new Set();
let loadTried = 0;
export const modelStatus = () => ({ ...status });
export const modelRunning = () => status.state === 'ready' && status.running;
export const onModelStop = fn => stops.add(fn);
const tagged = name => name.includes(':') ? name : name + ':latest';
export async function checkModelServer() {
  const was = modelRunning();
  // What Open WebUI's refusal of the key means (401, 403): a key it does not take, or one that is not an administrator's.
  const refused = what => e => { throw db.modelServer?.apiKey && [401, 403].includes(e.status) ? fail(`Open WebUI ${what} (${e.message})`, e.status) : e; };
  if (!link()) Object.assign(status, { state: 'off', running: false, gpu: null, error: '' });
  else try {
    const want = tagged(LOCAL_AI_MODEL), has = ((await call('/api/tags').catch(refused('does not take this API key'))).models || []).some(m => m.name === want || m.model === want);
    const run = ((await call('/api/ps').catch(refused("shows which models are running to its administrators only: use an administrator's API key"))).models || []).find(m => m.name === want || m.model === want);
    Object.assign(status, { state: has ? 'ready' : 'missing', running: !!run, gpu: run?.size ? Math.round((run.size_vram || 0) / run.size * 100) : null, error: has ? '' : `It has not got the model ${LOCAL_AI_MODEL}: run the setup command on it again.` });
  } catch (e) {
    if (status.state !== 'unreachable') console.warn(`[models] vision model server: ${e.message}`);
    Object.assign(status, { state: 'unreachable', running: false, gpu: null, error: e.message });
  }
  status.t = Date.now();
  if (was && !modelRunning()) for (const fn of stops) fn();
  if (status.state === 'ready' && !status.running && !status.loading && Date.now() - loadTried >= CHECK_MS) loadModel();
  return status;
}
function loadModel() {
  status.loading = true;
  console.log(`[models] vision model server: loading ${LOCAL_AI_MODEL}`);
  call('/api/chat', { model: tagged(LOCAL_AI_MODEL), messages: [], stream: false }, LOAD_MS)
    .catch(e => console.warn(`[models] vision model server: ${LOCAL_AI_MODEL} did not load: ${e.message}`))
    .finally(() => { status.loading = false; loadTried = Date.now(); checkModelServer(); });
}
export function startModelServer() {
  checkModelServer();
  setInterval(checkModelServer, CHECK_MS).unref();
}
// For the System tab's warnings (metrics.js): a model server that is set up and cannot answer looks.
export const modelWarnings = () => ['unreachable', 'missing'].includes(status.state) ? [`The vision model server is set up but cannot answer: the sites that picked its model get no AI looks. ${status.error}`]
  : status.state === 'ready' && !status.running ? [`The vision model server's model is not running${status.loading ? ' (it is being loaded)' : ''}: the sites that picked it get no AI looks until it runs.`] : [];

// ---------- the console's side ----------
// This console's certificate for the model server, made once (openssl): { cert, key } as PEM.
function openssl(args) {
  return new Promise((resolve, reject) => execFile('openssl', args, { windowsHide: true }, (e, out, err) => e ? reject(new Error(e.code === 'ENOENT' ? "The program \"openssl\" is not installed on the console's server." : String(err || e.message).trim().slice(-300))) : resolve(out)));
}
async function identity() {
  if (db.modelClient?.key) return db.modelClient;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-model-'));
  try {
    const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
    await openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '3650', '-subj', '/CN=dfs-camera-console', '-keyout', key, '-out', cert]);
    db.modelClient = { cert: fs.readFileSync(cert, 'utf8'), key: fs.readFileSync(key, 'utf8') };
    saveDb();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return db.modelClient;
}
// The one line to run on the machine with the graphics card (as root, or with sudo): the setup script with its
// port, the model, how many looks at a time, and this console's certificate (public: no secret is in the line).
// The port is the one nginx listens on inside the machine (MODEL_PORT), not the saved one: a host that maps ports
// (Hostinger's exposed services) reaches it from another public port.
export async function setupCommand(port = MODEL_PORT) {
  const { cert } = await identity(), b64 = s => Buffer.from(s).toString('base64');
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'setup-model-server.sh'), 'utf8').replace(/\r\n/g, '\n');
  return `echo ${b64(script)} | base64 -d | sudo bash -s -- ${port} ${LOCAL_AI_MODEL} ${LOCAL_AI_PARALLEL} ${b64(cert)}`;
}
const fingerprint = pem => 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64')).digest('base64').replace(/=+$/, '');
// The certificate the server at host:port shows now, as PEM.
function shownCert(host, port, c) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, rejectUnauthorized: false, cert: c.cert, key: c.key, timeout: 10e3 }, () => {
      const raw = s.getPeerCertificate()?.raw; s.destroy();
      raw ? resolve(`-----BEGIN CERTIFICATE-----\n${raw.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`) : reject(new Error('It showed no certificate.'));
    });
    s.on('timeout', () => s.destroy(new Error('no answer in time')));
    s.on('error', e => reject(new Error(`No https answer from ${host} on port ${port}: ${why(e)}. Run the setup command on it first, and open its port to the internet.`)));
  });
}
// Adds (or replaces) the model server: one set up with the command ({ host, port }: its certificate is read now and is
// the only one accepted from then on), or Open WebUI ({ url, apiKey }: a key left blank or masked keeps the saved
// one, for the same host only, shared.js sameHost). It must answer with the model, or nothing is saved. Resolves to
// its view.
export async function addModelServer({ host, port, url, apiKey }) {
  const was = db.modelServer;
  if (url) {
    const key = String(apiKey ?? '').trim(), kept = (!key || isMasked(key)) && was?.apiKey && sameHost(was.url, url) ? was.apiKey : '';
    if (!kept && (!key || isMasked(key))) throw new Error("Enter an API key of Open WebUI's.");
    db.modelServer = { url, apiKey: kept || key, addedAt: Date.now() };
  } else db.modelServer = { host, port, cert: await shownCert(host, port, await identity()), addedAt: Date.now() };
  const s = await checkModelServer();
  if (s.state !== 'ready') { const error = s.error; db.modelServer = was; await checkModelServer(); throw new Error(error); }
  saveDb();
  return modelView();
}
export function removeModelServer() { delete db.modelServer; saveDb(); return checkModelServer(); }
// The model server as the pages get it: through: 'openwebui' (its address and the key masked) or 'command' (its
// address, port and certificate).
export function modelView() {
  const m = db.modelServer;
  const server = !m ? null : m.apiKey ? { through: 'openwebui', url: m.url, key: masked(m.apiKey), addedAt: m.addedAt } : { through: 'command', host: m.host, port: m.port, fingerprint: fingerprint(m.cert), addedAt: m.addedAt };
  return { server, status: modelStatus(), parallel: LOCAL_AI_PARALLEL };
}

// ---------- shared with the site servers ----------
// What a site server needs to call the model server itself, and a mark of it: the console sends it again whenever a
// site server's own mark differs (servers.js poll). {} and '' = no model server.
export const modelShare = () => db.modelServer?.apiKey ? { server: db.modelServer } : db.modelServer?.cert && db.modelClient?.key ? { server: db.modelServer, client: db.modelClient } : {};
export const modelMark = () => {
  const s = modelShare(), of = s.server?.apiKey ? [s.server.url, s.server.apiKey] : s.server && [s.server.host, s.server.port, s.server.cert, s.client.cert];
  return of ? crypto.createHash('sha256').update(JSON.stringify(of)).digest('hex').slice(0, 16) : '';
};
// A site server takes what its console sent.
export function takeModelShare(b) {
  const s = b?.server, keyed = typeof s?.url === 'string' && typeof s.apiKey === 'string' && !!s.apiKey;
  const ok = keyed || (s?.cert && b?.client?.key && typeof s.host === 'string' && Number.isInteger(s.port));
  delete db.modelServer; delete db.modelClient;
  if (keyed) db.modelServer = { url: s.url, apiKey: s.apiKey, addedAt: s.addedAt || Date.now() };
  else if (ok) { db.modelServer = { host: s.host, port: s.port, cert: String(s.cert), addedAt: s.addedAt || Date.now() }; db.modelClient = { cert: String(b.client.cert), key: String(b.client.key) }; }
  saveDb();
  return checkModelServer();
}
