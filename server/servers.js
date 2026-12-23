// Site servers (README "Site servers"): the servers this console installed the app on, each holding one site with its
// own recorder links, detection, alerts and storage. This module is the console's side of them: the list
// (db.servers), the console's SSH key, the compatibility check, the install with its progress, updates, removal,
// and the health check that runs every POLL_MS. Requests of signed-in users are sent on by forward.js.
//
// A server's record: { id, name, host, sshPort, port (the app's, https), hostKey (its SSH host key, as first seen:
// every later connection must show the same), key (shared with the app there: hub.js), cert (the app's certificate
// there, the only one this console accepts from it), siteId, state: 'new' | 'installing' | 'installed' | 'updating'
// | 'failed' | 'removing', steps, specs + verdict (the last check), build, pushed (the console build last sent),
// error, forSiteId + move (the console's site that is to run on it, and how its hand-over stands: site-move.js) }.
// key never leaves this console except into the server's own .env, and no page gets it (view).
//
// Access is by the console's own SSH key (DATA_DIR/ssh, made on first use): its public half is pasted into the new
// server once (hPanel → SSH keys, or one line in a terminal). The console never takes or stores a password, and it
// runs the system's ssh with fixed commands: what a user types (name, host, ports) is checked first and is never
// part of a command line's words.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import express from 'express';
import { db, saveDb, uid, audit, remoteCams } from './db.js';
import { DATA_DIR, ROOT, BUILD, VERSION } from './config.js';
import { sign, HUB_HEADER, SYSTEM } from './hub.js';
import { broadcast } from './events.js';
import { need, bad } from './auth.js';
import { str } from './shared.js';
import { poolSize } from './detector.js';
import { DETECTOR_MB } from './tuning.js';
import { fmtHM } from '../public/js/time.js';

const SSH_DIR = path.join(DATA_DIR, 'ssh'), KEY_FILE = path.join(SSH_DIR, 'id_ed25519');
const APP_DIR = '/opt/dfs-site', STORAGE = '/srv/dfs-site', APP_PORT = 8443;
// What a site server is built from: this console's own code, as it runs here (the Dockerfile copies the last three
// into the console's image for this).
const BUILD_FILES = ['server', 'public', 'scripts', 'package.json', 'package-lock.json', 'README.md', 'Dockerfile', 'docker-compose.site.yml', '.dockerignore'];
const POLL_MS = 10e3, DOWN_AFTER = 3; // a server counts as unreachable after this many checks in a row without an answer

// ---------- what a user types ----------
// A host name or an IPv4 address: letters, digits, dots and hyphens, never starting with a hyphen (an option to ssh).
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
export const cleanHost = v => { const h = String(v ?? '').trim().toLowerCase(); return HOST_RE.test(h) ? h : ''; };
export const cleanPort = (v, def) => { const n = v === undefined || v === '' ? def : Number(v); return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 0; };

