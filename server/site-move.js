// A site of this console goes to a server of its own (README "Site servers"). A new site runs on the console's
// server, with everything that server has, until a server is added for it (Admin Panel → Site servers); then the
// console hands it over by itself:
//   1. it asks the new server whether the site's recorders and cameras answer from there (reach). While they do
//      not, nothing changes: the site keeps running here, and the console asks again every minute;
//   2. it copies the site's stored pictures and clips there while the site keeps running here (sendFiles: only what
//      the server does not have yet, so a copy that was cut off goes on where it stopped);
//   3. the switch: the site's cameras stop being read here (db.js heldSites), what was stored meanwhile is copied,
//      the site's records and settings go over in one piece (bundleOf) and the new server starts reading the
//      cameras (importSite). Then the site names its server (site.serverId), this console's copy is deleted
//      (purge.js) and every request about the site is sent on (forward.js). Detection pauses for the seconds of
//      this step; the pages answer throughout, first from here and then from there.
// A switch that fails puts the site back to work here. One whose outcome is not known (the server stopped answering
// in the middle) keeps the cameras held until the server says which of the two has the site (settle), so a site is
// never watched twice. site.moving (the server's id, stored) says a switch is under way, also after a restart.
//
// The site keeps its id, its cameras' ids and everything else as it was, so users' access, alert links and stored
// pictures stay valid. Nothing of another site goes with it, and nothing of it stays here.
//
// This module is both ends: the console's (startMoves) and the new server's (missingFiles, takeFile, importSite and
// reach, behind api.js's /hub routes, which answer the console alone).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, observations, faceDb, saveDb, flushAll, audit, heldSites, SITE_LISTS as LISTS, SITE_BOXES as BOXES } from './db.js';
import { DB_DIR, BUILD, SITE_SERVER, siteDir, storedPath } from './config.js';
import { recordFiles, purgeGoneSites } from './purge.js';
import { reconcile } from './analyzer.js';
import { reconcile as reconcileFaces } from './faces.js';
import { tempPath, commitTempAsync, removeStored } from './storage.js';
import { tcpCheck } from './find-recorder.js';
import { mapLimit } from './shared.js';
import { broadcast } from './events.js';
import { SYSTEM } from './hub.js';
import { ask, request, tell, noteInfo, linked, lockServer, unlockServer } from './servers.js';

// ---------- what a site owns in the stores ----------
// LISTS: every list whose records carry their site (siteId), by the name it has in a bundle; BOXES: the per-site
// boxes of db.json. They are db.js's own (SITE_LISTS, SITE_BOXES): what a site's files hold on disk is what goes.
const CUT = 'No video clip: the site moved to its own server while the clip was recording';
// The site in one piece, as the new server takes it: its records, settings, counters and its cameras' person check
// records. A clip that is still recording here ends with this server's part in the site, so its alert says so.
export function bundleOf(site) {
  const lists = Object.fromEntries(Object.entries(LISTS).map(([name, [store, key]]) => [name, store[key].filter(x => x.siteId === site.id)]));
  lists.alerts = lists.alerts.map(a => (a.clip?.status === 'recording' ? { ...a, clip: { ...a.clip, status: 'failed', error: CUT }, log: [...(a.log || []), { t: Date.now(), msg: CUT }] } : a));
  return { v: 1, build: BUILD, site: { id: site.id, name: site.name, address: site.address || '' }, lists,
    boxes: Object.fromEntries(BOXES.filter(b => db[b]?.[site.id] !== undefined).map(b => [b, db[b][site.id]])),
    checks: Object.fromEntries(lists.cameras.filter(c => db.checks[c.id]).map(c => [c.id, db.checks[c.id]])), faceSeq: faceDb.seqs?.[site.id] || 0 };
}
// A site's records leave the stores; its files stay where they are.
function takeOut(siteId) {
  for (const c of db.cameras) if (c.siteId === siteId) delete db.checks[c.id];
  for (const [store, key] of Object.values(LISTS)) store[key] = store[key].filter(x => x.siteId !== siteId);
  for (const b of BOXES) if (db[b]) delete db[b][siteId];
}

