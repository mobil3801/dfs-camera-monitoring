// REST API. Secrets (camera/recorder passwords, API keys) never leave the server unmasked.
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { db, observations, faceDb, saveDb, commitDb, saveObs, saveFaces, uid, audit, flushAll, DEFAULTS, AGENT_SLOTS, SETTING_LIMITS, siteSettings, siteUsage, initSite, camDetect, cleanDetect, cleanHeartbeat, SENSITIVITIES } from './db.js';
import { storageStatus, browse, checkTarget, moveStorage } from './storage.js';
import { FRAMES_DIR, VIDEOS_DIR, SEVERITIES, CLIP_DAYS_LOCK, VERSION } from './config.js';
import { clipDays } from './clips.js';
import { BRANDS, AUTODETECT_ORDER, recorderUrl, maskUrl, unmaskUrl, retargetUrl, publicBrands, remoteSteps } from './brands.js';
import { grabOnce, sourceFor, snapshotUrl, latestFrame, restartCamera, restartProfile, cameraStatus, pipelineStats } from './stream.js';
import { trackStatus } from './track.js';
import { relayName, relayStatus } from './relay.js';
import { INSTANCE_ID } from './instance.js';
import * as onvif from './onvif.js';
import { listModels, resetModels, chat, parseJson, testKey, hasKey } from './openrouter.js';
import { PROVIDERS, providerModels, providerConfig, splitModel } from './providers.js';
import { analyzeNow, reconcile, replan, aiStatus, applyReport, rulesFor, readRuleText, staleReading, plateWatch, normPlate, plausiblePlate } from './analyzer.js';
import { sseHandler, broadcast } from './events.js';
import { authEnabled, isAuthed, isLocal, login, logout, requireAuth, setPassword, secretProblem } from './auth.js';
import { RULE_GROUPS } from './rules-catalog.js';
import { cleanZones } from './zones.js';
import { purgeGoneSites } from './purge.js';
import { viewerOf, viewerStatus, viewerSource, connect as connectViewer } from './viewer.js';
import { darkShare } from './motion.js';
import { facesStatus, restartFaces, personView, findPerson, displayName, updatePerson, removePerson, removeSighting, mergePeople, enroll } from './faces.js';

export const api = express.Router();
api.use(express.json({ limit: '2mb' }));

const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const find = (list, id) => list.find(x => x.id === id);
// The site a request is about: every call from the console carries the selected site as ?siteId= (public/js/core.js
// api()). Each site is independent, so settings, rules, watchlists, cases, search and AI calls act on that site only.
const siteId = req => String(req.query.siteId || '');
const needSite = (req, res) => find(db.sites, siteId(req)) || (bad(res, 'Pick a site first (the site button in the sidebar).'), null);
// A settings or camera change is confirmed only once db.json is written (db.js commitDb). When the write fails,
// undo() puts the old values back, so memory and disk still agree, and the request is answered with the error.
function commit(res, undo) {
  try { commitDb(); return true; }
  catch (e) { undo(); bad(res, `Not saved: the database file could not be written (${e.code || e.message}). Nothing was changed. Check the storage folder (Settings → Local storage) and save again.`, 500); return false; }
}
const keepSecret = (incoming, old) => (incoming === undefined || incoming === '' || incoming === '********' ? old : incoming);
// A masked URL coming back from the browser keeps the stored password.

// ---------- public views ----------
// snapshot: the recorder has an HTTP snapshot URL, so its cameras can use "Recorder snapshots" for AI.
// viewer: the state of a cloud recorder's viewer app (viewer.js).
const pubRecorder = r => ({ ...r, password: undefined, hasPassword: !!r.password, onvifChannels: undefined,
  snapshot: r.brand === 'onvif' ? !!r.onvifChannels?.some(c => c.snap) : !!recorderUrl(r, 1, 'snapshot'),
  viewer: viewerOf(r) ? viewerStatus(r.id) : undefined });
// relay: which profiles the browser can play through go2rtc (relay.js); others use JPEG frames.
const pubCamera = c => ({ ...c, url: c.url ? maskUrl(c.url) : '', subUrl: c.subUrl ? maskUrl(c.subUrl) : '', snapUrl: c.snapUrl ? maskUrl(c.snapUrl) : '', live: cameraStatus(c.id),
  relay: relayStatus().ready ? ['sub', 'main'].filter(p => relayName(c, p)) : [] });
// One site's settings as the browser gets them, plus the server's own (security, the server's locks).
function pubSettings(id) {
  const s = structuredClone(siteSettings(id));
  const k = s.openrouter.apiKey || process.env.OPENROUTER_API_KEY || '';
  s.openrouter.keyFromEnv = !s.openrouter.apiKey && !!process.env.OPENROUTER_API_KEY;
  s.openrouter.apiKey = k ? '********' + k.slice(-4) : '';
  for (const p of Object.values(s.providers)) p.apiKey = p.apiKey ? '********' + p.apiKey.slice(-4) : '';
  s.notifications.telegramToken = s.notifications.telegramToken ? '********' : '';
  s.security = { hasPassword: authEnabled(), fromEnv: !!process.env.APP_PASSWORD };
  s.clips.retentionDays = clipDays(id); s.clips.retentionLocked = !!CLIP_DAYS_LOCK;
  return s;
}

// ---------- session (no auth needed) ----------
api.get('/session', (req, res) => res.json({ authEnabled: authEnabled(), authed: isAuthed(req), remoteLocked: !authEnabled() && !isLocal(req) }));
api.post('/login', login);
api.post('/logout', logout);

// Answers with this process's random id, so the start lock (instance.js) can tell a port is served by this very app.
api.get('/setup/whoami', (req, res) => res.set('Cache-Control', 'no-store').json({ id: INSTANCE_ID }));

api.use(requireAuth);
api.get('/events', sseHandler);

// siteId: the selected site (the first one when the browser's choice no longer exists); rules, settings, AI status
// and counts are that site's.
api.get('/bootstrap', (req, res) => {
  const id = (find(db.sites, siteId(req)) || db.sites[0])?.id || '';
  res.json({
    version: VERSION, siteId: id, sites: db.sites, recorders: db.recorders.map(pubRecorder), cameras: db.cameras.map(pubCamera),
    rules: db.rules.filter(r => r.siteId === id), ruleGroups: RULE_GROUPS, brands: publicBrands(), settings: pubSettings(id), ai: aiStatus(id), aiProviders: PROVIDERS,
    counts: { openAlerts: db.alerts.filter(a => a.siteId === id && a.status === 'open').length }, relay: relayStatus()
  });
});
api.get('/status', (req, res) => res.json({ relay: relayStatus(), ai: aiStatus(siteId(req)), cameras: Object.fromEntries(db.cameras.map(c => [c.id, cameraStatus(c.id)])), pipelines: pipelineStats(), tracks: trackStatus(), usage: siteUsage(siteId(req)) }));

// ---------- sites ----------
api.post('/sites', (req, res) => {
  if (!req.body.name) return bad(res, 'Name is required');
  const s = { id: uid('s_'), ...pick(req.body, ['name', 'address']) };
  db.sites.push(s); initSite(s); audit(`Site added: ${s.name}`); res.json(s);
});
api.put('/sites/:id', (req, res) => {
  const s = find(db.sites, req.params.id); if (!s) return bad(res, 'Not found', 404);
  Object.assign(s, pick(req.body, ['name', 'address'])); saveDb(); res.json(s);
});
// Moves one site into another: its recorders, cameras, alerts, cases, AI observations, people and their face
// sightings, and its alert rules, each limited to the moved cameras (a rule for "every camera" gets the moved
// cameras ticked), so they keep watching what they watched and never the other site's cameras. The other site's own
// rules, settings and watchlist plates apply to the moved cameras too from then on. The emptied site keeps its
// settings and plates, and its rules when it had no camera to limit them to.
api.post('/sites/:id/move', (req, res) => {
  const from = find(db.sites, req.params.id), to = find(db.sites, req.body.to);
  if (!from || !to) return bad(res, 'Not found', 404);
  if (from.id === to.id) return bad(res, 'Pick a different site');
  let n = 0;
  const camIds = db.cameras.filter(c => c.siteId === from.id).map(c => c.id);
  if (camIds.length) for (const r of db.rules) if (r.siteId === from.id) { if (!r.cameraIds?.length) r.cameraIds = [...camIds]; r.siteId = to.id; n++; }
  unlinkCameras(camIds, false); // the old site's agents and face recognition forget them; the moved rules keep them
  for (const list of [db.recorders, db.cameras, db.alerts, db.cases, observations.items, faceDb.people, ...faceDb.people.map(p => p.sightings)]) for (const x of list) if (x.siteId === from.id) { x.siteId = to.id; n++; }
  reconcile();
  audit(`Site ${from.name} moved into ${to.name}`); saveDb(); saveObs(); saveFaces(); res.json({ ok: true, moved: n });
});
// Deletes the site with everything of it: its recorders and cameras, and (purge.js) its settings, rules, watchlist
// plates, alerts, cases, AI observations, people and face sightings, files included. ?everything=1 confirms it for a site that still
// has recorders or cameras.
api.delete('/sites/:id', (req, res) => {
  const s = find(db.sites, req.params.id); if (!s) return bad(res, 'Not found', 404);
  const cams = db.cameras.filter(c => c.siteId === s.id), recs = db.recorders.filter(r => r.siteId === s.id);
  if ((cams.length || recs.length) && req.query.everything !== '1') return bad(res, `${s.name} has ${cams.length} cameras and ${recs.length} recorders. Delete them and all of the site's data too?`, 409);
  dropCameras(cams); db.recorders = db.recorders.filter(r => r.siteId !== s.id);
  db.sites = db.sites.filter(x => x !== s);
  const n = purgeGoneSites();
  audit(`Site deleted: ${s.name} (${cams.length} cameras, ${recs.length} recorders, ${n.alerts} alerts, ${n.observations} AI observations, ${n.faces} face sightings, ${n.cases} cases)`);
  saveDb(); res.json({ ok: true, removed: { cameras: cams.length, recorders: recs.length, ...n } });
});

