// Dedicated site workers authenticate independently of browser accounts. Only the
// selected site's configuration and its own records can cross this boundary.
import express from 'express';
import path from 'node:path';
import { db, commitDb, saveDb, observations, saveObs, siteSettings } from './db.js';
import { edgeEntry, tokenMatches, edgeConfig, EDGE_LEASE_MS, setEdgeRuntime } from './site-servers.js';
import { restartCamera } from './stream.js';
import { reconcile, logPlates, plausiblePlate } from './analyzer.js';
import { saveFrame, alertOut, addAlertRow } from './alerts.js';
import { sendClip } from './telegram.js';
import { broadcast, notifyAlert } from './events.js';
import { writeFileAtomic } from './storage.js';
import { VIDEOS_DIR, ALERT_DAYS, SEVERITIES } from './config.js';

export const siteEdgeApi = express.Router();
const bad = (res, status, error) => res.status(status).json({ error });
const clean = (v, n = 500) => String(v ?? '').slice(0, n);
const validId = id => /^[a-zA-Z0-9_-]{1,80}$/.test(id);
siteEdgeApi.use((req, res, next) => {
  const id = String(req.get('x-dfs-site') || '');
  const token = /^Bearer ([a-f0-9]{64})$/.exec(req.get('authorization') || '')?.[1];
  const e = edgeEntry(id);
  if (!validId(id) || !db.sites.some(s => s.id === id) || !tokenMatches(e, token)) return bad(res, 401, 'Site worker not authorized');
  req.edge = e; next();
});

siteEdgeApi.post('/sync', (req, res) => {
  const e = req.edge, now = Date.now(), { ready, version, hardware, cameras, readings, runtime } = req.body;
  e.lastSeen = now; setEdgeRuntime(e.siteId, runtime);
  e.version = clean(version, 80);
  e.hardware = { cores: Math.max(0, Math.min(1024, +hardware?.cores || 0)), ramGB: Math.max(0, Math.min(4096, +hardware?.ramGB || 0)), arch: clean(hardware?.arch, 30) };
  if (cameras && typeof cameras === 'object') e.cameras = Object.fromEntries(db.cameras.filter(c => c.siteId === e.siteId).map(c => {
    const v = cameras[c.id] || {};
    return [c.id, { status: clean(v.status, 50), lastFrameAt: +v.lastFrameAt || 0, error: clean(v.error || v.streamError), lastRun: +v.lastRun || 0 }];
  }));
  e.status = ready === true ? 'ready' : 'model unavailable';
  if (ready === true) e.detail = 'Local vision model verified; monitoring assigned to this VPS';
  if (ready === true && !e.active) {
    // Persist ownership before acknowledging it. Central's next reconcile stops
    // the old camera workers; the remote worker starts only on this response.
    e.active = true;
    try { commitDb(); } catch { e.active = false; return bad(res, 503, 'Site assignment could not be saved'); }
    for (const c of db.cameras.filter(c => c.siteId === e.siteId)) restartCamera(c.id);
    reconcile();
    broadcast('config', { siteId: e.siteId, what: 'site-server' });
  }
  for (const r of Array.isArray(readings) ? readings.slice(0, 200) : []) {
    const rule = db.rules.find(x => x.siteId === e.siteId && x.id === r.id && x.prompt === r.actions?.text);
    if (!rule || r.actions.pending || JSON.stringify(rule.actions) === JSON.stringify(r.actions)) continue;
    // Accept only the established rule-reading schema, from the site's own worker.
    const x = r.actions;
    rule.actions = { text: rule.prompt, v: +x.v || 0, detect: clean(x.detect, 8000), mark: clean(x.mark, 300), understood: clean(x.understood, 300), alert: x.alert !== false, zones: x.zones === 'named' ? 'named' : 'only', plates: x.plates === true, notify: x.notify ? { browser: !!x.notify.browser, telegram: !!x.notify.telegram, webhook: !!x.notify.webhook } : null };
    broadcast('rule', rule);
  }
  saveDb();
  res.json({ active: e.active && ready === true, leaseMs: EDGE_LEASE_MS, config: edgeConfig(e.siteId, e.model) });
});