// ---------- the new server's end (api.js /hub routes) ----------
const fail = (status, msg) => Object.assign(new Error(msg), { status });
// Where the site's bundle waits between its arrival and its import.
const staged = () => path.join(DB_DIR, 'site-move.json');
// A stored file's path as the console names it: folders and a file name, nothing that leaves the folder; and a
// site's id, which is its folder's name here as there (config.js siteDir).
const safe = rel => typeof rel === 'string' && rel.length < 400 && rel.split('/').every(p => p && p !== '.' && p !== '..' && !/[\\:\0]/.test(p));
const isSite = id => typeof id === 'string' && path.basename(siteDir(id)) === id;
const placeOf = (siteId, kind, rel) => (kind === 'bundle' ? staged() : (kind === 'images' || kind === 'videos') && safe(rel) && isSite(siteId) ? storedPath(siteId, kind, rel) : null);
// Which of the files of the console's site are not here yet, or not whole: files = [[kind, path, size], ...] -> their indexes.
export async function missingFiles(siteId, files) {
  const list = (Array.isArray(files) ? files : []).slice(0, 2000), missing = [];
  await mapLimit(list.map((f, i) => [f, i]), 16, async ([f, i]) => {
    const file = Array.isArray(f) ? placeOf(siteId, String(f[0]), f[1]) : null;
    const st = file && f[0] !== 'bundle' ? await fsp.stat(file).catch(() => null) : null;
    if (!st?.isFile() || st.size !== Number(f[2])) missing.push(i);
  });
  return missing.sort((a, b) => a - b);
}
// One file of the console's site (req: its content), written whole or not at all, into that site's folder.
export async function takeFile(req, siteId, kind, rel) {
  const file = placeOf(siteId, kind, rel);
  if (!file) throw fail(400, 'Not a stored file.');
  const tmp = tempPath(file);
  try { await pipeline(req, fs.createWriteStream(tmp, { flags: 'wx' })); } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
  await commitTempAsync(tmp, file);
}
// The site the console sent becomes this server's one site, under its own id, and its cameras are read from here on.
// This server's own site until then goes: the empty one every site server starts with, or an earlier copy of the
// same site (a hand-over run again). A server whose site has cameras of its own takes no other.
export async function importSite() {
  let b = null; try { b = JSON.parse(await fsp.readFile(staged(), 'utf8')); } catch { /* none sent, or not whole */ }
  if (b?.v !== 1 || !isSite(b.site?.id) || !b.lists) throw fail(409, 'No site was sent to this server.');
  if (b.build !== BUILD) throw fail(409, 'The console runs another build than this server.');
  const mine = db.sites[0];
  if ((db.cameras.length || db.recorders.length) && mine?.id !== b.site.id) throw fail(409, `This server holds ${mine?.name || 'a site'} with its cameras already. A site server holds one site.`);
  const before = db.sites.map(x => x.id).filter(id => id !== b.site.id);
  for (const x of db.sites) takeOut(x.id);
  db.sites = [b.site];
  for (const [name, [store, key]] of Object.entries(LISTS)) store[key] = [...(Array.isArray(b.lists[name]) ? b.lists[name] : []), ...store[key]];
  for (const box of BOXES) if (b.boxes?.[box] !== undefined) (db[box] ||= {})[b.site.id] = b.boxes[box];
  Object.assign(db.checks, b.checks || {});
  faceDb.seqs = { [b.site.id]: Math.max(faceDb.seqs?.[b.site.id] || 0, Number(b.faceSeq) || 0) }; // the site goes on counting its people where it was
  flushAll(true); // on disk before the console is told: it deletes its own copy on this answer
  // The folder of the site this server had goes with it, once no save is on its way there (the flush overtook
  // them); the new site's own folder holds the files sent ahead.
  for (const id of before) removeStored(siteDir(id), { recursive: true });
  removeStored(staged());
  reconcile(); reconcileFaces();
  const n = { cameras: db.cameras.length, recorders: db.recorders.length, rules: db.rules.length, alerts: db.alerts.length, observations: observations.items.length, people: faceDb.people.length };
  audit(`Site moved to this server: ${n.cameras} cameras, ${n.recorders} recorders, ${n.rules} alert rules, ${n.alerts} alerts, ${n.observations} AI observations, ${n.people} people`, 'system');
  return { siteId: b.site.id, ...n };
}
// Do these addresses answer from this server: [{ host, port }] -> the same, each with ok.
export const reach = targets => Promise.all((Array.isArray(targets) ? targets : []).slice(0, 64).map(async t => ({ host: String(t.host), port: Number(t.port), ok: await tcpCheck(String(t.host), Number(t.port), 4000) })));