// ---------- recorders (DVR / NVR / multi-channel devices) ----------
const REC_FIELDS = ['name', 'siteId', 'kind', 'brand', 'host', 'rtspPort', 'httpPort', 'onvifPort', 'username', 'channels', 'transport', 'mainTemplate', 'subTemplate', 'snapshotTemplate', 'notes'];
function normRecorder(body, old = {}) {
  const r = { ...old, ...pick(body, REC_FIELDS) };
  r.password = keepSecret(body.password, old.password) || '';
  r.channels = Math.max(1, Math.min(128, Number(r.channels) || 1));
  r.host = String(r.host || '').trim().replace(/^\w+:\/\//, '').replace(/\/.*$/, '').replace(/^.*@/, '');
  // "host:port" or "[v6]:port" typed in the host field: the port goes to the field it belongs to.
  const hp = /^\[([^\]]+)\](?::(\d+))?$/.exec(r.host) || /^([^:]+):(\d+)$/.exec(r.host);
  if (hp) { r.host = hp[1]; if (hp[2]) r[r.brand === 'onvif' ? 'onvifPort' : 'rtspPort'] = hp[2]; }
  for (const k of ['rtspPort', 'httpPort', 'onvifPort']) r[k] = Number(r[k]) || BRANDS[r.brand]?.[k] || undefined;
  return r;
}
// Phone apps (Tigersecu, XMeye, TUTK/Kalay, Danale…) connect through the maker's cloud with a device ID such as
// 5XA75FDJ1TXB63P6111A. That closed P2P protocol is not usable here: the server needs an address it can reach,
// so the error gives the brand's remote-access steps (brands.js remoteSteps). A viewer brand logs in by that ID.
function cloudIdProblem(host, brand) {
  const h = String(host || '');
  if (BRANDS[brand]?.viewer) return '';
  if (!/^[A-Za-z0-9]{15,32}$/.test(h) || !/\d/.test(h) || !/[A-Za-z]/.test(h)) return '';
  return `"${h}" is the recorder's cloud (P2P) ID from its phone app. That cloud is closed to other software, so this server connects to the recorder directly. `
    + 'From outside the store: ' + remoteSteps(brand).map((s, i) => `${i + 1}) ${s}`).join(' ')
    + ' Or run this app on a PC at the store and enter the recorder\'s local IP (no port forwarding needed).';
}
api.get('/recorders', (req, res) => res.json(db.recorders.map(pubRecorder)));
api.post('/recorders', (req, res) => {
  const r = normRecorder(req.body);
  if (!r.name || !r.host || !BRANDS[r.brand]) return bad(res, 'Name, brand and host are required');
  if (cloudIdProblem(r.host, r.brand)) return bad(res, cloudIdProblem(r.host, r.brand));
  r.siteId = r.siteId || siteId(req) || db.sites[0]?.id; if (!find(db.sites, r.siteId)) return bad(res, 'Add a site first (Settings > Sites)');
  r.id = uid('d_'); r.createdAt = Date.now();
  db.recorders.push(r); audit(`Recorder added: ${r.name} (${BRANDS[r.brand].label}, ${r.host})`); res.json(pubRecorder(r));
});
api.put('/recorders/:id', (req, res) => {
  const i = db.recorders.findIndex(r => r.id === req.params.id); if (i < 0) return bad(res, 'Not found', 404);
  const next = normRecorder(req.body, db.recorders[i]);
  if (cloudIdProblem(next.host, next.brand)) return bad(res, cloudIdProblem(next.host, next.brand));
  const rec = db.recorders[i] = next;
  // ONVIF-imported cameras hold full stream and snapshot URIs: point them at the new host, ports and login
  // (snapshots go to the ONVIF/HTTP port).
  if (rec.brand === 'onvif') {
    const web = { ...rec, rtspPort: rec.onvifPort };
    rec.onvifChannels?.forEach(c => { c.main = retargetUrl(c.main, rec); c.sub = retargetUrl(c.sub, rec); if (c.snap) c.snap = retargetUrl(c.snap, web); });
    db.cameras.filter(c => c.recorderId === rec.id && c.sourceType === 'rtsp').forEach(c => { c.url = retargetUrl(c.url, rec); if (c.subUrl) c.subUrl = retargetUrl(c.subUrl, rec); if (c.snapUrl) c.snapUrl = retargetUrl(c.snapUrl, web); });
  }
  saveDb();
  db.cameras.filter(c => c.recorderId === req.params.id).forEach(c => restartCamera(c.id));
  audit(`Recorder updated: ${db.recorders[i].name}`); res.json(pubRecorder(db.recorders[i]));
});
api.delete('/recorders/:id', (req, res) => {
  const r = find(db.recorders, req.params.id); if (!r) return bad(res, 'Not found', 404);
  const cams = db.cameras.filter(c => c.recorderId === r.id);
  if (req.query.cameras === 'delete') dropCameras(cams);
  else if (cams.length) return bad(res, `${cams.length} cameras use this recorder. Delete them too?`, 409);
  db.recorders = db.recorders.filter(x => x.id !== r.id); audit(`Recorder deleted: ${r.name}`); saveDb(); res.json({ ok: true });
});

function tcpCheck(host, port, timeout = 3000) {
  return new Promise(resolve => {
    const s = net.connect({ host, port, timeout });
    const done = ok => { s.destroy(); resolve(ok); };
    s.on('connect', () => done(true)); s.on('timeout', () => done(false)); s.on('error', () => done(false));
  });
}
const thumb = jpeg => 'data:image/jpeg;base64,' + jpeg.toString('base64');

// Check a recorder channel's HTTP snapshot (used by the AI over remote or slow links). Adds a step to `out`;
// returns the JPEG, or null when it failed or the recorder has no snapshot URL.
async function snapshotStep(rec, ch, out, width = 640) {
  const url = recorderUrl(rec, ch, 'snapshot');
  if (!url) return null;
  const where = `HTTP snapshot (port ${rec.httpPort || 80})`;
  try {
    const { jpeg } = await grabOnce({ type: 'snapshot', url }, { width, timeoutMs: 10000 });
    out.steps.push({ ok: true, msg: `${where}: works, so AI can use "Recorder snapshots" (low bandwidth, for remote links)` });
    out.snapshot = true;
    return jpeg;
  } catch (e) { out.steps.push({ ok: false, msg: `${where}: ${e.message} (needed only for AI "Recorder snapshots")` }); return null; }
}