siteEdgeApi.post('/alerts', (req, res) => {
  const e = req.edge, a = req.body.alert || {}, cam = db.cameras.find(c => c.siteId === e.siteId && c.id === a.camId);
  if (!e.active || a.siteId !== e.siteId || !cam || !validId(a.id) || !validId(cam.id) || !['rule', 'plate'].includes(a.kind)
      || !Number.isFinite(a.time) || a.time > Date.now() + 60000 || a.time < Date.now() - ALERT_DAYS * 864e5) return bad(res, 422, 'Alert does not belong to this active site or is expired');
  if (a.kind === 'rule' && !db.rules.some(r => r.siteId === e.siteId && r.id === a.ruleId && r.cameraIds.includes(cam.id))) return bad(res, 422, 'Alert rule is not assigned to this camera');
  db.edgeReceived ||= {};
  const ledger = db.edgeReceived[e.siteId] ||= {};
  if (ledger[a.id] || db.alerts.some(x => x.id === a.id)) return res.json({ accepted: true });
  let jpeg;
  if (typeof req.body.jpeg === 'string') {
    jpeg = Buffer.from(req.body.jpeg, 'base64');
    if (jpeg.length < 4 || jpeg[0] !== 255 || jpeg[1] !== 216) return bad(res, 422, 'Invalid alert snapshot');
  }
  const alert = {
    id: a.id, siteId: e.siteId, camId: cam.id, time: a.time, kind: a.kind,
    ruleId: a.kind === 'rule' ? a.ruleId : undefined, severity: SEVERITIES.includes(a.severity) ? a.severity : 'warning',
    title: clean(a.title, 200), summary: clean(a.summary, 4000), confidence: Math.max(0, Math.min(1, Number(a.confidence) || 0)),
    objects: Array.isArray(a.objects) ? a.objects.slice(0, 100).map(o => ({ label: clean(o.label, 150), attributes: clean(o.attributes, 300), box: Array.isArray(o.box) && o.box.length === 4 ? o.box.map(v => Math.max(0, Math.min(1, +v || 0))) : undefined, rules: (Array.isArray(o.rules) ? o.rules : []).filter(id => db.rules.some(r => r.siteId === e.siteId && r.id === id)), plate: clean(o.plate, 12) })) : [],
    status: 'open', verdict: null, comments: [], log: [{ t: a.time, msg: 'Detected by dedicated site VPS' }], source: 'site-vps',
    ...(a.began > 0 && a.began < a.time && { began: a.began }),
    ...(siteSettings(e.siteId).clips.enabled && { clip: { status: 'recording' } }),
    ...(a.check && { check: true }), ...(a.unseen && { unseen: a.unseen === 'cash' ? 'cash' : true }),
    ...(a.notify && { notify: { browser: !!a.notify.browser, telegram: !!a.notify.telegram, webhook: !!a.notify.webhook } })
  };
  const beforeAlerts = [...db.alerts];
  try {
    alert.frame = jpeg ? saveFrame(cam.id, a.time, jpeg) : '';
    if (typeof req.body.closeJpeg === 'string' && Array.isArray(a.closeBox) && a.closeBox.length === 4) {
      const bytes = Buffer.from(req.body.closeJpeg, 'base64');
      if (bytes.length > 4 && bytes[0] === 255 && bytes[1] === 216) alert.closeUp = { frame: saveFrame(cam.id, a.time, bytes), box: a.closeBox.map(v => Math.max(0, Math.min(1, +v || 0))) };
    }
    addAlertRow(alert); ledger[a.id] = a.time;
    for (const [id, t] of Object.entries(ledger)) if (t < Date.now() - ALERT_DAYS * 864e5) delete ledger[id];
    commitDb();
  } catch {
    db.alerts = beforeAlerts; delete ledger[a.id];
    return bad(res, 503, 'Alert could not be stored; retry');
  }
  broadcast('alert', alert);
  notifyAlert(alert, cam, db.sites.find(s => s.id === e.siteId), jpeg, alert.notify).catch(() => {});
  res.json({ accepted: true });
});

