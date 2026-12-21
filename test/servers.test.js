// Site servers (README "Site servers"), without SSH: the console's signed word (hub.js), the compatibility check's
// reading and verdict (servers.js), and a site on its own server end to end: the real app twice on spare ports with
// empty data folders, one as the console (in this process) and one as a site server (a second process started with
// HUB_KEY), driven over HTTP the way the pages drive the console. Run with: node --test test/servers.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sign, verify, whoOf, SYSTEM, HUB_HEADER } from '../server/hub.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-console-test-')), FAR_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-site-test-'));
const PORT = 20000 + Math.floor(Math.random() * 2000), FAR_PORT = PORT + 2000;
const KEY = crypto.randomBytes(32).toString('hex'), PW = 'Correct-Horse-9';
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1' });
delete process.env.APP_PASSWORD; delete process.env.HUB_KEY; delete process.env.TLS_CERT;
const BASE = `http://127.0.0.1:${PORT}`, FAR = `http://127.0.0.1:${FAR_PORT}`;
const realLog = console.log; console.log = () => {};
let db, servers, far = null, cookie = '';
const SERVER = { id: 'sv_test', name: 'Stand-in server', host: '127.0.0.1', sshPort: 22, port: FAR_PORT, hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA==', key: KEY, state: 'installed', steps: [] };

// The console, as its signed-in administrator's browser.
async function con(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  return { status: res.status, data: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text(), headers: res.headers };
}
// The site server, asked straight: word = the header's value (none: no header).
async function site(method, url, word) {
  const res = await fetch(FAR + url, { method, headers: word === undefined ? {} : { [HUB_HEADER]: word } });
  return { status: res.status, data: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() };
}
const word = (who, method, url, key = KEY, now = Date.now()) => sign(key, who, method, url.split('?')[0], now);
const asked = (who, method, url) => site(method, url, word(who, method, url));
const up = async base => { for (let i = 0; i < 300; i++) { try { await fetch(base + '/api/setup/whoami'); return; } catch { await new Promise(r => setTimeout(r, 100)); } } throw new Error(`No server on ${base}`); };
const startFar = async () => {
  far = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { ...process.env, DATA_DIR: FAR_DATA, PORT: String(FAR_PORT), HOST: '127.0.0.1', HUB_KEY: KEY }, stdio: 'ignore' });
  await up(FAR);
};
const stopFar = () => new Promise(resolve => { if (!far) return resolve(); far.once('exit', resolve); far.kill(); far = null; });

before(async () => {
  await startFar();
  await import('../server/index.js');
  ({ db } = await import('../server/db.js'));
  servers = await import('../server/servers.js');
  await up(BASE);
  assert.equal((await con('POST', '/api/auth/setup', { username: 'owner', email: 'owner@example.com', name: 'The Owner', password: PW, confirm: PW })).status, 200);
});
after(async () => { console.log = realLog; await stopFar(); setTimeout(() => { for (const d of [DATA, FAR_DATA]) fs.rmSync(d, { recursive: true, force: true }); process.exit(); }, 200); });