// Test a recorder config (saved or unsaved). Optional auto-detect of the brand's URL format.
api.post('/recorders/test', async (req, res) => {
  const old = req.body.id ? find(db.recorders, req.body.id) : {};
  const rec = normRecorder(req.body, old || {});
  if (!rec.host) return bad(res, 'Host is required');
  const ch = Number(req.body.channel) || 1;
  const out = { host: rec.host, steps: [] };
  if (cloudIdProblem(rec.host, rec.brand)) { out.error = cloudIdProblem(rec.host, rec.brand); out.steps.push({ ok: false, msg: 'Host is a cloud ID, not an address' }); return res.json(out); }
  // Cloud recorder: start and log in the maker's viewer on this PC, then capture its window.
  if (viewerOf(rec)) {
    const st = await connectViewer({ ...rec, id: rec.id || 'test' }, { force: true });
    out.steps.push({ ok: st.state === 'connected', msg: st.msg });
    if (st.state !== 'connected') { out.error = st.msg; return res.json(out); }
    try {
      const { jpeg, info } = await grabOnce({ type: 'window', url: st.title }, { width: 640, timeoutMs: 15000 });
      out.ok = true; out.thumb = thumb(jpeg); out.stream = info;
      out.steps.push({ ok: true, msg: `Captured the window "${st.title}"` });
    } catch (e) { out.error = e.message; out.steps.push({ ok: false, msg: e.message }); }
    return res.json(out);
  }
  if (rec.brand === 'onvif') {
    try {
      const info = await onvif.probe({ host: rec.host, port: rec.onvifPort || 80, rtspPort: rec.rtspPort, username: rec.username, password: rec.password });
      out.steps.push({ ok: true, msg: `ONVIF: ${info.manufacturer} ${info.model}, ${info.channels.length} channels` });
      out.onvif = { ...info, channels: info.channels.map(c => ({ channel: c.channel, name: c.name, main: { width: c.main.width, height: c.main.height, codec: c.main.codec }, sub: { width: c.sub.width, height: c.sub.height }, snapshot: !!c.snap })) };
      if (info.channels.some(c => c.snap)) out.steps.push({ ok: true, msg: 'ONVIF snapshots available: AI can use "Recorder snapshots" (low bandwidth, for remote links)' });
      if (info.channels[0]) {
        const { jpeg, info: si } = await grabOnce({ type: 'rtsp', url: info.channels[0].sub.uri, transport: rec.transport }, { width: 640, timeoutMs: 12000 });
        out.thumb = thumb(jpeg); out.stream = si; out.ok = true;
      }
    } catch (e) { out.steps.push({ ok: false, msg: e.message }); out.error = e.message; }
    return res.json(out);
  }
  const port = rec.rtspPort || 554;
  const reach = await tcpCheck(rec.host, port);
  out.steps.push({ ok: reach, msg: reach ? `Port ${port} on ${rec.host} is reachable` : `Cannot reach ${rec.host}:${port} from this server` });
  if (!reach) {
    // A remote recorder may forward only its web port: its snapshots still give the AI something to analyze.
    const snap = await snapshotStep(rec, ch, out);
    if (snap) out.thumb = thumb(snap);
    out.error = `Cannot reach ${rec.host}:${port}. Check the IP, the RTSP port and that this server is on the same network (or VPN / port forward). For a recorder at another site, follow "Connecting from outside the store" on this form.`
      + (snap ? ' Live video needs RTSP, but the AI can already analyze this recorder: import its channels with AI on "Recorder snapshots".' : '');
    return res.json(out);
  }
  const order = req.body.autodetect ? AUTODETECT_ORDER : [rec.brand];
  for (const brand of order) {
    const url = recorderUrl({ ...rec, brand }, ch, req.body.autodetect ? 'sub' : 'main');
    if (!url) continue;
    try {
      const { jpeg, info } = await grabOnce({ type: 'rtsp', url, transport: rec.transport }, { width: 640, timeoutMs: req.body.autodetect ? 8000 : 15000 });
      out.ok = true; out.brand = brand; out.thumb = thumb(jpeg); out.stream = info; out.url = maskUrl(url);
      out.steps.push({ ok: true, msg: `${BRANDS[brand].label}: video received${info ? ` (${info.codec} ${info.width}x${info.height})` : ''}` });
      break;
    } catch (e) {
      out.steps.push({ ok: false, msg: `${BRANDS[brand].label}: ${e.message}` }); out.error = e.message;
      if (/Login failed/.test(e.message) && !req.body.autodetect) break;
    }
  }
  if (out.ok) { delete out.error; await snapshotStep({ ...rec, brand: out.brand }, ch, out); }
  res.json(out);
});

// Probe every channel of a saved recorder.
api.post('/recorders/:id/scan', async (req, res) => {
  const rec = find(db.recorders, req.params.id); if (!rec) return bad(res, 'Not found', 404);
  const imported = new Set(db.cameras.filter(c => c.recorderId === rec.id).map(c => Number(c.channel)));
  if (rec.brand === 'onvif') {
    try {
      const info = await onvif.probe({ host: rec.host, port: rec.onvifPort || 80, rtspPort: rec.rtspPort, username: rec.username, password: rec.password });
      rec.onvifChannels = info.channels.map(c => ({ channel: c.channel, name: c.name, main: c.main.uri, sub: c.sub.uri, snap: c.snap }));
      rec.channels = info.channels.length; saveDb();
      const results = await mapLimit(info.channels, 4, async c => {
        try { const { jpeg, info: si } = await grabOnce({ type: 'rtsp', url: c.sub.uri, transport: rec.transport }, { width: 320, timeoutMs: 10000 }); return { channel: c.channel, name: c.name, ok: true, thumb: thumb(jpeg), stream: si, snapshot: !!c.snap, imported: imported.has(c.channel) }; }
        catch (e) { return { channel: c.channel, name: c.name, ok: false, error: e.message, imported: imported.has(c.channel) }; }
      });
      return res.json({ channels: results });
    } catch (e) { return bad(res, e.message); }
  }
  const list = Array.from({ length: rec.channels }, (_, i) => i + 1);
  // Cloud recorder: each channel is a tile of the viewer's grid; the viewer's "no camera" placeholder is near black.
  if (viewerOf(rec)) {
    const st = await connectViewer(rec, { force: true });
    if (st.state !== 'connected') return bad(res, st.msg);
    const results = await mapLimit(list, 4, async ch => {
      try {
        const { jpeg } = await grabOnce(viewerSource(rec, ch), { width: 320, timeoutMs: 10000 });
        const empty = darkShare(jpeg) > 60;
        return { channel: ch, ok: !empty, thumb: thumb(jpeg), error: empty ? 'No camera on this channel' : undefined, imported: imported.has(ch) };
      } catch (e) { return { channel: ch, ok: false, error: e.message, imported: imported.has(ch) }; }
    });
    return res.json({ channels: results });
  }
  // Hikvision/ANNKE hybrid DVRs and older NVRs number IP cameras after the analog inputs (D1 = N+1) or from 33.
  // Those extra channels are probed too and listed only when they have video.
  const extra = rec.brand === 'hikvision' && rec.kind === 'dvr'
    ? [...new Set([...Array.from({ length: 8 }, (_, i) => rec.channels + 1 + i), ...Array.from({ length: 8 }, (_, i) => 33 + i)])].filter(ch => ch > rec.channels)
    : [];
  // A channel whose RTSP stream fails (remote recorder with only its web port forwarded) is tried by HTTP snapshot.
  const results = await mapLimit([...list, ...extra], 4, async ch => {
    try {
      const { jpeg, info } = await grabOnce({ type: 'rtsp', url: recorderUrl(rec, ch, 'sub') || recorderUrl(rec, ch, 'main'), transport: rec.transport }, { width: 320, timeoutMs: 10000 });
      return { channel: ch, ok: true, thumb: thumb(jpeg), stream: info, imported: imported.has(ch) };
    } catch (e) {
      const url = recorderUrl(rec, ch, 'snapshot');
      if (url) try { const { jpeg } = await grabOnce({ type: 'snapshot', url }, { width: 320, timeoutMs: 10000 }); return { channel: ch, ok: true, snapshotOnly: true, thumb: thumb(jpeg), error: e.message, imported: imported.has(ch) }; } catch { /* report the RTSP error */ }
      return { channel: ch, ok: false, error: e.message, imported: imported.has(ch) };
    }
  });
  res.json({ channels: results.filter(r => r.ok || r.channel <= rec.channels) });
});

// Cloud recorder: start / log in / restore its viewer now (the Reconnect button).
api.post('/recorders/:id/connect', async (req, res) => {
  const rec = find(db.recorders, req.params.id); if (!rec) return bad(res, 'Not found', 404);
  if (!viewerOf(rec)) return bad(res, 'Only cloud (UID) recorders have a viewer to reconnect');
  res.json(await connectViewer(rec, { force: true }));
});

// Create cameras from recorder channels. body.ai ({ enabled, stream }) turns AI on for them right away;
// stream 'snapshot' falls back to the sub stream for a channel without a snapshot URL.
api.post('/recorders/:id/import', (req, res) => {
  const rec = find(db.recorders, req.params.id); if (!rec) return bad(res, 'Not found', 404);
  const ai = pick(req.body.ai || {}, ['enabled', 'stream']);
  const made = [];
  for (const c of req.body.channels || []) {
    const ch = Number(c.channel); if (!ch) continue;
    if (db.cameras.some(x => x.recorderId === rec.id && Number(x.channel) === ch)) continue;
    const cam = newCamera({ name: c.name || `${rec.name} CH${ch}`, siteId: rec.siteId, area: c.area || 'Inside', sourceType: 'recorder', recorderId: rec.id, channel: ch, ai: { ...ai, enabled: !!ai.enabled } });
    if (rec.brand === 'onvif') {
      const oc = rec.onvifChannels?.find(x => x.channel === ch);
      if (!oc) continue;
      Object.assign(cam, { sourceType: 'rtsp', url: oc.main, subUrl: oc.sub, snapUrl: oc.snap || '', transport: rec.transport || 'tcp' });
    }
    if (!['sub', 'main', 'snapshot'].includes(cam.ai.stream) || (cam.ai.stream === 'snapshot' && !snapshotUrl(cam))) cam.ai.stream = 'sub';
    db.cameras.push(cam); made.push(pubCamera(cam));
  }
  audit(`Imported ${made.length} cameras from ${rec.name}`); reconcile(); res.json(made);
});

async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// ---------- ONVIF ----------
api.post('/onvif/discover', async (req, res) => res.json(await onvif.discover(Number(req.body?.timeoutMs) || 3500)));