// Preserve the central Events, Search and Vehicles history without continuous
// video uploads. Only analyzed observations and their small snapshots are sent.
siteEdgeApi.post('/observations', (req, res) => {
  const e = req.edge, o = req.body.observation || {}, cam = db.cameras.find(c => c.siteId === e.siteId && c.id === o.camId);
  if (!e.active || o.siteId !== e.siteId || !cam || !validId(o.id) || !validId(cam.id) ||
      !Number.isFinite(o.t) || o.t > Date.now() + 60000 || o.t < Date.now() - (siteSettings(e.siteId).analysis.retentionDays || 7) * 864e5) return bad(res, 422, 'Observation does not belong to this site or is expired');
  if (observations.items.some(x => x.id === o.id)) return res.json({ accepted: true });
  const picture = v => {
    if (typeof v !== 'string') return '';
    const bytes = Buffer.from(v, 'base64');
    if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216) return '';
    return saveFrame(cam.id, o.t, bytes);
  };
  const box = v => Array.isArray(v) && v.length === 4 ? v.map(x => Math.max(0, Math.min(1, Number(x) || 0))) : undefined;
  let record;
  try {
    const objects = (Array.isArray(o.objects) ? o.objects : []).slice(0, 100).map(x => {
      const plate = clean(x.plate, 12).toUpperCase(), shot = plausiblePlate(plate) && picture(x.plateJpeg);
      return { label: clean(x.label, 150), attributes: clean(x.attributes, 300), box: box(x.box), rules: (Array.isArray(x.rules) ? x.rules : []).filter(id => db.rules.some(r => r.siteId === e.siteId && r.id === id)),
        ...(plausiblePlate(plate) && { plate }), ...(shot && { plateShot: { frame: shot, box: box(x.plateBox) } }) };
    });
    record = { id: o.id, siteId: e.siteId, camId: cam.id, t: o.t, model: 'openai:' + e.model, frame: picture(req.body.jpeg), ms: +o.ms || 0,
      description: clean(o.description, 4000), people: Math.max(0, Math.min(1000, +o.people || 0)), vehicles: Math.max(0, Math.min(1000, +o.vehicles || 0)), objects,
      tags: (Array.isArray(o.tags) ? o.tags : []).slice(0, 20).map(x => clean(x, 100)), rules: (Array.isArray(o.rules) ? o.rules : []).filter(v => db.rules.some(r => r.siteId === e.siteId && r.id === v.id)).map(v => ({ id: v.id, matched: v.matched === true, confidence: Math.max(0, Math.min(1, +v.confidence || 0)), held: !!v.held, outside: !!v.outside })),
      tokens: Math.max(0, +o.tokens || 0), manual: !!o.manual };
    observations.items.push(record); observations.items.sort((a,b) => b.t - a.t);
    const max = siteSettings(e.siteId).analysis.maxObservations || 20000;
    let count = 0; observations.items = observations.items.filter(x => x.siteId !== e.siteId || ++count <= max);
    saveObs(); logPlates(record); broadcast('observation', record);
  } catch { return bad(res, 503, 'Observation could not be saved; retry'); }
  res.json({ accepted: true });
});

// Keep clips on the site VPS, with a copy in the existing central Alert Video
// store. Binary upload is bounded; no filenames from a remote worker are used.
siteEdgeApi.post('/clips/:id/status', (req, res) => {
  const a = db.alerts.find(x => x.siteId === req.edge.siteId && x.id === req.params.id && x.source === 'site-vps');
  if (!a) return bad(res, 404, 'Alert no longer exists');
  const { part, marks, failure } = req.body;
  if (!['short', 'extended'].includes(part)) return bad(res, 422, 'Invalid clip part');
  a.clip ||= {};
  if (failure && part === 'short' && !a.clip.file) { a.clip.status = 'failed'; a.clip.error = clean(failure, 500); }
  else if (Array.isArray(marks)) {
    const target = part === 'short' ? a.clip : a.clip.extended;
    if (target?.file) target.marks = marks.slice(0, 900).map(m => ({ s: Math.max(0, Math.min(600, +m.s || 0)), objects: (Array.isArray(m.objects) ? m.objects : []).slice(0, 100).map(o => ({ label: clean(o.label, 150), attributes: clean(o.attributes, 300), box: Array.isArray(o.box) && o.box.length === 4 ? o.box.map(x => Math.max(0, Math.min(1, +x || 0))) : undefined, rules: Array.isArray(o.rules) ? o.rules.filter(id => db.rules.some(r => r.siteId === a.siteId && r.id === id)) : [] })) }));
  }
  saveDb(); broadcast('alert-update', alertOut(a)); res.json({ accepted: true });
});

siteEdgeApi.put('/clips/:id/:part', express.raw({ type: 'video/mp4', limit: '64mb' }), (req, res) => {
  const { id, part } = req.params, e = req.edge;
  const a = db.alerts.find(x => x.siteId === e.siteId && x.id === id && x.source === 'site-vps');
  if (!a) return bad(res, 404, 'Alert no longer exists');
  if (!validId(id) || !validId(a.camId) || !['short', 'extended'].includes(part) || !Buffer.isBuffer(req.body)
    || req.body.length < 12 || req.body.toString('ascii', 4, 8) !== 'ftyp') return bad(res, 422, 'Invalid clip');
  const file = `${a.camId}/edge-${id}${part === 'extended' ? '-full' : ''}.mp4`;
  try {
    writeFileAtomic(path.join(VIDEOS_DIR, file), req.body);
    const clip = { file, seconds: Math.max(0, Math.min(600, Number(req.get('x-dfs-seconds')) || 0)) };
    a.clip = { ...a.clip, ...(part === 'short' ? { ...clip, status: 'saved' } : { extended: clip }) };
    commitDb();
  } catch { return bad(res, 503, 'Clip could not be saved; retry'); }
  broadcast('alert-update', alertOut(a));
  if (part === 'short') sendClip(a).catch(() => {});
  res.json({ accepted: true });
});