// ---------- running programs ----------
// Runs a program to its end without a shell: resolves { code, out } (its output, the last 64 kB; code null when it
// was stopped at timeoutMs). input goes to its stdin; onLine gets each line as it is printed.
function run(cmd, args, { input = '', onLine, timeoutMs = 60e3 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '', rest = '';
    const take = d => {
      const s = d.toString();
      out = (out + s).slice(-65536);
      if (!onLine) return;
      const lines = (rest + s).split('\n'); rest = lines.pop();
      for (const l of lines) onLine(l.replace(/\r$/, ''));
    };
    p.stdout.on('data', take); p.stderr.on('data', take);
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', e => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `The program "${cmd}" is not installed on the console's server.` : e.message)); });
    p.on('close', code => { clearTimeout(timer); if (onLine && rest) onLine(rest); resolve({ code, out }); });
    p.stdin.on('error', () => { /* it ended before reading its input: its exit code says why */ });
    p.stdin.end(input);
  });
}
// The console's SSH key, made on first use; resolves to its public half, the line a new server must be given.
export async function publicKey() {
  if (!fs.existsSync(KEY_FILE)) {
    fs.mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });
    const r = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'dfs-camera-console', '-f', KEY_FILE]);
    if (r.code !== 0) throw new Error(`The console's SSH key could not be made: ${r.out.trim().slice(-200)}`);
  }
  return fs.readFileSync(KEY_FILE + '.pub', 'utf8').trim();
}
// The server's SSH host key as it shows it now ("ssh-ed25519 AAAA..."), and its fingerprint as ssh prints it.
export const fingerprint = hostKey => 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(String(hostKey).split(' ')[1] || '', 'base64')).digest('base64').replace(/=+$/, '');
async function scanHostKey(host, sshPort) {
  const r = await run('ssh-keyscan', ['-T', '8', '-t', 'ed25519', '-p', String(sshPort), host], { timeoutMs: 20e3 });
  const key = /^\S+ (ssh-ed25519 [A-Za-z0-9+/=]+)\s*$/m.exec(r.out)?.[1];
  if (!key) throw new Error(`No SSH answer from ${host} on port ${sshPort}. Check the address and the SSH port, and that the server is running.`);
  return key;
}
// ssh to the server as root with the console's key and nothing else: no password, no question, and only the host
// key that was seen when the server was added.
function sshArgs(s) {
  const known = path.join(SSH_DIR, `known_${s.id}`);
  fs.mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(known, `${s.sshPort === 22 ? s.host : `[${s.host}]:${s.sshPort}`} ${s.hostKey}\n`, { mode: 0o600 });
  return ['-i', KEY_FILE, '-p', String(s.sshPort), '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'PasswordAuthentication=no', '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${known}`, '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'LogLevel=ERROR', `root@${s.host}`];
}
// command: one of this module's own fixed commands. Why ssh could not do it, in words an operator can act on.
async function ssh(s, command, opts) {
  await publicKey();
  const r = await run('ssh', [...sshArgs(s), command], opts);
  if (r.code === 255) {
    const why = /Permission denied/i.test(r.out) ? "the server does not accept the console's SSH key yet: add the key shown under Admin Panel → Site servers to the server (root), then try again"
      : /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(r.out) ? 'the server shows another SSH host key than when it was added. If it was reinstalled, remove it here and add it again'
        : r.out.trim().split('\n').pop() || 'no connection';
    throw new Error(`SSH to ${s.host} failed: ${why}.`);
  }
  if (r.code === null) throw new Error(`SSH to ${s.host} took too long and was stopped.`);
  return r;
}

// ---------- the compatibility check ----------
// What scripts/check-server.sh printed -> { os, arch, cores, memMb, ... } (numbers where they are numbers).
export function parseCheck(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^([a-zA-Z0-9]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = /^-?\d+$/.test(m[2]) ? Number(m[2]) : m[2];
  }
  return out;
}
// The check's verdict: { ok, fails: what stops an install, warnings: what does not, cameras: about how many cameras
// the server carries }. The camera number is an estimate from the one server measured so far (8 cores at about half
// load and 4 GB in use with a busy store's 20 cameras): about 2.5 cameras a core, 200 MB a camera past the first GB.
// How many cameras fit: 2.5 a core, and 200 MB each of the memory the app (1 GB) and its detector threads
// (tuning.js DETECTOR_MB each, as many as detector.js poolSize runs there) leave.
export function judge(x, now = Date.now()) {
  const fails = [], warnings = [];
  if (!x.arch) return { ok: false, fails: ['The server did not answer the check.'], warnings, cameras: 0 };
  if (!x.root) fails.push('The console must sign in as root.');
  if (!['x86_64', 'aarch64'].includes(x.arch)) fails.push(`Its processor type (${x.arch}) is not supported: a 64-bit Intel/AMD or ARM server is needed.`);
  if (x.memMb < 3500) fails.push(`It has ${(x.memMb / 1024).toFixed(1)} GB of memory: at least 4 GB is needed.`);
  if (x.diskGb < 20) fails.push(`It has ${x.diskGb} GB of free disk: at least 20 GB is needed (the app, its models, and a month of alert clips).`);
  if (!x.docker && !x.apt) fails.push('Docker is not installed and cannot be installed by the console (no apt-get). Install Docker with its compose plugin first.');
  if (x.docker && !x.compose) fails.push("Its Docker has no 'docker compose'. Install the docker-compose-plugin package.");
  if (x.portBusy && !x.installed) fails.push('The port the app answers on is used by another program on that server.');
  if (!x.outbound || !x.registry) fails.push('It cannot reach the internet (github.com, Docker Hub), which the install needs to build the app and download the models.');
  if (!/^(ubuntu|debian)\b/.test(String(x.os))) warnings.push(`It runs ${x.os || 'an unknown system'}: the install is made for Ubuntu and Debian and may need help on others.`);
  if (x.cores < 4) warnings.push(`It has ${x.cores} CPU core${x.cores === 1 ? '' : 's'}: enough for a few cameras only.`);
  if (x.arch === 'x86_64' && !x.avx2) warnings.push('Its processor has no AVX2: the detectors run, but slower.');
  const skew = Math.abs(x.time * 1000 - now);
  if (skew > 90e3) warnings.push(`Its clock is ${Math.round(skew / 1000)} seconds off the console's: the install sets its time zone, but its time must be right too (timedatectl set-ntp true), or the console's requests are refused.`);
  if (x.recorder === 0) warnings.push("The recorder's address does not answer from this server: forward the recorder's ports on the store's router and allow this server's address there.");
  return { ok: !fails.length, fails, warnings, cameras: Math.max(0, Math.floor(Math.min(x.cores * 2.5, (x.memMb - 1000 - DETECTOR_MB * poolSize(x.cores, x.memMb)) / 200))) };
}
// rec: a recorder's address to test from that server ({ host, port }), or null.
async function checkServer(s, rec) {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'check-server.sh'), 'utf8').replace(/\r\n/g, '\n');
  const r = await ssh(s, `bash -s -- ${s.port}${rec ? ` ${rec.host} ${rec.port}` : ''}`, { input: script, timeoutMs: 60e3 });
  s.specs = parseCheck(r.out); s.verdict = judge(s.specs); s.checkedAt = Date.now();
  if (s.specs.address) s.address = String(s.specs.address);
  tell(s);
  return s;
}

// ---------- talking to the app on a site server ----------
// One request to the app there, signed as who asks (hub.js): https with the server's own certificate and no other;
// plain http only for a server on this same machine that has no certificate (the tests' stand-in). Returns the
// request, not yet ended: forward.js pipes a browser's request into it.
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+)$/;
// Can the console talk to the app there: it showed its certificate (the install's last steps), or it is on this machine.
export const linked = s => !!s.cert || LOOPBACK.test(s.host);
function link(s) {
  if (s.cert) return { secure: true, tls: { ca: [s.cert], checkServerIdentity: () => undefined } };
  if (LOOPBACK.test(s.host)) return { secure: false, tls: {} };
  throw new Error(`${s.name} is not installed yet.`);
}
// keep: the connection stays open for the next request to that server (a site's files, one after another: site-move.js).
const keepAlive = { true: new https.Agent({ keepAlive: true, maxSockets: 8 }), false: new http.Agent({ keepAlive: true, maxSockets: 8 }) };
export function request(s, method, pathAndQuery, who, headers = {}, keep = false) {
  const l = link(s);
  return (l.secure ? https : http).request({ host: s.host, port: s.port, method, path: pathAndQuery, agent: keep ? keepAlive[l.secure] : false, ...l.tls,
    headers: { ...headers, [HUB_HEADER]: sign(s.key, who, method, pathAndQuery) } });
}
// The address and options of a WebSocket to the app there (ws), signed the same way.
export function socketTo(s, pathAndQuery, who) {
  const l = link(s);
  return [`${l.secure ? 'wss' : 'ws'}://${s.host}:${s.port}${pathAndQuery}`, { ...l.tls, handshakeTimeout: 10e3, headers: { [HUB_HEADER]: sign(s.key, who, 'GET', pathAndQuery) } }];
}
// Why a request to the app there failed, in plain words where the cause is known: a certificate the console did not
// pin (the server was set up again, or something else answers at its address), a refused or timed-out connection.
const NOT_PINNED = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/;
const why = e => (NOT_PINNED.test(e.code || '') ? 'it shows another certificate than the one this console took at the install. If the server was set up again, press Install again; if not, something else answers at its address'
  : e.code === 'ECONNREFUSED' ? 'nothing answers on the app\'s port (the app is stopped, or the server is restarting)'
    : e.code === 'ETIMEDOUT' || e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? 'no way to it from this console (the server is off, or its firewall no longer lets this console\'s address in)' : e.message);
// A JSON call to the app there, as the console itself or as who (a user: hub.js whoOf). Rejects with the app's own
// error message, or with why it could not be reached; err.status is the app's status when it answered.
export function ask(s, method, pathAndQuery, body, { who = SYSTEM, timeoutMs = 15e3 } = {}) {
  return new Promise((resolve, reject) => {
    let req;
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    try { req = request(s, method, pathAndQuery, who, data ? { 'content-type': 'application/json', 'content-length': data.length } : {}); } catch (e) { return reject(e); }
    req.setTimeout(timeoutMs, () => req.destroy(new Error("no answer in time (the server is off or very busy, or its firewall no longer lets this console's address in)")));
    req.on('error', e => reject(new Error(`${s.name} (${s.host}) cannot be reached: ${why(e)}`)));
    req.on('response', res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('end', () => {
        let j = null; try { j = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* not JSON */ }
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(j);
        reject(Object.assign(new Error(j?.error || `${s.name} answered HTTP ${res.statusCode}`), { status: res.statusCode }));
      });
    });
    req.end(data || undefined);
  });
}