// ---------- cameras ----------
const CAM_FIELDS = ['name', 'siteId', 'area', 'sourceType', 'recorderId', 'channel', 'url', 'subUrl', 'snapUrl', 'crop', 'transport', 'enabled', 'notes'];
function newCamera(b) {
  return { id: uid('c_'), enabled: true, area: 'Inside', createdAt: Date.now(), ...b,
    ai: { enabled: false, intervalSec: siteSettings(b.siteId).analysis.defaultIntervalSec, stream: 'sub', context: '', ...(b.ai || {}) } };
}
function applyCamera(cam, body) {
  const old = { url: cam.url, subUrl: cam.subUrl, snapUrl: cam.snapUrl };
  Object.assign(cam, pick(body, CAM_FIELDS));
  cam.url = unmaskUrl(cam.url, old.url); cam.subUrl = unmaskUrl(cam.subUrl, old.subUrl); cam.snapUrl = unmaskUrl(cam.snapUrl, old.snapUrl);
  if (body.ai) cam.ai = { ...cam.ai, ...pick(body.ai, ['enabled', 'intervalSec', 'stream', 'context']) };
  // The camera's own detection settings (db.js camDetect): sent whole by the camera form, kept when not sent.
  if (body.ai?.detect !== undefined) cam.ai.detect = cleanDetect(body.ai.detect);
  cam.ai.intervalSec = Math.max(5, Number(cam.ai.intervalSec) || 20);
  if (!['sub', 'main', 'snapshot'].includes(cam.ai.stream)) cam.ai.stream = 'sub';
  return cam;
}
// The AI's frame source must exist: "Recorder snapshots" needs an HTTP snapshot URL (stream.js snapshotUrl).
const aiSourceProblem = cam => (cam.ai.stream === 'snapshot' && !snapshotUrl(cam)
  ? 'AI is set to "Recorder snapshots" but this camera has no snapshot URL: pick the sub or main stream, or set a snapshot URL.' : '');
// Makes a record equal to another one, keeping the object itself (other modules hold on to camera records).
const replaceWith = (obj, src) => { for (const k of Object.keys(obj)) delete obj[k]; Object.assign(obj, src); };
const CAM_SOURCE = c => JSON.stringify([c.sourceType, c.url, c.subUrl, c.snapUrl, c.crop, c.recorderId, c.channel, c.transport, c.ai?.stream, c.ai?.detect?.frameWidth, c.enabled]);
api.get('/cameras', (req, res) => res.json(db.cameras.map(pubCamera)));
api.post('/cameras', (req, res) => {
  const cam = applyCamera(newCamera({ siteId: req.body.siteId || siteId(req) || db.sites[0]?.id }), req.body);
  if (!find(db.sites, cam.siteId)) return bad(res, 'Add a site first (Settings > Sites)');
  if (!cam.name || !cam.sourceType) return bad(res, 'Name and source are required');
  try { sourceFor(cam, 'main'); } catch (e) { return bad(res, e.message); }
  if (aiSourceProblem(cam)) return bad(res, aiSourceProblem(cam));
  db.cameras.push(cam); audit(`Camera added: ${cam.name}`); reconcile(); res.json(pubCamera(cam));
});
api.put('/cameras/:id', (req, res) => {
  const cam = find(db.cameras, req.params.id); if (!cam) return bad(res, 'Not found', 404);
  const next = applyCamera(structuredClone(cam), req.body);
  if (aiSourceProblem(next)) return bad(res, aiSourceProblem(next));
  const before = CAM_SOURCE(cam);
  const moved = next.siteId !== cam.siteId, old = structuredClone(cam), links = moved && structuredClone({ rules: db.rules, siteSettings: db.siteSettings });
  if (moved) { if (!find(db.sites, next.siteId)) return bad(res, 'Not found', 404); unlinkCameras([cam.id]); } // its old site's rules, agents and faces forget it
  replaceWith(cam, next);
  if (!commit(res, () => { replaceWith(cam, old); if (links) Object.assign(db, links); })) return;
  if (before !== CAM_SOURCE(cam)) restartCamera(cam.id);
  reconcile(); res.json({ ...pubCamera(cam), applied: applyReport(cam.siteId) });
});
// Bulk change (AI on or off for all). skipped: the cameras that were left as they are, each with the reason.
api.put('/cameras', (req, res) => {
  const old = structuredClone(db.cameras), skipped = [];
  for (const u of req.body.updates || []) {
    const cam = find(db.cameras, u.id), next = cam && applyCamera(structuredClone(cam), u), problem = next ? aiSourceProblem(next) : 'Camera not found';
    if (problem) skipped.push({ id: u.id, name: cam?.name || '', error: problem }); else replaceWith(cam, next);
  }
  if (!commit(res, () => { db.cameras.forEach(c => { const o = find(old, c.id); if (o) replaceWith(c, o); }); })) return;
  reconcile(); res.json({ ok: true, skipped });
});
// Rules and their zones (unless rules is false), AI agents and face recognition (of every site) forget these
// cameras. The caller saves.
function unlinkCameras(camIds, rules = true) {
  const ids = new Set(camIds), keep = id => !ids.has(id);
  if (rules) db.rules.forEach(r => { r.cameraIds = (r.cameraIds || []).filter(keep); for (const id of ids) delete r.zones?.[id]; });
  for (const s of Object.values(db.siteSettings)) {
    s.agents.slots.forEach(a => { a.cameraIds = a.cameraIds.filter(keep); });
    s.faces.cameraIds = (s.faces.cameraIds || []).filter(keep);
  }
}
// Removes cameras: their pipelines stop, and everything that named them forgets them. The caller saves.
function dropCameras(cams) {
  const ids = new Set(cams.map(c => c.id));
  cams.forEach(c => restartCamera(c.id)); db.cameras = db.cameras.filter(c => !ids.has(c.id));
  unlinkCameras(ids);
  reconcile();
}
api.delete('/cameras/:id', (req, res) => {
  const cam = find(db.cameras, req.params.id); if (!cam) return bad(res, 'Not found', 404);
  dropCameras([cam]); audit(`Camera deleted: ${cam.name}`); saveDb(); res.json({ ok: true });
});
api.post('/cameras/test', async (req, res) => {
  const old = req.body.id ? find(db.cameras, req.body.id) : null;
  const cam = applyCamera(newCamera(old ? structuredClone(old) : {}), req.body);
  // With AI on "Recorder snapshots" the snapshot is checked too (over a remote link it may be all that works).
  let snapshot = null;
  if (cam.ai.stream === 'snapshot') {
    try { snapshot = { ok: true, thumb: thumb((await grabOnce(sourceFor(cam, 'snapshot'), { width: 640, timeoutMs: 10000 })).jpeg) }; }
    catch (e) { snapshot = { ok: false, error: e.message }; }
  }
  try {
    const { jpeg, info } = await grabOnce(sourceFor(cam, 'main'), { width: 640, timeoutMs: 15000 });
    res.json({ ok: true, thumb: thumb(jpeg), stream: info, snapshot });
  } catch (e) { res.json({ ok: false, error: e.message, snapshot }); }
});
// ?w: width; ?ai=1 (the zone editor): the picture the AI sees, where a frame up to a minute old will do (the AI's
// keyframe-only pipeline may hand one out only every few seconds), else a quick grab from the AI's stream.
api.get('/cameras/:id/snapshot', async (req, res) => {
  const cam = find(db.cameras, req.params.id); if (!cam) return bad(res, 'Not found', 404);
  const ai = req.query.ai === '1';
  try { const jpeg = await latestFrame(cam, { width: Number(req.query.w) || 1280, ...(ai && { maxAgeMs: 60000, stream: 'ai' }) }); res.type('image/jpeg').set('Cache-Control', 'no-store').send(jpeg); }
  catch (e) { bad(res, e.message, 502); }
});
api.post('/cameras/:id/analyze', async (req, res) => {
  const cam = find(db.cameras, req.params.id); if (!cam) return bad(res, 'Not found', 404);
  try { res.json(await analyzeNow(cam)); } catch (e) { bad(res, e.message, 502); }
});