test("the console's word: its key holder's, for one method and path, for a few minutes", () => {
  const who = { u: { id: 'u1', username: 'ann', name: 'Ann' }, admin: false, perms: ['live.view'], access: { all: false, siteIds: ['s1'], cameraIds: [] } };
  const now = 1_800_000_000_000, w = sign(KEY, who, 'get', '/api/cameras', now);
  const p = verify(KEY, w, 'GET', '/api/cameras', now + 5000);
  assert.equal(p.u.username, 'ann'); assert.deepEqual(p.perms, ['live.view']); assert.deepEqual(p.access.siteIds, ['s1']);
  assert.equal(verify(crypto.randomBytes(32).toString('hex'), w, 'GET', '/api/cameras', now), null, 'another key');
  assert.equal(verify('', w, 'GET', '/api/cameras', now), null, 'no key');
  assert.equal(verify(KEY, w, 'POST', '/api/cameras', now), null, 'another method');
  assert.equal(verify(KEY, w, 'GET', '/api/rules', now), null, 'another path');
  assert.equal(verify(KEY, w, 'GET', '/api/cameras', now + 10 * 60e3), null, 'ten minutes later');
  assert.equal(verify(KEY, w, 'GET', '/api/cameras', now - 10 * 60e3), null, 'from ten minutes ahead');
  assert.ok(verify(KEY, w, 'GET', '/api/cameras', now + 150e3), 'clocks that differ by two minutes still agree');
  // The content changed, the signature kept: an administrator made of a viewer.
  const [body, sig] = w.split('.'), forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), admin: true })).toString('base64url');
  assert.equal(verify(KEY, `${forged}.${sig}`, 'GET', '/api/cameras', now), null);
  for (const junk of ['', 'x', 'a.b.c', `${body}.`, `.${sig}`, undefined, null]) assert.equal(verify(KEY, junk, 'GET', '/api/cameras', now), null);
  // A user as the site server is told of them: an administrator needs no list, anyone else has theirs.
  const adminWho = whoOf({ user: { id: 'u2', username: 'root', name: '' }, admin: true, can: () => true, scope: { all: true } }, '203.0.113.5');
  assert.deepEqual([adminWho.admin, adminWho.perms, adminWho.access, adminWho.ip], [true, [], { all: true }, '203.0.113.5']);
  const some = whoOf({ user: { id: 'u3', username: 'bo', name: 'Bo', access: { all: false, siteIds: ['s1'], cameraIds: ['c9'] } }, admin: false, can: p2 => p2 === 'alerts.view', scope: { all: false } });
  assert.deepEqual([some.perms, some.access], [['alerts.view'], { all: false, siteIds: ['s1'], cameraIds: ['c9'] }]);
});

test("what a server offers: the check's lines, its verdict and the camera estimate", () => {
  const { parseCheck, judge } = servers, now = 1_800_000_000_000;
  const good = parseCheck(['os=ubuntu 24.04', 'arch=x86_64', 'root=1', 'cores=4', 'cpu=AMD EPYC 9354P', 'avx2=1', 'memMb=16000', 'diskGb=180', 'docker=', 'compose=0', 'apt=1', 'installed=0', 'portBusy=0',
    `time=${now / 1000}`, 'outbound=1', 'registry=1', 'address=203.0.113.10', 'console=198.51.100.7', 'recorder=1', 'Welcome to Ubuntu', ''].join('\n'));
  assert.deepEqual([good.os, good.cores, good.memMb, good.docker, good.address, good.recorder], ['ubuntu 24.04', 4, 16000, '', '203.0.113.10', 1]);
  assert.deepEqual(judge(good, now), { ok: true, fails: [], warnings: [], cameras: 10 }); // 4 cores: 10 cameras; Docker missing is no fault where apt can install it
  assert.equal(judge({ ...good, cores: 8, memMb: 3600 }, now).cameras, 13, 'memory is the limit');
  const bad = judge({ ...good, root: 0, arch: 'armv7l', memMb: 2000, diskGb: 8, apt: 0, portBusy: 1, outbound: 0 }, now);
  assert.equal(bad.ok, false); assert.equal(bad.fails.length, 7);
  assert.equal(judge({ ...good, portBusy: 1, installed: 1 }, now).ok, true, 'its own app holds the port');
  assert.equal(judge({ ...good, docker: '27.3.1', compose: 0 }, now).ok, false, 'a Docker without compose');
  const warned = judge({ ...good, os: 'almalinux 9', cores: 2, avx2: 0, time: now / 1000 + 400, recorder: 0 }, now);
  assert.equal(warned.ok, true); assert.equal(warned.warnings.length, 5);
  assert.equal(judge(parseCheck('ssh: connect to host'), now).ok, false, 'no answer is no fit');
});

test("a server's address and ports as typed: nothing that ssh could read as an option or a command", () => {
  const { cleanHost, cleanPort } = servers;
  for (const ok of ['203.0.113.10', 'srv1234.hstgr.cloud', 'Store-2.example.com']) assert.equal(cleanHost(` ${ok} `), ok.toLowerCase());
  for (const no of ['', '-oProxyCommand=id', 'a b', 'x;reboot', '$(id)', 'host/..', 'a..b', 'root@host', '[::1]', 'x'.repeat(300)]) assert.equal(cleanHost(no), '', no);
  assert.deepEqual([cleanPort('', 22), cleanPort(undefined, 8443), cleanPort('2222', 22), cleanPort('0', 22), cleanPort('70000', 22), cleanPort('22; id', 22), cleanPort('8.5', 22)], [22, 8443, 2222, 0, 0, 0, 0]);
});

