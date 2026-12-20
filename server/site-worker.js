// A VPS runs one site's existing detection engine, without a public website or
// cloud provider keys. The controller is the source of truth for site settings.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { db, saveDb, commitDb, posLog, savePos, flushAll, observations, saveObs } from './db.js';
import { VERSION, FRAMES_DIR, VIDEOS_DIR } from './config.js';
import { EDGE_HEARTBEAT_MS, EDGE_LEASE_MS, setWorkerLease, localVisionUrl } from './site-servers.js';
import { notifyPosExceptions } from './pos.js';
import { askPicture } from './openrouter.js';
import { aiStatus, startAnalyzer, reconcile, readRuleText, staleReading } from './analyzer.js';
import { restartCamera, stopAll } from './stream.js';
import { startAlerts } from './alerts.js';
import { startClips } from './clips.js';
import { startLogging } from './storage.js';
import { preloadDetectionModels } from './detector.js';
import { workerLive } from './site-worker-live.js';
import { preloadFaceModels } from './faces.js';

const origin = process.env.DFS_EDGE_ORIGIN, siteId = process.env.DFS_EDGE_SITE, token = process.env.DFS_EDGE_TOKEN, model = process.env.DFS_EDGE_MODEL;
if (!origin || new URL(origin).protocol !== 'https:' || !siteId || !/^[a-f0-9]{64}$/.test(token || '') || !model) throw new Error('Missing or invalid dedicated site worker configuration');
const headers = { Authorization: 'Bearer ' + token, 'X-DFS-Site': siteId };
const call = async (route, body, options = {}) => {
  const res = await fetch(origin + '/api/site-edge/' + route, { method: 'POST', body: JSON.stringify(body), headers: { ...headers, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000), redirect: 'error', ...options });
  if (!res.ok) throw Object.assign(new Error('Controller returned HTTP ' + res.status), { status: res.status });
  return res.json();
};
const hash = obj => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

if (process.argv.includes('--preload')) {
  await preloadDetectionModels();
  await preloadFaceModels();
  console.log('Local detection models downloaded and verified.');
  process.exit(0);
}

startLogging();
let revision = '', leaseUntil = 0, ready = false, visionPassed = false, nextVisionCheck = 0, running = false, syncing = false, sending = false, queuedRead = false;
const readings = new Map();
function pauseMonitoring() {
  if (!db.cameras.some(c => c.enabled !== false)) return;
  for (const c of db.cameras) c.enabled = false;
  reconcile();
  revision = ''; // restore actual camera settings when ownership returns
}
// Never start from a stale configuration on disk after a reboot or revocation.
pauseMonitoring();
db.sites = db.sites.filter(s => s.id === siteId);
db.cameras = db.cameras.filter(c => c.siteId === siteId);
db.rules = db.rules.filter(r => r.siteId === siteId);
db.recorders = db.recorders.filter(r => r.siteId === siteId);