// ---------- rules ----------
const RULE_FIELDS = ['name', 'group', 'description', 'prompt', 'severity', 'enabled', 'cameraIds', 'cooldownSec', 'minConfidence', 'schedule', 'zones'];
function applyRule(r, b) {
  Object.assign(r, pick(b, RULE_FIELDS));
  const own = id => find(db.cameras, id)?.siteId === r.siteId; // a rule watches cameras of its own site only
  r.zones = cleanZones(r.zones, id => own(id) && find(db.cameras, id));
  if (!SEVERITIES.includes(r.severity)) r.severity = 'warning';
  r.cooldownSec = Math.max(0, Number(r.cooldownSec) || 0); r.minConfidence = Math.min(1, Math.max(0, Number(r.minConfidence) || 0.6));
  r.cameraIds = (r.cameraIds || []).filter(own);
  return r;
}
// Read what the rule's text asks for (analyzer.js readRuleText) in the background, so saving never waits on the
// model (a slow or reasoning model can take a minute). Until it answers the rule is marked pending and the whole text
// is the condition; the result (or the failure, so the form can say why) reaches the browser as a 'rule' event.
// A reading of text that changed meanwhile, or of a deleted rule, is dropped.
function readRule(r) {
  const text = r.prompt;
  r.actions = { text, pending: true };
  readRuleText(text, r.siteId).catch(e => ({ text, error: e.message })).then(actions => {
    const cur = find(db.rules, r.id); if (!cur || cur.prompt !== text) return;
    cur.actions = actions; saveDb(); broadcast('rule', cur);
  });
}
// Shortly after the start: enabled rules whose reading an older version made are read again, once.
setTimeout(() => db.rules.filter(r => r.enabled && staleReading(r) && hasKey(r.siteId)).forEach(readRule), 8000).unref();
api.get('/rules', (req, res) => res.json(db.rules.filter(r => r.siteId === siteId(req))));
api.post('/rules', (req, res) => {
  const site = needSite(req, res); if (!site) return;
  const r = applyRule({ id: uid('r_'), siteId: site.id, group: 'Custom', severity: 'warning', enabled: true, cameraIds: [], cooldownSec: 180, minConfidence: 0.65, schedule: { mode: 'always', start: '22:00', end: '06:00' } }, req.body);
  if (!r.name || !r.prompt) return bad(res, 'Name and what to watch for are required');
  db.rules.push(r); readRule(r); audit(`Rule added: ${r.name}`); res.json(r);
});
api.put('/rules/:id', (req, res) => {
  const r = find(db.rules, req.params.id); if (!r) return bad(res, 'Not found', 404);
  applyRule(r, req.body);
  // Saved from the form: read the text again when it changed or has no good reading. A plain on/off calls the AI
  // only to replace a reading from an older version (analyzer.js staleReading).
  if (('prompt' in req.body && (r.actions?.text !== r.prompt || r.actions?.error || r.actions?.pending)) || (r.enabled && staleReading(r))) readRule(r);
  audit(`Rule ${r.enabled ? 'saved' : 'disabled'}: ${r.name}`); res.json(r);
});
api.delete('/rules/:id', (req, res) => { db.rules = db.rules.filter(r => r.id !== req.params.id); audit('Rule deleted'); res.json({ ok: true }); });

// ---------- alerts ----------
api.get('/alerts', (req, res) => {
  // marked=0: only alerts without a verdict (the Alerts page); marked=1: only marked ones (Playback). Newest first.
  const { siteId: site, status, severity, ruleId, camId, limit = 200, since, marked } = req.query;
  const list = db.alerts.filter(a => (!site || a.siteId === site) && (!status || status === 'all' || a.status === status)
    && (marked === undefined || !!a.verdict === (marked === '1'))
    && (!severity || severity === 'all' || a.severity === severity) && (!ruleId || ruleId === 'all' || a.ruleId === ruleId || (['plate', 'face'].includes(ruleId) && a.kind === ruleId))
    && (!camId || camId === 'all' || a.camId === camId) && (!since || a.time >= Number(since)));
  res.json({ total: list.length, items: list.slice(0, Number(limit)) });
});
api.put('/alerts/:id', (req, res) => {
  const a = find(db.alerts, req.params.id); if (!a) return bad(res, 'Not found', 404);
  if (req.body.verdict) {
    a.verdict = req.body.verdict; a.status = 'resolved'; // either verdict closes the alert (it moves from Alerts to Playback)
    a.log.push({ t: Date.now(), msg: `Marked ${req.body.verdict === 'safe' ? 'not suspicious' : 'suspicious'}` });
    audit(`Alert marked ${req.body.verdict}: ${a.title}`);
  }
  if (req.body.status) { a.status = req.body.status; if (a.status === 'open') a.verdict = null; /* reopened: unmarked, back in Alerts */ a.log.push({ t: Date.now(), msg: `Status set to ${a.status}` }); }
  saveDb(); broadcast('alert-update', a); res.json(a);
});
api.post('/alerts/:id/comments', (req, res) => {
  const a = find(db.alerts, req.params.id); if (!a) return bad(res, 'Not found', 404);
  const text = String(req.body.text || '').trim(); if (!text) return bad(res, 'Empty comment');
  a.comments.push({ t: Date.now(), text }); a.log.push({ t: Date.now(), msg: 'Comment added' }); saveDb(); res.json(a);
});
api.post('/alerts/resolve-all', (req, res) => {
  let n = 0; for (const a of db.alerts) if (a.status === 'open' && a.siteId === siteId(req)) { a.status = 'resolved'; a.log.push({ t: Date.now(), msg: 'Bulk resolved' }); n++; }
  audit(`Resolved ${n} alerts`); res.json({ resolved: n });
});
api.delete('/alerts/:id', (req, res) => { db.alerts = db.alerts.filter(a => a.id !== req.params.id); saveDb(); res.json({ ok: true }); });

// AI-written incident report -> case.
api.post('/alerts/:id/report', async (req, res) => {
  const a = find(db.alerts, req.params.id); if (!a) return bad(res, 'Not found', 404);
  const existing = db.cases.find(c => c.alertId === a.id); if (existing) return res.json(existing);
  const cam = find(db.cameras, a.camId), site = find(db.sites, a.siteId);
  let notes = `${a.title} at ${cam?.name || 'camera'} (${site?.name || ''}) on ${new Date(a.time).toLocaleString()}.\n${a.summary}`;
  if (hasKey(a.siteId)) {
    try {
      const img = a.frame && fs.existsSync(path.join(FRAMES_DIR, a.frame)) ? [fs.readFileSync(path.join(FRAMES_DIR, a.frame))] : [];
      const r = await chat({ siteId: a.siteId, messages: [{ role: 'user', content: `Write a short, factual security incident report (plain text, sections: Summary, Timeline, Description of persons/vehicles, Recommended actions) for this alert. Only describe what is visible.\nAlert: ${a.title}\nCamera: ${cam?.name}\nSite: ${site?.name}\nTime: ${new Date(a.time).toLocaleString()}\nAI finding: ${a.summary}\nOperator comments: ${a.comments.map(c => c.text).join(' | ') || 'none'}` }], images: img, model: siteSettings(a.siteId).openrouter.chatModel || undefined, maxTokens: 700, temperature: 0.2 });
      notes = r.text.trim() || notes;
    } catch (e) { notes += `\n\n(AI report failed: ${e.message})`; }
  }
  const c = { id: uid('k_'), type: 'report', title: `${a.title} · ${cam?.name || ''}`, notes, alertId: a.id, siteId: a.siteId, status: 'open', created: Date.now() };
  db.cases.unshift(c); a.log.push({ t: Date.now(), msg: 'Report created' }); audit(`Report created: ${c.title}`); res.json(c);
});

// ---------- observations, search ----------
const obsView = o => ({ id: o.id, t: o.t, camId: o.camId, siteId: o.siteId, frame: o.frame, description: o.description, people: o.people, vehicles: o.vehicles, objects: o.objects, tags: o.tags, rules: o.rules || [] });
api.get('/observations', (req, res) => {
  const { camId, siteId: site, from = 0, to = Date.now() + 1, limit = 500 } = req.query;
  const items = observations.items.filter(o => (!camId || o.camId === camId) && (!site || o.siteId === site) && o.t >= +from && o.t <= +to).slice(0, +limit).map(obsView);
  res.json(items);
});

const STOP = new Set('a an the in on at of with and or for to is are was were who that this person people show me find any some wearing'.split(' '));
const SYN = { grey: 'gray', man: 'person', woman: 'person', guy: 'person', customer: 'person', suv: 'car', sedan: 'car', vehicle: 'car', hoodie: 'hoodie', coat: 'jacket', hat: 'cap', bag: 'backpack' };
const toks = s => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !STOP.has(w)).map(w => SYN[w] || w.replace(/s$/, ''));
api.post('/search', async (req, res) => {
  const { q = '', camId, from = 0, to = Date.now() + 1, ai = false } = req.body, site = siteId(req);
  const want = [...new Set(toks(q))];
  const pool = observations.items.filter(o => o.siteId === site && (!camId || camId === 'all' || o.camId === camId) && o.t >= +from && o.t <= +to);
  let scored = pool.map(o => {
    const hay = new Set(toks(`${o.description} ${o.tags.join(' ')} ${o.objects.map(x => x.label + ' ' + x.attributes).join(' ')}`));
    const hit = want.filter(w => hay.has(w)).length;
    return { o, score: want.length ? hit / want.length : 0 };
  }).filter(x => x.score >= 0.5).sort((a, b) => b.score - a.score || b.o.t - a.o.t).slice(0, 60);
  let aiUsed = false, aiError = '';
  if (ai && hasKey(site) && q.trim()) {
    const cands = (scored.length ? scored.map(x => x.o) : pool.slice(0, 80)).slice(0, 80);
    if (cands.length) {
      try {
        const r = await chat({ siteId: site, json: true, model: siteSettings(site).openrouter.chatModel || undefined, maxTokens: 600, temperature: 0,
          messages: [{ role: 'user', content: `A security operator searches recorded camera frames for: "${q}".\nHere are frame descriptions (id: text). Return JSON {"matches":[{"id":"...","score":0-1}]} listing only frames that truly match, best first.\n` + cands.map(o => `${o.id}: ${o.description} [${o.tags.join(', ')}] ${o.objects.map(x => x.label + ' ' + x.attributes).join('; ')}`).join('\n') }] });
        const m = parseJson(r.text).matches || [];
        const ranked = m.map(x => ({ o: cands.find(c => c.id === x.id), score: Number(x.score) || 0.5 })).filter(x => x.o);
        // Keep the keyword matches when the model finds nothing better.
        if (ranked.length || !scored.length) { scored = ranked; aiUsed = true; } else aiError = 'AI found no stronger matches; showing keyword matches';
      } catch (e) { aiError = e.message; }
    }
  }
  res.json({ total: scored.length, aiUsed, aiError, items: scored.map(x => ({ ...obsView(x.o), score: x.score })) });
});