test('the console itself takes no signed word: only a site server reads it', async () => {
  const res = await fetch(BASE + '/api/bootstrap', { headers: { [HUB_HEADER]: word(SYSTEM, 'GET', '/api/bootstrap') } });
  assert.equal(res.status, 401);
  assert.equal((await con('GET', '/api/hub/info')).status, 404, "the site server's own routes do not exist on a console");
});

test('a site server answers its console only, and checks each user as the console names them', async () => {
  for (const url of ['/api/bootstrap', '/api/cameras', '/api/session', '/api/hub/info', '/frames/x/1.jpg', '/clips/x/1.mp4']) assert.equal((await site('GET', url)).status, 401, url);
  assert.equal((await fetch(FAR + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'x', email: 'x@example.com', password: PW, confirm: PW }) })).status, 401, 'nobody makes an account there');
  assert.equal((await fetch(FAR + '/')).status, 404, 'it has no pages');
  assert.equal((await site('GET', '/api/bootstrap', word(SYSTEM, 'GET', '/api/bootstrap', crypto.randomBytes(32).toString('hex')))).status, 401, 'another key');
  assert.equal((await site('GET', '/api/bootstrap', word(SYSTEM, 'GET', '/api/cameras'))).status, 401, 'a word for another address');
  assert.equal((await site('GET', '/api/bootstrap', word(SYSTEM, 'GET', '/api/bootstrap', KEY, Date.now() - 10 * 60e3))).status, 401, 'an old word');
  const info = await asked(SYSTEM, 'GET', '/api/hub/info');
  assert.equal(info.status, 200); assert.ok(info.data.site.id); assert.match(info.data.build, /^[0-9a-f]{12}$/); assert.deepEqual(info.data.cameras, []);
  const id = info.data.site.id;
  // A user's request sent on is not the console itself, whoever the user is.
  const boss = { u: { id: 'u1', username: 'boss', name: 'Boss' }, admin: true };
  assert.equal((await asked(boss, 'GET', '/api/hub/info')).status, 404);
  const me = (await asked(boss, 'GET', `/api/bootstrap?siteId=${id}`)).data.me;
  assert.deepEqual([me.username, me.admin, me.allCameras], ['boss', true, true]);
  // Permissions and camera scope are the console's word, checked here by the same code as on the console.
  const viewer = (perms, siteIds = []) => ({ u: { id: 'u2', username: 'vi', name: 'Vi' }, admin: false, perms, access: { all: false, siteIds, cameraIds: [] } });
  assert.equal((await asked(viewer(['live.view'], [id]), 'GET', `/api/rules?siteId=${id}`)).status, 403, 'no permission to see rules');
  assert.equal((await asked(viewer(['ai.view']), 'GET', `/api/rules?siteId=${id}`)).status, 403, 'not their site');
  const rules = await asked(viewer(['ai.view'], [id]), 'GET', `/api/rules?siteId=${id}`);
  assert.equal(rules.status, 200); assert.ok(rules.data.length > 5 && rules.data.every(r => r.siteId === id));
  assert.equal((await asked(viewer(['ai.view', 'made.up', 'users.manage'], [id]), 'GET', '/api/admin/system')).status, 403, 'a permission that does not exist opens nothing');
});