// ---------- the list ----------
const health = new Map(); // server id -> { ok, t: last answer, misses, error, info: the app's own report (api.js /hub/info) }
export const findServer = id => db.servers.find(s => s.id === id);
// The installed server a site runs on, or undefined (the site runs on this console).
export const serverOfSite = siteId => { const id = db.sites.find(x => x.id === siteId)?.serverId; return id ? db.servers.find(s => s.id === id && linked(s)) : undefined; };
export const serverOfCam = camId => { const c = remoteCams.get(camId); return c ? serverOfSite(c.siteId) : undefined; };
// Is the server answering? Unknown yet (just started) counts as yes: the first check says.
export const reachable = s => (health.get(s.id)?.misses || 0) < DOWN_AFTER;
// A server as the pages get it: without its key.
export function view(s) {
  const h = health.get(s.id), i = h?.info;
  return { id: s.id, name: s.name, host: s.host, sshPort: s.sshPort, port: s.port, address: s.address || '', fingerprint: fingerprint(s.hostKey), siteId: s.siteId || '', state: s.state, steps: s.steps || [], error: s.error || '',
    forSiteId: s.forSiteId || '', move: s.move || null, specs: s.specs || null, verdict: s.verdict || null, checkedAt: s.checkedAt || 0, installedAt: s.installedAt || 0, build: s.build || '', current: !!s.build && s.build === BUILD,
    health: linked(s) ? { ok: !!h?.ok, reachable: reachable(s), t: h?.t || 0, error: h?.error || '', now: i?.now || null, cores: i?.cores || 0, memTotal: i?.memTotal || 0, disk: i?.disk || null, version: i?.version || '', cameras: i?.cameras?.length || 0, warnings: i?.warnings || [], detection: i?.detection || null } : null };
}
// Told to the browsers that show the list, at most once a second while an install prints its lines.
const told = new Map();
export function tell(s, now = true) {
  if (now) saveDb();
  if (!now && Date.now() - (told.get(s.id) || 0) < 1000) return;
  told.set(s.id, Date.now());
  broadcast('server', view(s));
}