// ---------- Ask AI (assistant) ----------
api.post('/ask', async (req, res) => {
  const { question = '', camId, history = [] } = req.body, site = siteId(req);
  if (!question.trim()) return bad(res, 'Ask a question');
  const cam = camId && db.cameras.find(c => c.id === camId && c.siteId === site);
  const since = Date.now() - 6 * 3600e3;
  const scope = observations.items.filter(o => o.t >= since && (cam ? o.camId === cam.id : o.siteId === site)).slice(0, 60);
  const camName = id => find(db.cameras, id)?.name || id;
  const alerts = db.alerts.filter(a => (cam ? a.camId === cam.id : a.siteId === site)).slice(0, 15);
  const ctx = `Current time: ${new Date().toLocaleString()}.\nCameras: ${db.cameras.filter(c => c.siteId === site).map(c => `${c.name} (${c.area}${c.ai?.enabled ? ', AI on' : ''})`).join(', ')}.\nRecent AI observations (newest first):\n${scope.map(o => `- ${new Date(o.t).toLocaleTimeString()} ${camName(o.camId)}: ${o.description} (people ${o.people}, vehicles ${o.vehicles})`).join('\n') || 'none'}\nRecent alerts:\n${alerts.map(a => `- ${new Date(a.time).toLocaleString()} ${a.severity} ${a.title} at ${camName(a.camId)} [${a.status}]: ${a.summary}`).join('\n') || 'none'}`;
  let images = [];
  if (cam) { try { images = [await latestFrame(cam, { width: 1024 })]; } catch (e) { return bad(res, `Could not get a frame from ${cam.name}: ${e.message}`, 502); } }
  try {
    const r = await chat({
      siteId: site, model: cam ? undefined : (siteSettings(site).openrouter.chatModel || undefined), maxTokens: 700, temperature: 0.2, images,
      messages: [
        { role: 'system', content: `You are the assistant of a video surveillance console. Answer the operator briefly and concretely using the context${cam ? ' and the attached live frame from camera "' + cam.name + '"' : ''}. If the context does not contain the answer, say so.\n\n${ctx}` },
        ...history.slice(-8).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content).slice(0, 2000) })),
        { role: 'user', content: question }
      ]
    });
    res.json({ answer: r.text, model: r.model });
  } catch (e) { bad(res, e.message, 502); }
});

// ---------- faces (faces.js) ----------
// The people of the selected site; a person of another site is not found.
const sitePerson = req => { const p = findPerson(req.params.id); return p?.siteId === siteId(req) ? p : null; };
api.get('/faces', (req, res) => {
  const { filter = 'all', q = '' } = req.query, s = String(q).trim().toLowerCase(), site = siteId(req);
  const list = faceDb.people.filter(p => p.siteId === site && (filter === 'watch' ? p.watch : filter === 'named' ? !!p.name : filter === 'unknown' ? !p.name && !p.watch : true)
    && (!s || [displayName(p), p.list, p.note].some(x => String(x || '').toLowerCase().includes(s))))
    .sort((a, b) => (b.lastSeen || b.createdAt) - (a.lastSeen || a.createdAt));
  res.json({ status: facesStatus(site), total: list.length, items: list.slice(0, Number(req.query.limit) || 300).map(p => personView(p)) });
});
api.get('/faces/:id', (req, res) => { const p = sitePerson(req); p ? res.json(personView(p, true)) : bad(res, 'Not found', 404); });
api.put('/faces/:id', (req, res) => {
  const p = sitePerson(req); if (!p) return bad(res, 'Not found', 404);
  const was = p.watch; updatePerson(p, req.body);
  if (was !== p.watch) audit(`${displayName(p)} ${p.watch ? 'added to' : 'removed from'} the face watchlist`);
  res.json(personView(p, true));
});
api.delete('/faces/:id', (req, res) => {
  const p = sitePerson(req); if (!p) return bad(res, 'Not found', 404);
  removePerson(p); audit(`Face deleted: ${displayName(p)}`); res.json({ ok: true });
});
api.delete('/faces/:id/sightings/:t', (req, res) => {
  const p = sitePerson(req); if (!p) return bad(res, 'Not found', 404);
  removeSighting(p, Number(req.params.t)) ? res.json(personView(p, true)) : bad(res, 'Not found', 404);
});
api.post('/faces/:id/merge', (req, res) => {
  const src = sitePerson(req), dst = findPerson(req.body.into);
  if (!src || !dst || src === dst || dst.siteId !== src.siteId) return bad(res, 'Pick another person to merge with');
  const label = displayName(src); mergePeople(src, dst); audit(`Face ${label} merged into ${displayName(dst)}`); res.json(personView(dst, true));
});
// Body: { image: JPEG as base64 or data URL, name, list, note, severity } adds a watchlist person, or
// { image, personId } adds another reference photo to someone.
api.post('/faces/enroll', async (req, res) => {
  const b = req.body || {}, person = b.personId ? findPerson(b.personId) : null, site = needSite(req, res); if (!site) return;
  if (b.personId && person?.siteId !== site.id) return bad(res, 'Not found', 404);
  const jpeg = Buffer.from(String(b.image || '').replace(/^data:image\/\w+;base64,/, ''), 'base64');
  if (jpeg.length < 100 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return bad(res, 'Upload a photo (JPEG, PNG or WebP).');
  try { res.json(personView(await enroll(jpeg, b, person, site.id), true)); } catch (e) { bad(res, e.message, 422); }
});

// ---------- cases & plates ----------
api.get('/cases', (req, res) => res.json(db.cases.filter(c => c.siteId === siteId(req))));
api.post('/cases', (req, res) => {
  const site = needSite(req, res); if (!site) return;
  const c = { id: uid('k_'), status: 'open', created: Date.now(), type: 'report', ...pick(req.body, ['type', 'title', 'notes', 'alertId']), siteId: site.id };
  if (!c.title) return bad(res, 'Title is required');
  db.cases.unshift(c); audit(`Case created: ${c.title}`); res.json(c);
});
api.put('/cases/:id', (req, res) => {
  const c = find(db.cases, req.params.id); if (!c) return bad(res, 'Not found', 404);
  Object.assign(c, pick(req.body, ['title', 'notes', 'status', 'type'])); saveDb(); res.json(c);
});
api.delete('/cases/:id', (req, res) => { db.cases = db.cases.filter(c => c.id !== req.params.id); saveDb(); res.json({ ok: true }); });
api.get('/plates', (req, res) => res.json(db.plates.filter(p => p.siteId === siteId(req))));
api.post('/plates', (req, res) => {
  const site = needSite(req, res); if (!site) return;
  const plate = String(req.body.plate || '').toUpperCase().trim(); if (!plate) return bad(res, 'Plate is required');
  const p = { id: uid('p_'), siteId: site.id, plate, note: String(req.body.note || ''), t: Date.now() };
  db.plates.unshift(p); audit(`Plate added to watchlist: ${plate}`); res.json(p);
});
api.delete('/plates/:id', (req, res) => { db.plates = db.plates.filter(p => p.id !== req.params.id); saveDb(); res.json({ ok: true }); });

// ---------- vehicles (plates the AI read) ----------
// Every plate read on a vehicle is kept on its observation (objects[].plate, analyzer.js), so the plates seen are
// the observations' plates: kept as long as the observations (AI retention), never a second store.
function plateSightings({ siteId: site, camId, from = 0, to = Date.now() + 1 }) {
  const out = [];
  for (const o of observations.items) {
    if (o.siteId !== site || (camId && camId !== 'all' && o.camId !== camId) || o.t < +from || o.t > +to) continue;
    for (const x of o.objects) if (x.plate && plausiblePlate(x.plate)) out.push( // readings stored before plausiblePlate are left out
     { id: o.id, t: o.t, camId: o.camId, frame: o.frame, plate: x.plate, label: x.label, attributes: x.attributes, box: x.box });
  }
  return out; // newest first, as observations are
}
api.get('/vehicles', (req, res) => {
  const q = normPlate(req.query.q), by = new Map();
  for (const s of plateSightings(req.query)) {
    if (q && !s.plate.includes(q)) continue;
    const v = by.get(s.plate);
    if (v) { v.count++; v.firstSeen = s.t; v.cams.add(s.camId); continue; }
    by.set(s.plate, { plate: s.plate, count: 1, lastSeen: s.t, firstSeen: s.t, camId: s.camId, frame: s.frame, label: s.label, attributes: s.attributes, box: s.box, cams: new Set([s.camId]) });
  }
  const items = [...by.values()].map(v => ({ ...v, cams: [...v.cams], watch: plateWatch(v.plate, siteId(req)) || null }));
  res.json({ total: items.length, items: items.slice(0, Math.min(+req.query.limit || 500, 2000)) });
});
api.get('/vehicles/:plate', (req, res) => {
  const items = plateSightings(req.query).filter(s => s.plate === req.params.plate);
  res.json({ plate: req.params.plate, watch: plateWatch(req.params.plate, siteId(req)) || null, total: items.length, items: items.slice(0, 300) });
});

// ---------- analytics ----------
api.get('/analytics', (req, res) => {
  const days = Math.min(90, Number(req.query.days) || 7), site = siteId(req);
  const since = new Date(); since.setHours(0, 0, 0, 0); since.setDate(since.getDate() - days + 1);
  const obs = observations.items.filter(o => o.t >= +since && o.siteId === site);
  const alerts = db.alerts.filter(a => a.time >= +since && a.siteId === site);
  const dayKey = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const dayList = Array.from({ length: days }, (_, i) => dayKey(+since + i * 864e5 + 3600e3));
  const daily = Object.fromEntries(dayList.map(d => [d, { people: 0, vehicles: 0, frames: 0, alerts: 0, peak: 0 }]));
  const hourly = Array.from({ length: 24 }, () => ({ people: 0, frames: 0 }));
  const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ people: 0, frames: 0 })));
  const perCam = {}, camRow = id => perCam[id] || (perCam[id] = { frames: 0, people: 0, vehicles: 0, alerts: 0, peak: 0 });
  for (const o of obs) {
    const d = daily[dayKey(o.t)]; const dt = new Date(o.t);
    if (d) { d.people += o.people; d.vehicles += o.vehicles; d.frames++; d.peak = Math.max(d.peak, o.people); }
    hourly[dt.getHours()].people += o.people; hourly[dt.getHours()].frames++;
    const hc = heat[(dt.getDay() + 6) % 7][dt.getHours()]; hc.people += o.people; hc.frames++;
    const pc = camRow(o.camId);
    pc.frames++; pc.people += o.people; pc.vehicles += o.vehicles; pc.peak = Math.max(pc.peak, o.people);
  }
  const byRule = {};
  for (const a of alerts) {
    if (daily[dayKey(a.time)]) daily[dayKey(a.time)].alerts++;
    byRule[a.title] = (byRule[a.title] || 0) + 1;
    camRow(a.camId).alerts++;
  }
  // AI calls made for each camera in the period (openrouter.js track: byDay[day].cams; its days are UTC dates).
  const usage = siteUsage(site), from = since.toISOString().slice(0, 10);
  for (const [d, day] of Object.entries(usage.byDay)) if (d >= from) for (const [id, c] of Object.entries(day.cams || {})) {
    if (!db.cameras.some(x => x.id === id && x.siteId === site) && !perCam[id]) continue;
    const pc = camRow(id); pc.calls = (pc.calls || 0) + c.calls; pc.tokens = (pc.tokens || 0) + c.tokens; pc.cost = (pc.cost || 0) + c.cost;
  }
  res.json({ days: dayList, daily, hourly, heat, perCam, byRule, totals: { frames: obs.length, alerts: alerts.length, suspicious: alerts.filter(a => a.verdict === 'suspicious').length }, usage });
});