let siteId = '';
test("the vision model server: set up with the console's certificate, added by the certificate it shows, passed on to a site server", async () => {
  const https = await import('node:https'), { execFileSync } = await import('node:child_process');
  const { modelShare, modelMark } = await import('../server/modelserver.js'), { LOCAL_AI_MODEL } = await import('../server/config.js');
  // Nothing is set up: the card says so, and gives the command with the console's certificate in it (no key).
  const first = (await con('GET', '/api/admin/servers/model')).data;
  assert.deepEqual([first.server, first.status.state, first.commandError], [null, 'off', '']);
  const [, port, model, parallel, cert64] = /bash -s -- (\d+) (\S+) (\d+) (\S+)$/.exec(first.command);
  const clientCert = Buffer.from(cert64, 'base64').toString();
  assert.deepEqual([port, model, parallel, clientCert.includes('BEGIN CERTIFICATE'), first.command.includes('PRIVATE')], ['11443', LOCAL_AI_MODEL, '4', true, false]);
  assert.match(Buffer.from(/^echo (\S+) \|/.exec(first.command)[1], 'base64').toString(), /ssl_verify_client on/);
  // A stand-in model server: https with a certificate of its own, answering only who shows the console's.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-model-test-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=stand-in', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
  let has = false;
  const gpu = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')), requestCert: true, rejectUnauthorized: true, ca: [clientCert] }, (req, res) =>
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(req.url === '/api/tags' ? { models: has ? [{ name: LOCAL_AI_MODEL }] : [] } : { models: [{ name: LOCAL_AI_MODEL, size: 100, size_vram: 100 }] })));
  await new Promise(r => gpu.listen(0, '127.0.0.1', r));
  const at = gpu.address().port;
  try {
    // Without the model it is not saved; with it, it is, and its certificate is the one it showed.
    const early = await con('POST', '/api/admin/servers/model', { host: '127.0.0.1', port: at });
    assert.equal(early.status, 502); assert.match(early.data.error, /has not got the model/);
    assert.equal((await con('GET', '/api/admin/servers/model')).data.server, null);
    has = true;
    const added = await con('POST', '/api/admin/servers/model', { host: '127.0.0.1', port: at });
    assert.deepEqual([added.status, added.data.server?.port, added.data.status.state, added.data.status.gpu], [200, at, 'ready', 100], JSON.stringify(added.data));
    assert.match(added.data.server.fingerprint, /^SHA256:/);
    assert.equal(JSON.stringify(added.data).includes('PRIVATE'), false, 'no page gets a key');
    // Someone without the console's certificate gets no answer from it.
    await assert.rejects(fetch(`https://127.0.0.1:${at}/api/tags`));
    assert.equal((await con('POST', '/api/admin/servers/model', { host: 'bad host', port: at })).status, 400);
    // A site server takes it from its console, calls the model server itself, and shows the console's mark from then on.
    assert.equal((await asked(SYSTEM, 'GET', '/api/hub/info')).data.modelMark, '');
    assert.deepEqual(await servers.ask(SERVER, 'PUT', '/api/hub/model-server', modelShare()), { state: 'ready' });
    assert.deepEqual([(await asked(SYSTEM, 'GET', '/api/hub/info')).data.modelMark, modelMark().length], [modelMark(), 16]);
    // Removed: off on the console, and on the site server once it is told.
    assert.equal((await con('DELETE', '/api/admin/servers/model')).data.status.state, 'off');
    assert.deepEqual(await servers.ask(SERVER, 'PUT', '/api/hub/model-server', modelShare()), { state: 'off' });
  } finally { gpu.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the vision model server through Open WebUI: added with an API key of an administrator, never shown whole, passed on to a site server', async () => {
  const http = await import('node:http'), { modelShare } = await import('../server/modelserver.js'), { LOCAL_AI_MODEL } = await import('../server/config.js');
  // A stand-in Open WebUI: Ollama's own API under /ollama, for its keys alone; which models run, for its administrators alone.
  const ADMIN = 'sk-' + 'a1'.repeat(16), USER = 'sk-' + 'b2'.repeat(16), seen = [];
  const webui = http.createServer((req, res) => {
    const key = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1], send = (code, j) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(j));
    seen.push(req.url);
    if (key !== ADMIN && key !== USER) return send(401, { detail: 'Not authenticated' });
    if (req.url === '/ollama/api/tags') return send(200, { models: [{ name: LOCAL_AI_MODEL, model: LOCAL_AI_MODEL }] });
    if (req.url === '/ollama/api/ps') return key === ADMIN ? send(200, { models: [{ name: LOCAL_AI_MODEL, model: LOCAL_AI_MODEL, size: 100, size_vram: 100 }] }) : send(401, { detail: 'You do not have permission to access this resource.' });
    send(404, { detail: 'Not Found' });
  });
  await new Promise(r => webui.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${webui.address().port}`;
  try {
    // A key it does not take, and a key that is not an administrator's (not shown which models run): nothing is saved.
    const wrong = await con('POST', '/api/admin/servers/model', { url, apiKey: 'sk-wrong' });
    assert.equal(wrong.status, 502); assert.match(wrong.data.error, /does not take this API key/);
    const user = await con('POST', '/api/admin/servers/model', { url: url + '/api/', apiKey: USER });
    assert.equal(user.status, 502); assert.match(user.data.error, /administrator/);
    assert.equal((await con('GET', '/api/admin/servers/model')).data.server, null);
    assert.equal((await con('POST', '/api/admin/servers/model', { url: 'ftp://example.com', apiKey: ADMIN })).status, 400);
    // An administrator's key: saved, at the address without the pasted /api; the pages see the key masked only.
    const added = await con('POST', '/api/admin/servers/model', { url: url + '/api', apiKey: ADMIN });
    assert.deepEqual([added.status, added.data.server?.through, added.data.server?.url, added.data.server?.key, added.data.status.state, added.data.status.running],
      [200, 'openwebui', url, '********' + ADMIN.slice(-4), 'ready', true], JSON.stringify(added.data));
    assert.equal(JSON.stringify(added.data).includes(ADMIN), false, 'no page gets the key');
    assert.ok(seen.includes('/ollama/api/ps'));
    // Changed with the key left blank: the saved key stays, for the same address.
    assert.equal((await con('POST', '/api/admin/servers/model', { url, apiKey: '' })).status, 200);
    // A site server takes it from its console and calls Open WebUI itself.
    assert.deepEqual(await servers.ask(SERVER, 'PUT', '/api/hub/model-server', modelShare()), { state: 'ready' });
  } finally {
    await con('DELETE', '/api/admin/servers/model');
    await servers.ask(SERVER, 'PUT', '/api/hub/model-server', modelShare()).catch(() => {});
    webui.close();
  }
});

test('a site on its own server: added on the console, kept on the server, used through the console', async () => {
  db.servers.push(structuredClone(SERVER));
  const local = db.sites[0].id, farId = (await asked(SYSTEM, 'GET', '/api/hub/info')).data.site.id;
  assert.equal((await con('POST', '/api/sites', { name: 'Rosedale', serverId: 'sv_none' })).status, 400, 'no such server');
  const added = await con('POST', '/api/sites', { name: 'Rosedale', address: '1 Main St', serverId: SERVER.id });
  assert.equal(added.status, 200);
  siteId = added.data.id;
  assert.equal(siteId, farId, "the site keeps the id it has on its server");
  assert.deepEqual(db.sites.find(s => s.id === siteId), { id: siteId, name: 'Rosedale', address: '1 Main St', serverId: SERVER.id });
  assert.equal(db.servers[0].siteId, siteId);
  assert.equal((await asked(SYSTEM, 'GET', '/api/hub/info')).data.site.name, 'Rosedale', 'named the same there');
  assert.equal((await con('POST', '/api/sites', { name: 'Second', serverId: SERVER.id })).status, 409, 'a site server holds one site');
  // Nothing of the site is kept on the console: its rules and cameras are the server's.
  assert.equal(db.rules.filter(r => r.siteId === siteId).length, 0);
  const rules = await con('GET', `/api/rules?siteId=${siteId}`);
  assert.equal(rules.status, 200); assert.ok(rules.data.length > 5 && rules.data.every(r => r.siteId === siteId));
  const cam = await con('POST', `/api/cameras?siteId=${siteId}`, { name: 'Front door', sourceType: 'rtsp', url: 'rtsp://127.0.0.1:9/stream' });
  assert.equal(cam.status, 200, JSON.stringify(cam.data));
  assert.equal(cam.data.siteId, siteId);
  assert.equal(db.cameras.length, 0);
  assert.equal(cam.headers.get('set-cookie'), null);
  // What a page starts with: every site, the far one's cameras from its server, and, when it is selected, its rules.
  const b = (await con('GET', `/api/bootstrap?siteId=${siteId}`)).data;
  assert.equal(b.siteId, siteId); assert.equal(b.me.username, 'owner');
  assert.deepEqual(b.sites.map(s => s.id).sort(), [local, siteId].sort());
  assert.deepEqual(b.sites.find(s => s.id === siteId).server, { id: SERVER.id, name: SERVER.name, address: '127.0.0.1', reachable: true });
  assert.equal(db.sites.find(s => s.id === siteId).server, undefined, 'the page gets a copy: the stored site is unchanged');
  assert.deepEqual(b.cameras.map(c => c.name), ['Front door']);
  assert.ok(b.rules.length > 5 && b.rules.every(r => r.siteId === siteId));
  const mine = (await con('GET', `/api/bootstrap?siteId=${local}`)).data;
  assert.ok(mine.rules.every(r => r.siteId === local)); assert.deepEqual(mine.cameras.map(c => c.name), ['Front door']);
  // A stored picture of that site is asked for there (none exists: its "not found" is the server's own answer).
  assert.equal((await con('GET', `/frames/${cam.data.id}/1.jpg?siteId=${siteId}`)).status, 404);
  // The site's name is the console's to set; its numbers are read there; what cannot be done from here says so.
  assert.equal((await con('PUT', `/api/sites/${siteId}`, { name: 'Rosedale store' })).status, 200);
  assert.equal((await asked(SYSTEM, 'GET', '/api/hub/info')).data.site.name, 'Rosedale store');
  const sys = await con('GET', `/api/admin/system?server=${SERVER.id}`);
  assert.equal(sys.status, 200); assert.ok(sys.data.host.cores > 0); assert.deepEqual(sys.data.ai.map(a => a.siteId), [siteId]);
  assert.deepEqual((await con('GET', '/api/admin/system')).data.ai.map(a => a.siteId), [local], "the console's own numbers leave the far site out");
  assert.equal((await con('POST', `/api/sites/${siteId}/move`, { to: local })).status, 409);
  assert.equal((await con('POST', `/api/storage/check?siteId=${siteId}`, { dir: '/tmp' })).status, 409);
  assert.equal((await con('DELETE', `/api/admin/servers/${SERVER.id}`)).status, 409, 'a server with a site is not removed');
  const list = (await con('GET', '/api/admin/servers')).data;
  assert.equal(list.servers.length, 1); assert.equal(list.servers[0].key, undefined, 'the shared key never reaches a page');
  assert.equal(JSON.stringify(list).includes(KEY), false);
});

test("what a site server tells reaches the console's browsers under its site, and its log lines the console's log", async () => {
  // The console's own event stream, as a browser reads it.
  const res = await fetch(BASE + '/api/events', { headers: { Cookie: cookie } }), reader = res.body.getReader(), dec = new TextDecoder();
  let heard = '';
  (async () => { for (;;) { const { done, value } = await reader.read(); if (done) return; heard += dec.decode(value); } })().catch(() => {});
  const rule = (await con('GET', `/api/rules?siteId=${siteId}`)).data[0];
  // The console connects to the site server's stream within seconds of the site being added; a change made there
  // through the console is told by the site server alone, so hearing it here is the relay at work.
  let told = null;
  for (let i = 0; i < 20 && !told; i++) {
    assert.equal((await con('PUT', `/api/rules/${rule.id}?siteId=${siteId}`, { severity: i % 2 ? 'warning' : 'critical' })).status, 200);
    await new Promise(r => setTimeout(r, 1000));
    told = /event: config\ndata: (.+)/.exec(heard)?.[1];
  }
  assert.ok(told, 'a config event came through');
  assert.equal(JSON.parse(told).siteId, siteId);
  await reader.cancel();
  // The site server's audit lines, named by its site, with the user who made the change.
  let line = null;
  for (let i = 0; i < 25 && !line; i++) { line = db.audit.find(x => /^Rosedale store: Camera added: Front door/.test(x.msg)); if (!line) await new Promise(r => setTimeout(r, 1000)); }
  assert.ok(line, 'the camera added there is in the console log');
  assert.equal(line.user, 'owner');
});

test('a site server that is away: its part says so, the console and its other sites go on; a deleted site leaves it empty', async () => {
  await stopFar();
  const gone = await con('GET', `/api/rules?siteId=${siteId}`);
  assert.equal(gone.status, 502); assert.match(gone.data.error, /Stand-in server.*cannot be reached/);
  const b = await con('GET', `/api/bootstrap?siteId=${db.sites.find(s => !s.serverId).id}`);
  assert.equal(b.status, 200); assert.equal(b.data.sites.find(s => s.id === siteId).server.reachable, false); assert.deepEqual(b.data.cameras, []);
  const del = await con('DELETE', `/api/sites/${siteId}?everything=1`);
  assert.equal(del.status, 502); assert.ok(db.sites.some(s => s.id === siteId), 'its data is there: the site is not deleted without it');
  await startFar();
  const done = await con('DELETE', `/api/sites/${siteId}?everything=1`);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(db.sites.some(s => s.id === siteId), false); assert.equal(db.servers[0].siteId, undefined);
  const info = (await asked(SYSTEM, 'GET', '/api/hub/info')).data;
  assert.notEqual(info.site.id, siteId, 'the server starts over with an empty site'); assert.deepEqual(info.cameras, []);
  // Forgotten: only the console's record goes.
  assert.equal((await con('DELETE', `/api/admin/servers/${SERVER.id}?forget=1`)).status, 200);
  assert.equal(db.servers.length, 0);
});
