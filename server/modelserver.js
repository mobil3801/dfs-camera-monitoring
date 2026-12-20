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

export const MODEL_PORT = 11443;

// ---------- the link ----------
// How this server reaches the model server: { url, tls } (the request options that show this side's certificate and
// accept the model server's alone), or null when there is none.
function link() {
  const m = db.modelServer, c = db.modelClient;
  if (m?.cert && c?.key) return { url: `https://${m.host}:${m.port}`, tls: { ca: [m.cert], cert: c.cert, key: c.key, checkServerIdentity: () => undefined } };
  return LOCAL_AI_URL ? { url: LOCAL_AI_URL, tls: {} } : null;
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
    const req = (l.url.startsWith('https:') ? https : http).request(l.url + pathname, { method: data ? 'POST' : 'GET', agent: false, ...l.tls, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('The vision model server did not answer in time.'), { name: 'TimeoutError' })), timeoutMs);
    req.on('error', e => { clearTimeout(timer); reject(e.name === 'TimeoutError' ? e : new Error(`The vision model server cannot be reached: ${why(e)}.`)); });
    req.on('response', res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('end', () => {
        clearTimeout(timer);
        let j = null; try { j = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* not JSON */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && j && !j.error) return resolve(j);
        reject(fail(String(j?.error?.message || j?.error || `The vision model server answered HTTP ${res.statusCode}`), res.statusCode >= 400 ? res.statusCode : 502));
      });
    });
    req.end(data || undefined);
  });
}

// ---------- its state ----------
// What Settings and the Admin Panel show of it: state 'off' (none set up), 'unreachable', 'missing' (it answers, but
// has not got the model), 'ready'; where the loaded model runs (gpu: the share of it on the graphics card, in
// percent; null while it is not loaded) and the last error. Read every CHECK_MS.
const CHECK_MS = 30e3;
const status = { model: LOCAL_AI_MODEL, state: 'off', gpu: null, error: '', t: 0 };
export const modelStatus = () => ({ ...status });
const tagged = name => name.includes(':') ? name : name + ':latest';
export async function checkModelServer() {
  if (!link()) return Object.assign(status, { state: 'off', gpu: null, error: '', t: Date.now() });
  try {
    const want = tagged(LOCAL_AI_MODEL), has = ((await call('/api/tags')).models || []).some(m => m.name === want || m.model === want);
    const run = ((await call('/api/ps')).models || []).find(m => m.name === want || m.model === want);
    Object.assign(status, { state: has ? 'ready' : 'missing', gpu: run?.size ? Math.round((run.size_vram || 0) / run.size * 100) : null, error: has ? '' : `It has not got the model ${LOCAL_AI_MODEL}: run the setup command on it again.` });
  } catch (e) {
    if (status.state !== 'unreachable') console.warn(`[models] vision model server: ${e.message}`);
    Object.assign(status, { state: 'unreachable', gpu: null, error: e.message });
  }
  status.t = Date.now();
  return status;
}
export function startModelServer() {
  checkModelServer();
  setInterval(checkModelServer, CHECK_MS).unref();
}
// For the System tab's warnings (metrics.js): a model server that is set up and cannot answer looks.
export const modelWarnings = () => ['unreachable', 'missing'].includes(status.state) ? [`The vision model server is set up but cannot answer: the sites that picked its model get no AI looks. ${status.error}`] : [];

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
export async function setupCommand(port = db.modelServer?.port || MODEL_PORT) {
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
// Adds (or replaces) the model server: its certificate is read now and is the only one accepted from then on. It
// must answer with the model, or nothing is saved. Resolves to its view.
export async function addModelServer(host, port) {
  const c = await identity(), was = db.modelServer;
  db.modelServer = { host, port, cert: await shownCert(host, port, c), addedAt: Date.now() };
  const s = await checkModelServer();
  if (s.state !== 'ready') { const error = s.error; db.modelServer = was; await checkModelServer(); throw new Error(error); }
  saveDb();
  return modelView();
}
export function removeModelServer() { delete db.modelServer; saveDb(); return checkModelServer(); }
// The model server as the pages get it.
export const modelView = () => ({ server: db.modelServer ? { host: db.modelServer.host, port: db.modelServer.port, fingerprint: fingerprint(db.modelServer.cert), addedAt: db.modelServer.addedAt } : null, status: modelStatus(), parallel: LOCAL_AI_PARALLEL });

// ---------- shared with the site servers ----------
// What a site server needs to call the model server itself, and a mark of it: the console sends it again whenever a
// site server's own mark differs (servers.js poll). {} and '' = no model server.
export const modelShare = () => db.modelServer?.cert && db.modelClient?.key ? { server: db.modelServer, client: db.modelClient } : {};
export const modelMark = () => { const s = modelShare(); return s.server ? crypto.createHash('sha256').update(JSON.stringify([s.server.host, s.server.port, s.server.cert, s.client.cert])).digest('hex').slice(0, 16) : ''; };
// A site server takes what its console sent.
export function takeModelShare(b) {
  const ok = b?.server?.cert && b?.client?.key && typeof b.server.host === 'string' && Number.isInteger(b.server.port);
  if (ok) { db.modelServer = { host: b.server.host, port: b.server.port, cert: String(b.server.cert), addedAt: b.server.addedAt || Date.now() }; db.modelClient = { cert: String(b.client.cert), key: String(b.client.key) }; }
  else { delete db.modelServer; delete db.modelClient; }
  saveDb();
  return checkModelServer();
}