// ---------- settings ----------
// Each site has its own settings (db.js siteSettings); GET and PUT act on the selected site. Only the login
// (security) is the server's.
// Copy the known keys of a settings section, typed like its defaults. A number is kept inside its limits (db.js
// SETTING_LIMITS); one that is empty or not a number leaves the saved value as it is, as does a list that is not one.
function mergeSection(target, defaults, input, limits = {}) {
  for (const [k, v] of Object.entries(input)) {
    if (!(k in defaults)) continue;
    const d = defaults[k];
    if (typeof d === 'number') {
      const n = Number(v), [lo, hi] = limits[k] || [-Infinity, Infinity];
      if (v !== '' && v != null && typeof v !== 'boolean' && Number.isFinite(n)) target[k] = Math.min(hi, Math.max(lo, n));
    } else if (typeof d === 'boolean') target[k] = !!v;
    else if (Array.isArray(d)) { if (Array.isArray(v)) target[k] = v.map(String); }
    else target[k] = String(v ?? '');
  }
}
api.get('/settings', (req, res) => res.json(pubSettings(siteId(req))));
// Saves the sections that are sent, in this order: check, store in memory, write db.json (commit: a failed write
// puts everything back and answers with the error), and only then apply (streams, agents, face engine, workers).
// rev: the revision of the settings the page was filled from; a save made from older ones is refused (409), so a
// page that was open while the settings changed elsewhere cannot put its old values back.
// The answer is the settings as stored (the page compares them with what it sent) plus applied: the AI cameras
// that run with them now, and why the others do not (analyzer.js applyReport).
api.put('/settings', (req, res) => {
  const b = req.body || {}, site = find(db.sites, siteId(req)), sections = Object.keys(b).filter(k => k !== 'security' && k !== 'rev');
  const newPw = b.security && 'password' in b.security ? String(b.security.password || '') : null;
  if (newPw !== null) {
    if (process.env.APP_PASSWORD) return bad(res, 'Password is set by the APP_PASSWORD environment variable');
    const problem = newPw && secretProblem(newPw);
    if (problem) return bad(res, problem);
  }
  if (!site && sections.length) return bad(res, 'Pick a site first (the site button in the sidebar).');
  const s = site && siteSettings(site.id);
  if (sections.length && b.rev != null && Number(b.rev) !== (s.rev || 0))
    return bad(res, 'Not saved: these settings were changed somewhere else (another tab or device) after this page loaded them. The page now shows the current settings: make your change again and save.', 409);
  const oldSecurity = structuredClone(db.settings.security), old = s && structuredClone(s);
  const undo = () => { db.settings.security = oldSecurity; if (site) db.siteSettings[site.id] = old; };
  const problems = [], after = []; // after: what a stored change needs done to take effect, run once it is on disk
  if (newPw !== null) { setPassword(newPw); after.push(() => audit(newPw ? `Login ${/^\d+$/.test(newPw) ? 'PIN' : 'password'} set` : 'Login password removed')); }
  if (sections.length) {
    const cams = db.cameras.filter(c => c.siteId === site.id), ownCam = id => cams.some(c => c.id === id);
    if (b.openrouter) {
      const o = pick(b.openrouter, ['model', 'chatModel', 'maxTokens', 'temperature', 'jsonMode', 'thinking', 'thinkingTokens', 'referer']);
      if (typeof b.openrouter.apiKey === 'string' && !b.openrouter.apiKey.startsWith('********')) o.apiKey = b.openrouter.apiKey.trim();
      if ('model' in o && !String(o.model || '').trim()) delete o.model; // the default vision model is never empty: every agent set to Default uses it
      Object.assign(s.openrouter, o);
      for (const k of ['model', 'chatModel', 'referer']) s.openrouter[k] = String(s.openrouter[k] ?? '').trim();
      s.openrouter.maxTokens = Math.min(200000, Math.max(100, Math.round(Number(s.openrouter.maxTokens)) || old.openrouter.maxTokens));
      s.openrouter.temperature = Math.min(2, Math.max(0, Number(s.openrouter.temperature) || 0));
      s.openrouter.thinking = !!s.openrouter.thinking; s.openrouter.jsonMode = !!s.openrouter.jsonMode;
      s.openrouter.thinkingTokens = Math.min(4096, Math.max(128, Math.round(Number(s.openrouter.thinkingTokens)) || old.openrouter.thinkingTokens));
    }
    // Direct providers: a masked key (********1234) means "keep the saved one".
    if (b.providers) for (const p of Object.keys(PROVIDERS)) {
      const v = b.providers[p]; if (!v) continue;
      const t = s.providers[p];
      if (typeof v.apiKey === 'string' && !v.apiKey.startsWith('********')) t.apiKey = v.apiKey.trim();
      if (p === 'openai') { t.baseUrl = String(v.baseUrl || '').trim().replace(/\/$/, '') || DEFAULTS.providers.openai.baseUrl; t.label = String(v.label || '').trim().slice(0, 40); }
    }
    if (b.openrouter || b.providers) after.push(() => resetModels(site.id));
    // Monitoring. Every camera reads it at its next frame (db.js camDetect); only the frame width is built into a
    // running AI stream, so the streams of the cameras whose width changed are restarted (not those with their own).
    if (b.analysis) {
      const widths = new Map(cams.map(c => [c.id, camDetect(c).frameWidth]));
      const { motionGateV, motionOnlyV, heartbeatSec, ...input } = b.analysis; // the upgrade marks are the server's
      mergeSection(s.analysis, DEFAULTS.analysis, input, SETTING_LIMITS.analysis);
      for (const k of ['defaultIntervalSec', 'noRuleIntervalSec', 'frameWidth', 'retentionDays', 'maxObservations']) s.analysis[k] = Math.round(s.analysis[k]);
      if (heartbeatSec !== undefined && heartbeatSec !== '') s.analysis.heartbeatSec = cleanHeartbeat(heartbeatSec); // 0 = no heartbeat
      if (!SENSITIVITIES.includes(s.analysis.motionSensitivity)) s.analysis.motionSensitivity = old.analysis.motionSensitivity;
      after.push(() => restartProfile('ai', cams.filter(c => camDetect(c).frameWidth !== widths.get(c.id)).map(c => c.id)));
    }
    // AI agents: matched by id to the fixed slots (db.js). Empty model = default vision model, no cameras = all.
    if (b.agents) {
      if (['auto', 'manual'].includes(b.agents.mode)) s.agents.mode = b.agents.mode;
      if (b.agents.maxAgents !== undefined) s.agents.maxAgents = Math.min(AGENT_SLOTS, Math.max(1, Math.round(Number(b.agents.maxAgents)) || s.agents.maxAgents));
    }
    if (Array.isArray(b.agents?.slots)) for (const a of b.agents.slots) {
      const slot = s.agents.slots.find(x => x.id === a?.id); if (!slot) continue;
      slot.name = String(a.name || '').trim().slice(0, 40) || slot.name;
      slot.enabled = !!a.enabled;
      slot.model = String(a.model || '').trim();
      slot.cameraIds = (Array.isArray(a.cameraIds) ? a.cameraIds : []).map(String).filter(ownCam);
      slot.calls = Math.min(10, Math.max(1, Math.round(Number(a.calls)) || 1));
    }
    if (b.faces) {
      const stream = () => JSON.stringify([s.faces.stream, s.faces.fps, s.faces.frameWidth]), before = stream();
      mergeSection(s.faces, DEFAULTS.faces, b.faces, SETTING_LIMITS.faces);
      if (!['main', 'sub'].includes(s.faces.stream)) s.faces.stream = old.faces.stream;
      s.faces.cameraIds = s.faces.cameraIds.filter(ownCam);
      for (const k of ['frameWidth', 'workers', 'minFacePx', 'alertCooldownSec', 'sightingGapSec', 'retentionDays']) s.faces[k] = Math.round(s.faces[k]);
      after.push(() => {
        if ('enabled' in b.faces) audit(`${site.name}: face recognition ${s.faces.enabled ? 'on' : 'off'}`);
        if (stream() !== before) restartProfile('face', cams.map(c => c.id));
        restartFaces();
      });
    }
    if (b.clips) {
      mergeSection(s.clips, DEFAULTS.clips, b.clips, SETTING_LIMITS.clips);
      for (const k of ['clipSeconds', 'extendedSeconds', 'preSeconds', 'retentionDays']) s.clips[k] = Math.round(s.clips[k]);
      s.clips.preSeconds = Math.min(s.clips.preSeconds, s.clips.clipSeconds - 5); // the clip must reach past the alert's frame
      if (!['sub', 'main'].includes(s.clips.stream)) s.clips.stream = old.clips.stream;
      if ('enabled' in b.clips) after.push(() => audit(`${site.name}: alert video clips ${s.clips.enabled ? 'on' : 'off'}`));
    }
    if (b.notifications) {
      const n = pick(b.notifications, ['browser', 'minSeverity', 'webhookUrl', 'telegramChatId']);
      if (typeof b.notifications.telegramToken === 'string' && b.notifications.telegramToken !== '********') n.telegramToken = b.notifications.telegramToken.trim();
      if ('browser' in n) n.browser = !!n.browser;
      if ('minSeverity' in n && !SEVERITIES.includes(n.minSeverity)) problems.push(`Send alerts at or above: pick one of ${SEVERITIES.join(', ')}.`);
      for (const k of ['webhookUrl', 'telegramChatId']) if (k in n) n[k] = String(n[k] ?? '').trim();
      if (n.webhookUrl && !/^https?:\/\/\S+$/i.test(n.webhookUrl)) problems.push('Webhook URL: it must start with http:// or https://.');
      Object.assign(s.notifications, n);
    }
    s.rev = (s.rev || 0) + 1;
    // The interval, the mode and the agents change what the cameras ask of the agents: the automatic plan is made again.
    after.push(() => { replan(site.id); audit(`${site.name}: settings updated`); });
  }
  if (problems.length) { undo(); return bad(res, 'Not saved. ' + problems.join(' ')); }
  if (!commit(res, undo)) return;
  for (const fn of after) fn();
  reconcile();
  res.json({ ...pubSettings(site?.id || ''), applied: site ? applyReport(site.id) : null });
});
// Check a direct provider's key (and base URL) from the form before saving: lists its models.
api.post('/ai/providers/:p/test', async (req, res) => {
  if (!PROVIDERS[req.params.p]) return bad(res, 'Unknown provider', 404);
  const over = { apiKey: req.body.apiKey, baseUrl: req.body.baseUrl };
  if (!providerConfig(siteId(req), req.params.p, over).apiKey && req.params.p !== 'openai') return res.json({ ok: false, error: 'Enter the API key first.' });
  try { const list = await providerModels(siteId(req), req.params.p, over); res.json({ ok: true, models: list.length, vision: list.filter(m => m.vision).length, sample: list.slice(0, 5).map(m => m.id) }); }
  catch (e) { res.json({ ok: false, error: e.message }); }
});
api.get('/openrouter/models', async (req, res) => { try { res.json(await listModels(siteId(req), req.query.refresh === '1')); } catch (e) { bad(res, e.message, 502); } });
api.post('/openrouter/test', async (req, res) => {
  const key = req.body.apiKey && !req.body.apiKey.startsWith('********') ? req.body.apiKey : undefined, site = siteId(req);
  try {
    // A model of a direct provider (providers.js) needs no OpenRouter key: only the model's own reply is tested.
    const direct = splitModel(req.body.model || siteSettings(site).openrouter.model).provider !== 'openrouter';
    const info = direct ? null : await testKey(site, key);
    const r = await chat({ siteId: site, key, model: req.body.model || undefined, maxTokens: 20, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] });
    res.json({ ok: true, key: info && { label: info.label, usage: info.usage, limit: info.limit, freeTier: info.is_free_tier }, reply: r.text, model: r.model });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});