// ---------- install, update, remove ----------
const STEPS = [['upload', "This console's build is copied to the server"], ['docker', 'Docker'], ['firewall', 'Firewall: SSH and the app, from this console only'], ['cert', 'Certificate'],
  ['build', 'The app is built and started (a few minutes)'], ['connect', 'The console connects to it'], ['models', 'Models: the detectors'],
  ['tune', 'CPU tuning: the detectors measured on its processor']];
// One job at a time: an install builds an image, and two of them would only slow each other down.
let queue = Promise.resolve();
const busy = new Set();
// A server is worked on by one thing at a time: an install, a removal, or its site's hand-over (site-move.js takes
// and gives back the server with these two).
export const lockServer = s => (busy.has(s.id) ? false : (busy.add(s.id), true));
export const unlockServer = s => busy.delete(s.id);
function job(s, fn) {
  if (busy.has(s.id)) return false;
  busy.add(s.id);
  queue = queue.then(fn).catch(e => console.error(`[servers] ${s.name}:`, e.message)).finally(() => busy.delete(s.id));
  return true;
}
// This console's build, packed here and unpacked there over one SSH connection. The old code goes first, so a file
// that left the project is gone there too; .env, the certificate and the data are other folders.
function upload(s) {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-czf', '-', '-C', ROOT, ...BUILD_FILES.filter(f => fs.existsSync(path.join(ROOT, f)))], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const to = spawn('ssh', [...sshArgs(s), `mkdir -p ${APP_DIR} && cd ${APP_DIR} && rm -rf server public scripts && tar -xzf -`], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let err = '', done = false;
    const end = e => { if (done) return; done = true; clearTimeout(timer); tar.kill(); if (e) to.kill(); e ? reject(e) : resolve(); };
    const timer = setTimeout(() => end(new Error('Copying the build took too long and was stopped.')), 10 * 60e3);
    for (const p of [tar, to]) { p.stderr.on('data', d => { err = (err + d).slice(-2000); }); p.on('error', end); }
    to.stdout.resume(); to.stdin.on('error', () => {});
    tar.stdout.pipe(to.stdin);
    tar.on('close', code => { if (code) end(new Error(`Packing the build failed: ${err.trim().slice(-300)}`)); });
    to.on('close', code => end(code ? new Error(`Copying the build to ${s.host} failed: ${err.trim().slice(-300) || `ssh ended with code ${code}`}`) : null));
  });
}
// The whole install, step by step; the steps a script on the server does (scripts/setup-site-server.sh) are told by
// the "::step" lines it prints. Run again, it updates: the server keeps its .env lines of its own, its certificate
// and its data. update: the console sends a new build to a server that works; a failure then leaves it installed.
async function install(s, update = false) {
  await publicKey();
  Object.assign(s, { state: update ? 'updating' : 'installing', error: '', pushed: BUILD, steps: STEPS.map(([id, label]) => ({ id, label, state: 'waiting', msg: '' })) });
  tell(s);
  // warned: what the setup script could not do in the step that runs (its "::warn" line): the step ends as a
  // warning that stays on the server's card, where a step that went well ends as done.
  let cur = null, warned = '';
  const at = id => { if (cur) Object.assign(cur, warned ? { state: 'warning', msg: warned } : { state: 'done', msg: '' }); warned = ''; cur = s.steps.find(x => x.id === id) || cur; cur.state = 'running'; tell(s); };
  try {
    at('upload');
    await upload(s);
    // .env: the console's three lines replace the ones there; what the server's own setup or its owner added stays.
    const env = await ssh(s, `cd ${APP_DIR} && umask 077 && { grep -vE '^(HUB_KEY|APP_PORT|STORAGE_PATH)=' .env 2>/dev/null; cat; } > .env.new && mv .env.new .env`, { input: `HUB_KEY=${s.key}\nAPP_PORT=${s.port}\nSTORAGE_PATH=${STORAGE}\n` });
    if (env.code !== 0) throw new Error(`The settings file could not be written on the server: ${env.out.trim().slice(-200)}`);
    const last = []; let pem = '', inPem = false;
    const r = await ssh(s, `cd ${APP_DIR} && bash scripts/setup-site-server.sh`, { timeoutMs: 45 * 60e3, onLine: line => {
      const step = /^::step (\w+)/.exec(line);
      if (step) return at(step[1]);
      if (line.startsWith('::warn ')) { warned = line.slice(7).trim().slice(0, 400); return; }
      if (line.startsWith('::')) return;
      if (line.includes('BEGIN CERTIFICATE')) inPem = true;
      if (inPem) { pem += line + '\n'; if (line.includes('END CERTIFICATE')) inPem = false; return; }
      if (!line.trim()) return;
      last.push(line); if (last.length > 8) last.shift();
      cur.msg = line.trim().slice(0, 200); tell(s, false);
    } });
    if (r.code !== 0) throw new Error(last.join('\n').slice(-600) || `The setup script ended with code ${r.code}.`);
    if (!pem) throw new Error('The setup script did not show the certificate of the app.');
    s.cert = pem;
    at('connect');
    let info = null, why = null;
    for (let i = 0; i < 12 && !info; i++) info = await ask(s, 'GET', '/api/hub/info').catch(e => { why = e; return new Promise(res => setTimeout(() => res(null), 5000)); });
    if (!info) throw why;
    noteInfo(s, info);
    at('models');
    const models = await ask(s, 'POST', '/api/hub/models', {}, { timeoutMs: 60 * 60e3 });
    const failed = models.filter(m => !m.ok);
    // A model that could not be downloaded now is downloaded later (models.js: when it is first needed): no reason to fail.
    Object.assign(cur, failed.length ? { state: 'warning', msg: `Not downloaded yet, the server fetches them by itself later: ${failed.map(m => `${m.file} (${m.error})`).join('; ')}`.slice(0, 400) } : { state: 'done', msg: `${models.length} models in place` });
    cur = null;
    // The detectors' layout measured on its processor (tuning.js), once: an update keeps the one measured before. One
    // that cannot be measured leaves the detector going by its cores (a warning: Tune on Admin Panel → System later).
    at('tune');
    try {
      const t = await ask(s, 'POST', '/api/hub/tune', { again: false }, { timeoutMs: 15 * 60e3 });
      Object.assign(cur, { state: 'done', msg: `${t.kept ? 'As measured before: ' : ''}${t.workers} detector thread${t.workers === 1 ? '' : 's'} of ${t.threads} processor thread${t.threads === 1 ? '' : 's'}, ${t.perSecond} pictures a second (${t.cpu})`.slice(0, 400) });
    } catch (e) { Object.assign(cur, { state: 'warning', msg: `Not measured (${e.message}): its detectors go by its number of cores. Tune it on Admin Panel → System.`.slice(0, 400) }); }
    cur = null;
    Object.assign(s, { state: 'installed', installedAt: Date.now() });
    audit(`Site server ${s.name} (${s.host}) ${update ? 'updated to' : 'installed with'} build ${s.build}`, 'system');
  } catch (e) {
    if (cur) Object.assign(cur, { state: 'failed', msg: e.message.slice(0, 600) });
    Object.assign(s, { state: update && s.cert ? 'installed' : 'failed', error: `${update ? 'The update' : 'The install'} stopped at "${cur?.label || 'the start'}": ${e.message}`.slice(0, 800) });
    console.warn(`[servers] ${s.name}: ${s.error}`);
  }
  tell(s);
}
// Takes the app off the server: its container and image go; with data, so does everything the site recorded there.
async function removeServer(s, data) {
  const was = s.state;
  s.state = 'removing'; tell(s);
  try {
    const r = await ssh(s, `if cd ${APP_DIR} 2>/dev/null; then docker compose -f docker-compose.site.yml down --rmi local --remove-orphans; fi; rm -rf ${APP_DIR}${data ? ` ${STORAGE}` : ''}`, { timeoutMs: 5 * 60e3 });
    if (r.code !== 0) throw new Error(`The app could not be taken off ${s.host}: ${r.out.trim().slice(-300)}`);
  } catch (e) { s.state = was; tell(s); throw e; }
  drop(s);
}
function drop(s) {
  db.sites = db.sites.filter(site => site.serverId !== s.id); // its site, when the server is only forgotten: the site's records were on it
  for (const [id, c] of remoteCams) if (c.serverId === s.id) remoteCams.delete(id);
  db.servers = db.servers.filter(x => x !== s);
  health.delete(s.id);
  for (const f of [`known_${s.id}`]) fs.rmSync(path.join(SSH_DIR, f), { force: true });
  saveDb();
  broadcast('server', { id: s.id, gone: true });
}

