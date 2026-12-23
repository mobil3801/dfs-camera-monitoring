// Site servers (README "Site servers"), without SSH: the console's signed word (hub.js), the compatibility check's
// reading and verdict (servers.js), and a site on its own server end to end: the real app twice on spare ports with
// empty data folders, one as the console (in this process) and one as a site server (a second process started with
// HUB_KEY), driven over HTTP the way the pages drive the console; a new site made like the console's main site; and
// a site that runs on the console handed over to a server added for it (site-move.js), with its records and files.
// Run with: node --test test/servers.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sign, verify, firstUse, whoOf, SYSTEM, HUB_HEADER } from '../server/hub.js';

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
const word = (who, method, url, key = KEY, now = Date.now()) => sign(key, who, method, url, now);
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

test("the console's word: its key holder's, for one method, path and query, for a few minutes, one time", () => {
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
  // The query is part of the address: a word for one site's records opens no other's.
  const wq = sign(KEY, who, 'GET', '/api/rules?siteId=s1', now);
  assert.ok(verify(KEY, wq, 'GET', '/api/rules?siteId=s1', now));
  for (const url of ['/api/rules?siteId=s2', '/api/rules', '/api/rules?siteId=s1&limit=1']) assert.equal(verify(KEY, wq, 'GET', url, now), null, url);
  assert.equal(verify(KEY, w, 'GET', '/api/cameras?siteId=s1', now), null, 'a query the word does not name');
  // One time: a word's number is taken once (the site server asks this of every word it verified).
  assert.equal(firstUse(p, now), true); assert.equal(firstUse(p, now), false, 'the same word again');
  assert.equal(firstUse(verify(KEY, sign(KEY, who, 'GET', '/api/cameras', now), 'GET', '/api/cameras', now), now), true, 'every word has its own number');
  assert.equal(firstUse({ ...p, n: undefined }, now), false, 'a word without a number');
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
  assert.equal(judge({ ...good, cores: 8, memMb: 3600 }, now).cameras, 3, 'memory is the limit: one detector thread (1.9 GB) and the app leave 0.7 GB');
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
  const once = word(SYSTEM, 'GET', '/api/hub/info');
  assert.equal((await site('GET', '/api/hub/info', once)).status, 200); assert.equal((await site('GET', '/api/hub/info', once)).status, 401, 'the same word a second time');
  assert.equal((await site('GET', '/api/bootstrap?siteId=other', word(SYSTEM, 'GET', '/api/bootstrap?siteId=one'))).status, 401, 'a word for another query');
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

// Waits until the console has handed the site over to its server (site-move.js: its turn comes every few seconds).
const moved = async id => { for (let i = 0; i < 120 && !db.sites.find(s => s.id === id)?.serverId; i++) await new Promise(r => setTimeout(r, 500)); return db.sites.find(s => s.id === id); };
let siteId = '';
test('a new site is made like the main site, without its AI keys; picked for a server, it is handed over at once and used through the console', async () => {
  db.servers.push(structuredClone(SERVER));
  const local = db.sites[0].id, mine = db.rules.filter(r => r.siteId === local);
  // The main site as its owner set it up: a rule's text of his own, a rule off, a model, a key, a camera list.
  Object.assign(mine[0], { prompt: 'Someone takes a lottery ticket without paying.', enabled: false, severity: 'critical', cameraIds: ['c_gone'], zones: { c_gone: [[0, 0, 1, 1]] } });
  const set = db.siteSettings[local];
  Object.assign(set.openrouter, { apiKey: 'sk-or-main-site', model: 'google/gemma-3-27b-it' }); set.providers.google.apiKey = 'AIza-main-site';
  Object.assign(set.analysis, { defaultIntervalSec: 5, plateCameras: ['c_gone'] }); set.agents.models[mine[0].id] = 'google/gemma-3-12b-it'; set.pos.token = 'pos-main-site';
  assert.equal((await con('POST', '/api/sites', { name: 'Rosedale', serverId: 'sv_none' })).status, 400, 'no such server');
  const added = await con('POST', '/api/sites', { name: 'Rosedale', address: '1 Main St', serverId: SERVER.id });
  assert.equal(added.status, 200);
  siteId = added.data.id;
  const copies = db.rules.filter(r => r.siteId === siteId), got = db.siteSettings[siteId];
  if (copies.length) { // not handed over yet: the copy is still here to read
    assert.deepEqual(copies.map(r => [r.key, r.name, r.prompt, r.enabled, r.severity]), mine.map(r => [r.key, r.name, r.prompt, r.enabled, r.severity]), 'the same rules, texts and switches');
    assert.ok(copies.every(r => !r.cameraIds.length && !mine.some(m => m.id === r.id)), 'its own records, no camera of the main site');
    assert.deepEqual(copies[0].zones, {});
    assert.deepEqual([got.openrouter.apiKey, got.providers.google.apiKey, got.pos.token, got.analysis.plateCameras], ['', '', '', []], 'no key and no camera of the main site');
    assert.deepEqual([got.openrouter.model, got.analysis.defaultIntervalSec, got.agents.models[copies[0].id]], ['google/gemma-3-27b-it', 5, 'google/gemma-3-12b-it'], 'the same models and monitoring');
  }
  assert.equal(set.openrouter.apiKey, 'sk-or-main-site', "the main site keeps its key");
  assert.equal((await con('POST', '/api/sites', { name: 'Second', serverId: SERVER.id })).status, 409, 'a site server holds one site');
  assert.deepEqual(await moved(siteId), { id: siteId, name: 'Rosedale', address: '1 Main St', serverId: SERVER.id }, 'the site keeps its id and names its server');
  assert.equal(db.servers[0].siteId, siteId); assert.equal(db.servers[0].forSiteId, undefined);
  const there = (await asked(SYSTEM, 'GET', '/api/hub/info')).data.site;
  assert.deepEqual([there.id, there.name], [siteId, 'Rosedale'], 'the same site there, under the same id');
  // Nothing of the site is kept on the console: its rules, settings and cameras are the server's.
  assert.equal(db.rules.filter(r => r.siteId === siteId).length, 0); assert.equal(db.siteSettings[siteId], undefined);
  const rules = await con('GET', `/api/rules?siteId=${siteId}`);
  assert.equal(rules.status, 200); assert.equal(rules.data.length, mine.length); assert.ok(rules.data.every(r => r.siteId === siteId));
  assert.equal(rules.data[0].prompt, mine[0].prompt, "the main site's rules went with it");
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
  const home = (await con('GET', `/api/bootstrap?siteId=${local}`)).data;
  assert.ok(home.rules.every(r => r.siteId === local)); assert.deepEqual(home.cameras.map(c => c.name), ['Front door']);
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

test('a site that runs on the console goes to a server added for it: its records and files go, nothing stays, and it waits while its camera does not answer from there', async () => {
  const { siteDir } = await import('../server/config.js');
  db.servers.push({ ...structuredClone(SERVER), id: 'sv_two' });
  const id = (await con('POST', '/api/sites', { name: 'Parkside' })).data.id, FRAMES_DIR = siteDir(id, 'images');
  // Its camera answers from the new server (the address is that server's own port); a second one does not.
  const cam = (await con('POST', `/api/cameras?siteId=${id}`, { name: 'Counter', sourceType: 'rtsp', url: `rtsp://127.0.0.1:${FAR_PORT}/s` })).data;
  const deaf = (await con('POST', `/api/cameras?siteId=${id}`, { name: 'Back door', sourceType: 'rtsp', url: 'rtsp://127.0.0.1:1/s' })).data;
  const frame = `${cam.id}/1700000000000.jpg`, bytes = crypto.randomBytes(5000);
  fs.mkdirSync(path.join(FRAMES_DIR, cam.id), { recursive: true }); fs.writeFileSync(path.join(FRAMES_DIR, frame), bytes);
  db.alerts.unshift({ id: 'a_move', siteId: id, camId: cam.id, time: Date.now(), status: 'open', severity: 'warning', title: 'Moved with its site', summary: '', frame, kind: 'rule', log: [] });
  db.siteSettings[id].openrouter.apiKey = 'sk-or-parkside';
  assert.equal((await con('POST', '/api/admin/servers/sv_two/site', { siteId: 'nope' })).status, 400);
  assert.equal((await con('POST', '/api/admin/servers/sv_two/site', { siteId: id })).status, 200);
  const srv = db.servers.find(s => s.id === 'sv_two');
  for (let i = 0; i < 60 && !srv.move.msg; i++) await new Promise(r => setTimeout(r, 500));
  assert.equal(srv.move.phase, 'waiting'); assert.match(srv.move.msg, /Back door \(127\.0\.0\.1:1\) does not answer from Stand-in server/);
  assert.equal(db.sites.find(s => s.id === id).serverId, undefined); assert.equal(db.cameras.filter(c => c.siteId === id).length, 2, 'nothing changed: the site runs here');
  // The camera is taken away and the hand-over asked for again: now it goes through.
  assert.equal((await con('DELETE', `/api/cameras/${deaf.id}?siteId=${id}`)).status, 200);
  assert.equal((await con('POST', '/api/admin/servers/sv_two/site', { siteId: id })).status, 200);
  assert.deepEqual(await moved(id), { id, name: 'Parkside', serverId: 'sv_two' });
  assert.equal(srv.move.phase, 'done');
  for (const list of [db.cameras, db.rules, db.alerts]) assert.equal(list.filter(x => x.siteId === id).length, 0);
  assert.equal(db.siteSettings[id], undefined); assert.equal(fs.existsSync(siteDir(id)), false, "the console's copy of its picture is gone, with the site's whole folder");
  assert.deepEqual(fs.readFileSync(path.join(FAR_DATA, 'sites', id, 'images', frame)), bytes, "the picture is on its server, whole, in the site's own folder there");
  const info = (await asked(SYSTEM, 'GET', '/api/hub/info')).data;
  assert.equal(info.site.id, id); assert.deepEqual(info.cameras, [{ id: cam.id, name: 'Counter' }]);
  // Used through the console as before: the same camera id, the same alert, the same picture, the site's own key.
  const b = (await con('GET', `/api/bootstrap?siteId=${id}`)).data;
  assert.deepEqual(b.cameras.filter(c => c.siteId === id).map(c => c.id), [cam.id]); assert.equal(b.settings.openrouter.apiKey, '********side');
  const pic = await fetch(`${BASE}/frames/${frame}?siteId=${id}`, { headers: { Cookie: cookie } });
  assert.equal(pic.status, 200); assert.deepEqual(Buffer.from(await pic.arrayBuffer()), bytes);
  assert.ok(db.audit.some(x => /^Site Parkside moved to its own server Stand-in server/.test(x.msg)));
});

test("the other sites' rules follow the main site's: its words and settings, never their own cameras, zones or switch", async () => {
  const { syncRules, followsMain } = await import('../server/db.js');
  const main = db.sites.find(s => s.id === db.mainSiteId);
  assert.ok(main && !main.serverId, 'a main site, on this server');
  const added = await con('POST', '/api/sites', { name: 'Follower' });
  assert.equal(added.status, 200);
  const id = added.data.id, m = db.rules.find(r => r.siteId === main.id && r.key === 'intrusion'), x = db.rules.find(r => r.siteId === id && r.from === m.id);
  assert.ok(x && followsMain(x) === m && !followsMain(m), 'the copy follows the main rule');
  // The site's own: a camera ticked, a zone, the switch. The main site changes the rule's words and settings.
  Object.assign(x, { enabled: !m.enabled, cameraIds: ['c_own'], zones: { c_own: [[[0, 0], [1, 0], [1, 1]]] } });
  Object.assign(m, { prompt: 'A person is inside the marked yard.', severity: 'critical', minConfidence: 0.8, actions: { v: 99, text: 'A person is inside the marked yard.', detect: 'a person inside the marked yard', zones: 'only' } });
  assert.ok(syncRules() > 0);
  assert.deepEqual([x.prompt, x.severity, x.minConfidence, x.actions.detect, x.enabled, x.cameraIds, Object.keys(x.zones)], ['A person is inside the marked yard.', 'critical', 0.8, 'a person inside the marked yard', !m.enabled, ['c_own'], ['c_own']]);
  assert.equal(syncRules(), 0, 'in step: nothing more to do');
  // Saved in the following site: only its own part is taken.
  const put = await con('PUT', '/api/rules/' + x.id, { prompt: 'Something else.', severity: 'info', enabled: m.enabled });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.deepEqual([put.data.prompt, put.data.severity, put.data.enabled, put.data.follows], ['A person is inside the marked yard.', 'critical', m.enabled, main.name]);
  // A rule new on the main site reaches the site once; deleted there, it is not brought back. A rule of the site's own stays.
  const fresh = { ...structuredClone(m), id: 'r_fresh', key: undefined, name: 'Yard at night', cameraIds: ['c_main'], zones: { c_main: [[[0, 0], [1, 0], [1, 1]]] } };
  db.rules.push(fresh, { ...structuredClone(m), id: 'r_mine', siteId: id, from: undefined, key: undefined, name: 'Only here', prompt: 'A dog is in the yard.' });
  syncRules();
  const copy = db.rules.find(r => r.siteId === id && r.from === 'r_fresh');
  assert.deepEqual([copy?.name, copy?.cameraIds, copy?.zones], ['Yard at night', [], {}]);
  db.rules.splice(db.rules.indexOf(copy), 1);
  assert.equal(syncRules(), 0);
  assert.equal(db.rules.some(r => r.siteId === id && r.from === 'r_fresh'), false, 'not brought back');
  assert.equal(db.rules.find(r => r.id === 'r_mine').prompt, 'A dog is in the yard.');
});

test("Move to…: the sites go on following the main site's rules, whichever site is moved into which", async () => {
  const { syncRules, followsMain } = await import('../server/db.js');
  const rulesOf = id => db.rules.filter(r => r.siteId === id), add = async name => (await con('POST', '/api/sites', { name })).data.id;
  const move = async (from, to) => { const r = await con('POST', `/api/sites/${from}/move`, { to }); assert.equal(r.status, 200, JSON.stringify(r.data)); };
  const main = db.mainSiteId, m = db.rules.find(r => r.siteId === main && r.key === 'intrusion');
  const a = await add('Branch A'), b = await add('Branch B'), c = await add('Branch C'), d = await add('Branch D');
  assert.equal((await con('POST', `/api/cameras?siteId=${a}`, { name: 'A door', sourceType: 'rtsp', url: 'rtsp://127.0.0.1:9/a' })).status, 200);
  const had = rulesOf(d).length;
  // One following site into another: each main rule is there twice, once for each site's cameras, and both follow it.
  await move(a, b);
  const twice = rulesOf(b).filter(r => r.from === m.id);
  assert.equal(twice.length, 2); assert.equal(rulesOf(a).length, 0);
  m.prompt = 'A person climbs the fence.'; syncRules();
  assert.deepEqual(twice.map(r => r.prompt), [m.prompt, m.prompt], "both take the main rule's words");
  // Into the main site: the copies that come in are that site's own, for the moved cameras, and go to no other site.
  await move(b, main);
  assert.equal(rulesOf(main).filter(r => r.from === m.id).length, 2);
  assert.deepEqual([rulesOf(a).length, rulesOf(c).length, rulesOf(d).length], [0, had, had], 'no site got a rule a second time');
  // The main site into another: that one is the main site now, and the others follow the same rules as before.
  await move(main, c);
  assert.equal(db.mainSiteId, c); assert.equal(m.siteId, c);
  const mine = rulesOf(d);
  assert.equal(mine.length, had); assert.ok(mine.every(r => followsMain(r)), 'each still follows its rule');
  assert.equal(followsMain(mine.find(r => r.from === m.id)), m);
  assert.equal(syncRules(), 0, 'in step: the move itself put the rules right');
  assert.equal(rulesOf(await add('Branch E')).length, had, 'a new site gets each followed rule once');
});

test("a recorder and its cameras are at one site: they move with it, never one alone; an imported channel's name is text", async () => {
  const one = (await con('POST', '/api/sites', { name: 'Rec one' })).data.id, two = (await con('POST', '/api/sites', { name: 'Rec two' })).data.id;
  const rec = (await con('POST', `/api/recorders?siteId=${one}`, { name: 'Store NVR', brand: 'hikvision', host: '127.0.0.1', channels: 2 })).data;
  assert.equal(rec.siteId, one);
  // Channels as a page never sends them: a name that is no text, a channel that is no channel or is there already.
  const made = await con('POST', `/api/recorders/${rec.id}/import?siteId=${one}`, { channels: [{ channel: 1, name: 'Till' }, { channel: 2, name: { a: 1 }, area: 7 }, { channel: 2.4 }, { channel: 'x' }, { channel: 5000 }] });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.deepEqual(made.data.map(x => [x.channel, x.name, x.area, x.siteId]), [[1, 'Till', 'Inside', one], [2, '[object Object]', '7', one]]);
  const cam = made.data[0], rule = db.rules.find(r => r.siteId === one);
  Object.assign(rule, { enabled: false, cameraIds: [cam.id] });
  const alone = await con('PUT', `/api/cameras/${cam.id}?siteId=${one}`, { siteId: two });
  assert.equal(alone.status, 400); assert.match(alone.data.error, /Store NVR is at Rec one.*change the recorder's site/);
  assert.equal((await con('POST', `/api/cameras?siteId=${two}`, { name: 'CH3', siteId: two, sourceType: 'recorder', recorderId: rec.id, channel: 3 })).status, 400, 'no camera of it at another site');
  assert.equal((await con('PUT', `/api/cameras/${cam.id}?siteId=${one}`, { name: 'Till 1' })).status, 200, 'any other change is saved');
  const put = await con('PUT', `/api/recorders/${rec.id}?siteId=${one}`, { siteId: two });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.deepEqual(db.cameras.filter(x => x.recorderId === rec.id).map(x => x.siteId), [two, two], 'its cameras went with it');
  assert.deepEqual(rule.cameraIds, [], "the old site's rule forgets the camera");
});