api.post('/notifications/test', async (req, res) => {
  const { notifyAlert } = await import('./events.js');
  const site = needSite(req, res); if (!site) return;
  const fake = { id: 'test', siteId: site.id, time: Date.now(), severity: 'critical', title: 'Test alert', summary: 'This is a test notification from DFS Camera Monitoring.' };
  // To every channel that is set up, whatever the minimum severity; results: [{ channel, ok, error }] (none set up: []).
  const results = await notifyAlert(fake, { name: 'Test camera' }, site, null, { webhook: true, telegram: true });
  broadcast('alert-test', fake); res.json({ ok: true, results });
});
api.get('/audit', (req, res) => res.json(db.audit.slice(0, 300)));

api.get('/rules/active/:camId', (req, res) => { const cam = find(db.cameras, req.params.camId); res.json(cam ? rulesFor(cam).map(r => r.name) : []); });

// ---------- local storage (server/storage.js) ----------
api.get('/storage', async (req, res) => res.json(await storageStatus()));
api.get('/storage/browse', async (req, res) => { try { res.json(await browse(String(req.query.path || ''))); } catch (e) { bad(res, e.message); } });
api.post('/storage/check', async (req, res) => res.json(await checkTarget(req.body.dir)));
// Body: { dir, mode: '' | 'use' | 'replace', keepOld }. The move runs in the background; GET /storage follows it.
api.post('/storage/move', async (req, res) => {
  const b = req.body || {};
  try {
    const job = await moveStorage({ dir: b.dir, mode: String(b.mode || ''), keepOld: b.keepOld !== false }, flushAll);
    audit(job.restart ? `Storage folder set to ${job.to} (used after the next restart)` : `Storage moving to ${job.to}`);
    res.json(await storageStatus());
  } catch (e) { bad(res, e.message); }
});

// ---------- stored frames (/frames) and alert video clips (/clips) ----------
// Served from wherever the folder is now (it follows a storage move, storage.js). File names are never reused,
// so they are cached for 7 days. Range requests let the browser seek in a clip.
function storedFiles(dirNow) {
  const r = express.Router();
  let cur = null;
  r.use(requireAuth);
  r.use((req, res, next) => {
    const dir = dirNow();
    if (cur?.dir !== dir) cur = { dir, serve: express.static(dir, { maxAge: '7d', immutable: true, index: false }) };
    cur.serve(req, res, next);
  });
  return r;
}
export const frames = storedFiles(() => FRAMES_DIR);
export const clips = storedFiles(() => VIDEOS_DIR);