// ---------- the console's end ----------
const RETRY_MS = 60e3, SETTLE_MS = 15e3, TICK_MS = 5000;
const note = (s, m, now = true) => { s.move = { ...s.move, ...m, at: Date.now() }; tell(s, now); };
// The addresses the site's video comes from: its recorders' and, for a camera with an address of its own, that one.
function targetsOf(site) {
  const out = new Map(), add = (host, port, name) => { if (host) out.set(`${host}:${port}`, { host, port, name }); };
  for (const r of db.recorders) if (r.siteId === site.id) add(String(r.host || '').trim(), Number(r.rtspPort) || 554, r.name);
  for (const c of db.cameras) if (c.siteId === site.id && !c.recorderId) try {
    const u = new URL(c.url);
    if (/^(rtsps?|https?):$/.test(u.protocol)) add(u.hostname.replace(/^\[|\]$/g, ''), Number(u.port) || { 'http:': 80, 'https:': 443 }[u.protocol] || 554, c.name);
  } catch { /* not an address: nothing to ask */ }
  return [...out.values()];
}
// One file of the site (or its bundle) to the server: body is a Buffer, or none for the stored file itself.
function put(s, site, kind, rel, size, body) {
  return new Promise((resolve, reject) => {
    let req; try { req = request(s, 'PUT', `/api/hub/file?site=${site.id}&kind=${kind}&path=${encodeURIComponent(rel)}`, SYSTEM, { 'content-type': 'application/octet-stream', 'content-length': size }, true); } catch (e) { return reject(e); }
    req.setTimeout(180e3, () => req.destroy(new Error('no answer in time')));
    req.on('error', reject);
    req.on('response', res => { res.resume(); res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`${s.name} answered HTTP ${res.statusCode}`)))); });
    if (body) return req.end(body);
    const src = fs.createReadStream(storedPath(site.id, kind, rel));
    src.on('error', e => req.destroy(e)); src.pipe(req);
  });
}
// The site's stored files the server does not have yet, copied there, four at a time. A file that went meanwhile
// (its record's keeping time ended) is no failure.
async function sendFiles(s, site) {
  const sized = [];
  await mapLimit(recordFiles(id => id === site.id), 16, async ([kind, rel]) => { const st = await fsp.stat(storedPath(site.id, kind, rel)).catch(() => null); if (st?.isFile()) sized.push([kind, rel, st.size]); });
  const need = [];
  for (let i = 0; i < sized.length; i += 1000) {
    const part = sized.slice(i, i + 1000), r = await ask(s, 'POST', '/api/hub/files', { site: site.id, files: part }, { timeoutMs: 60e3 });
    need.push(...r.missing.map(j => part[j]));
  }
  let done = sized.length - need.length, failed = 0, first = null;
  note(s, { done, total: sized.length }, false);
  await mapLimit(need, 4, async ([kind, rel, size]) => {
    try { await put(s, site, kind, rel, size); } catch (e) { if (e.code !== 'ENOENT') { failed++; first ||= e; } }
    done++; note(s, { done, total: sized.length }, false);
  });
  if (failed) throw new Error(`${failed} of the site's ${sized.length} stored files could not be copied to ${s.name}: ${first.message}`);
}
// The site's cameras stop being read here (the switch), or are read here again (it failed).
function hold(site, s) { heldSites.add(site.id); site.moving = s.id; saveDb(); reconcile(); reconcileFaces(); }
function release(site) { heldSites.delete(site.id); delete site.moving; saveDb(); reconcile(); reconcileFaces(); }
// Which of the two has the site after a switch that did not end: the server's own word. 'there': it took the site;
// 'here': it answers and holds another; 'unknown': it does not answer.
async function settle(s, site) {
  for (let i = 0; i < 3; i++) {
    try { const info = await ask(s, 'GET', '/api/hub/info', undefined, { timeoutMs: 8000 }); return info.site?.id === site.id ? { where: 'there', info } : { where: 'here' }; }
    catch { await new Promise(r => setTimeout(r, 2000)); }
  }
  return { where: 'unknown' };
}
// The server has the site: it runs there from now on, and this console keeps only its name, address and server.
function finish(s, site, info) {
  delete site.moving; site.serverId = s.id;
  Object.assign(s, { siteId: site.id, move: { phase: 'done', msg: '', at: Date.now(), done: s.move?.done || 0, total: s.move?.total || 0 } });
  delete s.forSiteId;
  noteInfo(s, info);
  const n = purgeGoneSites([site.id]); // this console's copy of the site, with its files and its folder
  heldSites.delete(site.id);
  reconcile(); reconcileFaces();
  audit(`Site ${site.name} moved to its own server ${s.name} (${s.host}): ${info.cameras.length} cameras, ${n.alerts} alerts, ${n.observations} AI observations and ${n.faces} face sightings now on it`, 'system');
  saveDb(); tell(s);
  broadcast('config', { siteId: '', what: 'sites', by: '' }); // every open page reads the sites again
}
const UNKNOWN = name => `${name} stopped answering in the middle of the switch, so it is not known yet whether it has the site. The site's cameras are read by neither server until it answers; the console asks every few seconds.`;
async function move(s, site) {
  const info = await ask(s, 'GET', '/api/hub/info');
  if (info.build !== BUILD) return note(s, { phase: 'waiting', msg: `${s.name} runs another build than this console. The console sends it its own build first, then moves the site.` });
  if (info.site?.id !== site.id && info.cameras?.length) return note(s, { phase: 'failed', msg: `${s.name} holds a site with cameras of its own already. A site server holds one site.` });
  const local = db.cameras.filter(c => c.siteId === site.id && c.sourceType === 'file');
  if (local.length) return note(s, { phase: 'failed', msg: `${local.map(c => c.name).join(', ')}: a camera that plays a file on this console's server cannot move to another server. Delete it or give it an address, then try again.` });
  const targets = targetsOf(site);
  if (targets.length) {
    const deaf = (await ask(s, 'POST', '/api/hub/reach', { targets: targets.map(({ host, port }) => ({ host, port })) }, { timeoutMs: 30e3 })).filter(x => !x.ok).map(x => targets.find(t => t.host === x.host && t.port === x.port));
    if (deaf.length) return note(s, { phase: 'waiting', msg: `${deaf.map(t => `${t.name} (${t.host}:${t.port})`).join(', ')} ${deaf.length === 1 ? 'does' : 'do'} not answer from ${s.name}. Allow the server's address ${s.address || s.host} on the store's router, where this console's address is allowed now. ${site.name} keeps running on this console's server meanwhile; the console asks again every minute and moves the site by itself.` });
  }
  note(s, { phase: 'files', msg: '', done: 0, total: 0 });
  await sendFiles(s, site);
  note(s, { phase: 'switch', msg: '' });
  hold(site, s);
  try {
    await sendFiles(s, site); // what was stored since the first copy began
    const body = Buffer.from(JSON.stringify(bundleOf(site)));
    await put(s, site, 'bundle', '', body.length, body);
    await ask(s, 'POST', '/api/hub/site', {}, { timeoutMs: 5 * 60e3 });
  } catch (e) {
    const at = await settle(s, site);
    if (at.where === 'here') { release(site); throw e; }
    if (at.where === 'unknown') return note(s, { msg: UNKNOWN(s.name) });
  }
  finish(s, site, await ask(s, 'GET', '/api/hub/info'));
}
// One server's turn: the site meant for it is handed over, or an unfinished switch is settled.
async function step(s) {
  const site = db.sites.find(x => x.id === s.forSiteId);
  if (!site || site.serverId) { delete s.forSiteId; delete s.move; return tell(s); } // the site was deleted meanwhile
  if (site.moving !== s.id) return move(s, site);
  const at = await settle(s, site);
  if (at.where === 'there') return finish(s, site, at.info);
  if (at.where === 'unknown') return note(s, { phase: 'switch', msg: UNKNOWN(s.name) });
  release(site);
  note(s, { phase: 'failed', msg: `The switch did not end: ${s.name} does not have the site. ${site.name} runs on this console's server again.` });
}
function tick() {
  for (const s of db.servers) {
    const m = s.move;
    if (!s.forSiteId || !m || s.state !== 'installed' || !linked(s)) continue;
    const open = db.sites.some(x => x.moving === s.id);
    if (m.phase === 'failed' && !open) continue; // tried again from its card
    if (m.at && Date.now() - m.at < (open ? SETTLE_MS : RETRY_MS)) continue;
    if (!lockServer(s)) continue;
    step(s).catch(e => {
      // Before the switch nothing was changed: the console tries again by itself. A switch that failed put the site
      // back to work here, and is tried again when someone asks for it.
      const failed = s.move?.phase === 'switch';
      console.warn(`[servers] ${s.name}: the site's move ${failed ? 'failed' : 'waits'}: ${e.message}`);
      note(s, { phase: failed ? 'failed' : 'waiting', msg: `${e.message}${failed ? ' The site runs on this console\'s server again.' : ' The site keeps running on this console\'s server; the console tries again every minute.'}`.slice(0, 800) });
    }).finally(() => unlockServer(s));
  }
}
export function startMoves() {
  if (SITE_SERVER) return;
  // A switch that was under way when the console stopped: its cameras stay held until the server says who has the site.
  for (const site of db.sites) if (site.moving) { if (db.servers.some(s => s.id === site.moving && s.forSiteId === site.id)) heldSites.add(site.id); else delete site.moving; }
  for (const s of db.servers) if (s.move && ['files', 'switch'].includes(s.move.phase)) s.move = { ...s.move, phase: db.sites.some(x => x.moving === s.id) ? 'switch' : 'waiting', at: 0 };
  setInterval(tick, TICK_MS).unref();
}