// ---------- health ----------
// What the app there said of itself (api.js /hub/info): its build, its site, its cameras (db.js remoteCams: the
// console knows a camera of that site by this), its numbers, and its audit lines since the last ones taken.
export function noteInfo(s, info) {
  health.set(s.id, { ok: true, t: Date.now(), misses: 0, error: '', info });
  s.build = info.build;
  for (const [id, c] of remoteCams) if (c.serverId === s.id) remoteCams.delete(id);
  if (s.siteId) for (const c of info.cameras || []) remoteCams.set(c.id, { siteId: s.siteId, name: c.name, serverId: s.id });
  // Its audit log is its own; the console's log (Admin Panel) shows the same lines under the site's name.
  const site = db.sites.find(x => x.id === s.siteId), lines = (info.audit || []).filter(x => x.t > (s.auditAt || 0)).sort((a, b) => a.t - b.t);
  // Named by its site, unless the line names it already (a settings line starts with the site's name).
  const name = site?.name || s.name;
  for (const x of lines) { db.audit.unshift({ t: x.t, msg: x.msg.startsWith(`${name}:`) ? x.msg : `${name}: ${x.msg}`, type: x.type, user: x.user, ip: x.ip }); s.auditAt = x.t; }
  if (lines.length) { if (db.audit.length > 5000) db.audit.length = 5000; saveDb(); }
}
async function poll(s) {
  const was = view(s).health;
  try { noteInfo(s, await ask(s, 'GET', `/api/hub/info?since=${s.auditAt || 0}`, undefined, { timeoutMs: 8000 })); }
  catch (e) {
    const h = health.get(s.id) || { t: 0, misses: 0 };
    health.set(s.id, { ...h, ok: false, misses: h.misses + 1, error: e.message });
    if (!reachable(s) && h.misses + 1 === DOWN_AFTER) console.warn(`[servers] ${s.name} (${s.host}) does not answer: ${e.message}`);
  }
  const now = view(s).health;
  if (was.reachable !== now.reachable || was.ok !== now.ok) { if (now.reachable && !was.reachable) console.log(`[servers] ${s.name} answers again.`); tell(s, false); }
  // A console that runs a newer build sends it, once per build: console and site servers run the same code.
  if (now.ok && s.state === 'installed' && s.build !== BUILD && s.pushed !== BUILD) job(s, () => install(s, true));
}
// For the System tab's warnings (metrics.js): the site servers that do not answer, and what that means.
export function serverWarnings() {
  return db.servers.filter(s => linked(s) && !reachable(s)).map(s => {
    const h = health.get(s.id), site = db.sites.find(x => x.id === s.siteId);
    return `The site server ${s.name} (${s.host})${site ? `, which runs ${site.name},` : ''} has not answered${h?.t ? ` since ${fmtHM(h.t)}` : ''}: its live video and pages cannot be shown here. Its own detection, alerts and notifications go on if it is running. ${h?.error || ''}`.trim();
  });
}
// A server's numbers once more for the browsers that show the list (the 'server' event), every half minute.
let round = 0;
export function startServers() {
  // An install that was running when the console stopped did not finish.
  for (const s of db.servers) if (['installing', 'updating', 'removing'].includes(s.state)) Object.assign(s, { state: s.cert ? 'installed' : 'failed', error: 'The console restarted while this was running. Press Install to run it again.' });
  setInterval(() => {
    round++;
    for (const s of db.servers) if (linked(s) && !busy.has(s.id)) poll(s).then(() => { if (round % 3 === 0) broadcast('server', view(s)); }, () => {});
  }, POLL_MS).unref();
  for (const s of db.servers) if (linked(s)) poll(s).catch(() => {});
}