async function applyConfig(config, active) {
  if (config.site.id !== siteId || [...config.cameras, ...config.rules, ...config.recorders, ...config.plates].some(x => x.siteId !== siteId)) throw new Error('Controller returned a different site');
  const cfg = { ...config, pos: undefined };
  for (const id of readings.keys()) if (!cfg.rules.some(r => r.id === id && r.prompt === readings.get(id).text)) readings.delete(id);
  // Parsed rule readings from the worker are retained until the controller
  // stores them, as long as the actual operator text has not changed.
  for (const r of cfg.rules) {
    const local = readings.get(r.id);
    if (local?.text === r.prompt && (!r.actions || r.actions.pending || r.actions.error)) r.actions = local;
  }
  const want = hash([cfg, active]);
  if (revision !== want) {
    const oldCams = new Map(db.cameras.map(c => [c.id, hash(c)]));
    const oldRec = hash(db.recorders), oldSettings = hash(db.siteSettings[siteId] || {});
    db.sites = [config.site];
    db.cameras = cfg.cameras.map(c => active ? c : { ...c, enabled: false });
    db.recorders = cfg.recorders; db.rules = cfg.rules; db.plates = cfg.plates;
    cfg.settings.providers.openai = { apiKey: '', baseUrl: localVisionUrl + '/v1', label: 'Local vision' };
    db.siteSettings = { [siteId]: cfg.settings };
    commitDb(); revision = want;
    const all = oldRec !== hash(db.recorders) || oldSettings !== hash(cfg.settings);
    for (const c of db.cameras) if (all || oldCams.get(c.id) !== hash(c)) restartCamera(c.id);
    if (running) reconcile();
  }
  let fresh = [];
  if (hash(posLog.items) !== hash(config.pos)) { const known = new Set(posLog.items.map(x => x.id)); fresh = config.pos.filter(x => !known.has(x.id)); posLog.items = config.pos; savePos(); }
  return fresh;
}
async function readRules() {
  if (queuedRead || !ready || Date.now() > leaseUntil) return;
  queuedRead = true;
  try {
    for (const r of db.rules.filter(r => r.enabled && (!r.actions || r.actions.pending || r.actions.error || staleReading(r)))) {
      if (readings.get(r.id)?.text === r.prompt) continue;
      try {
        const actions = await readRuleText(r.prompt, siteId);
        const current = db.rules.find(x => x.id === r.id && x.prompt === r.prompt);
        if (current) { current.actions = actions; readings.set(r.id, actions); saveDb(); }
      } catch { /* a failed model will be retried on a later synchronization */ }
      break; // one reading per cycle; never flood the local CPU/GPU
    }
  } finally { queuedRead = false; }
}
async function checkModel() {
  const result = await fetch(localVisionUrl + '/api/show', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }), signal: AbortSignal.timeout(5000), redirect: 'error'
  });
  if (!result.ok) return false;
  const data = await result.json();
  return Array.isArray(data.capabilities) && data.capabilities.includes('vision');
}
async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    const available = await checkModel().catch(() => false);
    if (!available) visionPassed = false;
    ready = available && visionPassed;
    const status = running ? aiStatus(siteId) : {};
    const data = await call('sync', { ready, version: VERSION, hardware: { cores: os.availableParallelism(), ramGB: Math.round(os.totalmem() / 1024 ** 3), arch: os.arch() },
      cameras: status.cameras, runtime: status, readings: [...readings].map(([id, actions]) => ({ id, actions })) });
    leaseUntil = Date.now() + Math.min(EDGE_LEASE_MS, data.leaseMs); setWorkerLease(leaseUntil);
    const newTransactions = await applyConfig(data.config, data.active);
    if (available && !visionPassed && Date.now() >= nextVisionCheck) {
      nextVisionCheck = Date.now() + 60000;
      const result = await askPicture(siteId, 'openai:' + model);
      visionPassed = result.vision === true;
      if (!visionPassed) console.warn('[site-worker] Local vision picture check failed:', result.error || 'Model did not identify the test image');
    }
    if (data.active && !running) {
      startAlerts(); startAnalyzer(); startClips(); running = true;
    }
    if (data.active) { notifyPosExceptions(siteId, newTransactions); readRules().catch(() => {}); }
  } catch (e) {
    if (e.status === 401 || e.status === 403) { leaseUntil = 0; setWorkerLease(0); pauseMonitoring(); }
    console.warn('[site-worker] sync:', e.message);
  } finally { syncing = false; }
}
function readMedia(base, file, limit) {
  if (typeof file !== 'string' || !file) return null;
  const target = path.resolve(base, file);
  if (!target.startsWith(path.resolve(base) + path.sep)) return null;
  try { if (fs.statSync(target).size > limit) return null; return fs.readFileSync(target); } catch { return null; }
}
async function sendAlerts() {
  if (!running || sending || Date.now() > leaseUntil) return;
  sending = true;
  try {
    for (const a of [...db.alerts].reverse().filter(a => a.siteId === siteId && ['rule', 'plate'].includes(a.kind))) {
      a.edgeDelivery ||= {};
      if (!a.edgeDelivery.alert && !a.edgeDelivery.rejected) {
        const jpeg = readMedia(FRAMES_DIR, a.frame, 750000);
        const closeJpeg = a.closeUp && readMedia(FRAMES_DIR, a.closeUp.frame, 450000);
        const { id, siteId, camId, time, kind, ruleId, severity, title, summary, confidence, objects, check, unseen, notify, began } = a;
        const alert = { id, siteId, camId, time, kind, ruleId, severity, title, summary, confidence, objects: objects?.slice(0, 100), check, unseen, notify, began, closeBox: a.closeUp?.box };
        try { await call('alerts', { alert, jpeg: jpeg?.toString('base64'), closeJpeg: closeJpeg?.toString('base64') }); a.edgeDelivery.alert = true; commitDb(); }
        catch (e) { if (e.status === 422) { a.edgeDelivery.rejected = true; commitDb(); } else throw e; }
      }
      if (a.edgeDelivery.rejected) continue;
    }
  } catch (e) { console.warn('[site-worker] alert sync:', e.message); }
  finally { sending = false; }
}
let uploading = false;
async function sendClips() {
  if (!running || uploading || Date.now() > leaseUntil) return;
  uploading = true;
  try {
    for (const a of [...db.alerts].reverse().filter(a => a.siteId === siteId && a.edgeDelivery?.alert && !a.edgeDelivery.rejected)) {
      if (!a.edgeDelivery.short && a.clip?.status === 'failed') {
        try { await call('clips/' + encodeURIComponent(a.id) + '/status', { part: 'short', failure: a.clip.error || 'Site VPS could not record this clip' }); a.edgeDelivery.short = true; saveDb(); }
        catch (e) { if (e.status === 404) { a.edgeDelivery.short = true; saveDb(); } else throw e; }
      }
      // Video is uploaded after the existing recorder has completed it.
      for (const [part, clip] of [['short', a.clip], ['extended', a.clip?.extended]]) {
        if (a.edgeDelivery[part] || !clip?.file) continue;
        const body = readMedia(VIDEOS_DIR, clip.file, 64 * 1024 * 1024);
        if (!body) {
          try { await call('clips/' + encodeURIComponent(a.id) + '/status', { part, failure: 'Clip unavailable to copy or over the 64 MB transfer limit; check the site VPS storage.' }); }
          catch (e) { if (e.status !== 404) throw e; }
          a.edgeDelivery[part] = true; saveDb(); continue;
        }
        try {
          await call('clips/' + encodeURIComponent(a.id) + '/' + part, null, { method: 'PUT', body,
            headers: { ...headers, 'Content-Type': 'video/mp4', 'X-DFS-Seconds': String(clip.seconds || 0) }, signal: AbortSignal.timeout(120000) });
          // Keep the existing clip overlay metadata. Bound the JSON so a very
          // crowded scene never blocks delivery of the recorded video.
          if (clip.marks?.length) {
            const marks = [];
            let size = 0;
            for (const m of clip.marks) { size += JSON.stringify(m).length; if (size > 1000000) break; marks.push(m); }
            try { await call('clips/' + encodeURIComponent(a.id) + '/status', { part, marks }); } catch { /* video is already saved */ }
          }
          a.edgeDelivery[part] = true; commitDb();
        } catch (e) { if (e.status === 404) { a.edgeDelivery[part] = true; commitDb(); } else throw e; }
      }
    }
  } catch (e) { console.warn('[site-worker] clip sync:', e.message); }
  finally { uploading = false; }
}
let syncingObservations = false;
async function sendObservations() {
  if (!running || syncingObservations || Date.now() > leaseUntil) return;
  syncingObservations = true;
  try {
    // Give asynchronous plate close-ups time to finish. Alerts and live marks
    // have their own immediate channels, independent of historical sync.
    const backlog = observations.items.filter(o => o.siteId === siteId && !o.edgeDelivered && Date.now() - o.t > 15000).slice(-10).reverse();
    for (const o of backlog) {
      const jpeg = readMedia(FRAMES_DIR, o.frame, 600000);
      let left = 500000;
      const objects = (o.objects || []).slice(0, 100).map(({ plateShot, ...x }) => {
        const image = plateShot && readMedia(FRAMES_DIR, plateShot.frame, left);
        if (image) { left -= image.length; return { ...x, plateJpeg: image.toString('base64'), plateBox: plateShot.box }; }
        return x;
      });
      try {
        const { frame, ...rest } = o;
        await call('observations', { observation: { ...rest, objects }, jpeg: jpeg?.toString('base64') });
      } catch (e) { if (e.status !== 422) throw e; }
      o.edgeDelivered = true; saveObs();
    }
  } catch (e) { console.warn('[site-worker] observation sync:', e.message); }
  finally { syncingObservations = false; }
}
await sync();
workerLive({ origin, siteId, token, active: () => running && ready && Date.now() <= leaseUntil });
setInterval(sync, EDGE_HEARTBEAT_MS);
setInterval(() => { if (Date.now() > leaseUntil) pauseMonitoring(); }, 1000);
setInterval(sendAlerts, 1000);
setInterval(sendClips, 3000);
setInterval(sendObservations, 3000);
const stop = async () => { await stopAll(); flushAll(); process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