// ---------- sites on a server ----------
// A site comes to a server by its hand-over from this console (site-move.js). Its name and address stay the
// console's to set (pushSite).
export const pushSite = (s, site) => ask(s, 'PUT', `/api/sites/${site.id}?siteId=${site.id}`, { name: site.name, address: site.address });
// The site is deleted there with everything of it (everything: also when it still has cameras, as the route asks
// first: api.js); the app there starts over with an empty site.
export async function emptyServer(s, siteId, everything) {
  const r = await ask(s, 'DELETE', `/api/sites/${siteId}?siteId=${siteId}${everything ? '&everything=1' : ''}`, undefined, { timeoutMs: 60e3 });
  delete s.siteId;
  for (const [id, c] of remoteCams) if (c.serverId === s.id) remoteCams.delete(id);
  return r;
}

// ---------- Admin Panel → Site servers (admin.js mounts this under /admin/servers) ----------
export const serversApi = express.Router();
const one = (req, res) => findServer(req.params.id) || (bad(res, 'Not found', 404), null);
serversApi.get('/', need('servers.view'), async (req, res) => {
  let key = '', keyError = '';
  try { key = await publicKey(); } catch (e) { keyError = e.message; }
  res.json({ servers: db.servers.map(view), publicKey: key, keyError, build: BUILD, version: VERSION, steps: STEPS.map(([id, label]) => ({ id, label })) });
});
// Adds a server: its SSH host key is read now and shown (fingerprint), and is the only one accepted from then on.
serversApi.post('/', need('servers.create'), async (req, res) => {
  const name = str(req.body.name, 60), host = cleanHost(req.body.host), sshPort = cleanPort(req.body.sshPort, 22), port = cleanPort(req.body.port, APP_PORT);
  if (!name) return bad(res, 'Name is required');
  if (!host) return bad(res, "Enter the server's IP address or host name (letters, digits, dots and hyphens).");
  if (!sshPort || !port) return bad(res, 'A port is a number from 1 to 65535.');
  if (db.servers.some(s => s.host === host)) return bad(res, 'That server is in the list already.');
  let hostKey; try { await publicKey(); hostKey = await scanHostKey(host, sshPort); } catch (e) { return bad(res, e.message); }
  const site = req.body.siteId ? siteFor(req, null, String(req.body.siteId)) : null;
  if (typeof site === 'string') return bad(res, site);
  if (db.servers.some(s => s.host === host)) return bad(res, 'That server is in the list already.'); // added by another request while its host key was read
  const s = { id: uid('sv_'), name, host, sshPort, port, hostKey, key: crypto.randomBytes(32).toString('hex'), state: 'new', steps: [], createdAt: Date.now() };
  db.servers.push(s);
  audit(`Site server added: ${name} (${host}), SSH host key ${fingerprint(hostKey)}`);
  if (site) plan(s, site);
  tell(s);
  res.json(view(s));
  // Added for a site: the console goes on by itself. It checks the server and, when it fits, installs the app; the
  // site's hand-over follows the install (site-move.js). A server that does not fit shows why on its card.
  if (site) checkServer(s, null).then(() => { if (s.verdict.ok && job(s, () => install(s))) audit(`Site server ${s.name} (${s.host}): install started for ${site.name}`, 'system'); },
    e => { s.error = `The check did not run: ${e.message}`.slice(0, 800); tell(s); });
});
// The console's own site that may be given to a server (s: the server, or null for one being added): the site, or
// why not. Its hand-over is for someone who has the whole site.
function siteFor(req, s, siteId) {
  const site = db.sites.find(x => x.id === siteId);
  if (!site || !req.auth.scope.site(site.id)) return 'Pick one of the sites.';
  if (site.serverId) return `${site.name} runs on its own server already.`;
  const other = db.servers.find(x => x !== s && x.forSiteId === site.id);
  if (other) return `${site.name} is to run on ${other.name} already.`;
  return site;
}
// The site is to run on this server: its hand-over starts by itself once the app is installed there (site-move.js).
export function plan(s, site) {
  Object.assign(s, { forSiteId: site.id, move: { phase: 'waiting', msg: '', at: 0, done: 0, total: 0 } });
  audit(`Site server ${s.name} (${s.host}): ${site.name} is to run on it`);
}
// Which of the console's sites is to run on this server: { siteId } (its hand-over starts, or starts again after one
// that failed), or { siteId: '' } (called off; not while the site is on its way).
serversApi.post('/:id/site', need('servers.create'), (req, res) => {
  const s = one(req, res); if (!s) return;
  if (busy.has(s.id) || db.sites.some(x => x.moving === s.id)) return bad(res, 'This server is being worked on already.', 409);
  if (s.siteId) return bad(res, 'This server runs a site already. A site server holds one site.', 409);
  if (!req.body.siteId) { if (s.forSiteId) audit(`Site server ${s.name} (${s.host}): the site's move to it was called off`); delete s.forSiteId; delete s.move; tell(s); return res.json(view(s)); }
  const site = siteFor(req, s, String(req.body.siteId));
  if (typeof site === 'string') return bad(res, site);
  plan(s, site); tell(s);
  res.json(view(s));
});
serversApi.post('/:id/check', need('servers.create'), async (req, res) => {
  const s = one(req, res); if (!s) return;
  const rh = String(req.body.recorderHost ?? '').trim(), rec = rh ? { host: cleanHost(rh), port: cleanPort(req.body.recorderPort, 554) } : null;
  if (rec && (!rec.host || !rec.port)) return bad(res, "Enter the recorder's address as an IP address or host name, and its port as a number.");
  try { res.json(view(await checkServer(s, rec))); } catch (e) { bad(res, e.message, 502); }
});
// Install, or install again (an update, or a failed install run anew). The work goes on after the answer; the
// 'server' event tells its steps.
serversApi.post('/:id/install', need('servers.create'), (req, res) => {
  const s = one(req, res); if (!s) return;
  const update = s.state === 'installed';
  if (!job(s, () => install(s, update))) return bad(res, 'This server is being worked on already.', 409);
  audit(`Site server ${s.name} (${s.host}): ${update ? 'update' : 'install'} started`);
  res.status(202).json(view(s));
});
// ?data=1: what the site recorded there is deleted too. ?forget=1: only the console's record goes (a server that
// no longer exists, or cannot be reached).
serversApi.delete('/:id', need('servers.delete'), async (req, res) => {
  const s = one(req, res); if (!s) return;
  const site = db.sites.find(x => x.serverId === s.id), forget = req.query.forget === '1' || s.state === 'new';
  if (site && !forget) return bad(res, `${site.name} runs on this server. Delete the site first (Settings → Sites).`, 409);
  if (busy.has(s.id) || db.sites.some(x => x.moving === s.id)) return bad(res, 'This server is being worked on already.', 409);
  if (forget) { drop(s); audit(`Site server removed from the list: ${s.name} (${s.host})`); return res.json({ ok: true }); }
  busy.add(s.id);
  try { await removeServer(s, req.query.data === '1'); audit(`Site server removed: ${s.name} (${s.host})${req.query.data === '1' ? ', with its data' : ''}`); res.json({ ok: true }); }
  catch (e) { bad(res, `${e.message} If the server no longer exists, remove it from the list only.`, 502); }
  finally { busy.delete(s.id); }
});
