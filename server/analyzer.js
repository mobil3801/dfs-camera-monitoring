// AI worker. For every camera with AI on, it follows a 1 fps frame stream, gates on motion, and every
// N seconds sends a frame plus the active rules to an OpenRouter vision model. The JSON reply becomes an
// "observation" (searchable scene description with objects) and, when a rule matches, an alert.
import fs from 'node:fs';
import path from 'node:path';
import { db, observations, saveDb, saveObs, uid } from './db.js';
import { FRAMES_DIR } from './config.js';
import { follow, latestFrame } from './stream.js';
import { chat, parseJson, hasKey } from './openrouter.js';
import { grid, motionScore } from './motion.js';
import { broadcast, notifyAlert } from './events.js';
import { writeFileAtomic } from './storage.js';
import { recordClip } from './clips.js';

const workers = new Map();   // camId -> worker state
let inFlight = 0;
const stats = { lastError: '', lastErrorAt: 0 };

const SYSTEM = `You are the AI analyst of a professional video surveillance system. You receive one still frame from a CCTV camera and report only what is visible. Be precise and conservative: never invent people, objects or events. Reply with a single JSON object and nothing else.`;

export function scheduleActive(rule, now = new Date()) {
  const s = rule.schedule || { mode: 'always' };
  if (s.mode !== 'hours') return true;
  const mins = t => { const [h, m] = String(t || '0:0').split(':').map(Number); return h * 60 + (m || 0); };
  const cur = now.getHours() * 60 + now.getMinutes(), a = mins(s.start), b = mins(s.end);
  return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
}

export function rulesFor(cam) {
  return db.rules.filter(r => r.enabled && (r.cameraIds?.length ? r.cameraIds.includes(cam.id) : true) && scheduleActive(r));
}

function buildPrompt(cam, rules, prev) {
  const site = db.sites.find(s => s.id === cam.siteId);
  const plates = db.plates.length > 0;
  return `Camera: "${cam.name}" (${cam.area || 'Inside'}) at site "${site?.name || ''}". Local time: ${new Date().toLocaleString()}.
${cam.ai?.context ? 'Operator notes about this camera: ' + cam.ai.context + '\n' : ''}${prev ? 'Previous frame description (about ' + Math.round((Date.now() - prev.t) / 1000) + ' s ago): ' + prev.description + '\n' : ''}
Return JSON with exactly these keys:
{
 "description": "1-2 sentences: the scene and any activity, mention clothing colors and actions of people",
 "people": <integer count of people visible>,
 "vehicles": <integer count of vehicles visible>,
 "objects": [{"label": "person|car|truck|motorcycle|bicycle|bag|weapon|...", "box": [x, y, w, h], "attributes": "short: colors, clothing, action${plates ? ', readable license plate text' : ''}"}],
 "tags": ["short lowercase keywords useful for search, e.g. red jacket, backpack, white suv"],
 "rules": [{"id": "<rule id>", "matched": true|false, "confidence": 0.0-1.0, "reason": "what you saw"}]
}
"box" is the object's bounding box as fractions of image width/height (0-1), top-left origin. List at most 15 objects.
${rules.length ? 'Evaluate each of these alert rules against the frame. Mark matched=true only with clear visual evidence:\n' + rules.map(r => `- id "${r.id}": ${r.prompt}`).join('\n') : 'There are no alert rules to evaluate; return "rules": [].'}`;
}

// Store a frame as <storage>/images/<camId>/<t>.jpg (<t>-1.jpg... if that name is taken: nothing is overwritten)
// and return its path relative to the images folder.
function saveFrame(camId, t, jpeg) {
  const file = writeFileAtomic(path.join(FRAMES_DIR, camId, `${t}.jpg`), jpeg, { unique: true });
  return path.relative(FRAMES_DIR, file).split(path.sep).join('/');
}

const normPlate = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function makeAlert({ cam, t, frame, severity, title, summary, confidence, ruleId, objects, kind = 'rule' }) {
  const alert = {
    id: uid('a_'), time: t, camId: cam.id, siteId: cam.siteId, ruleId, kind, severity, title, summary,
    confidence: Number(confidence?.toFixed?.(2) ?? confidence ?? 0), frame, objects: objects || [],
    status: 'open', verdict: null, comments: [],
    log: [{ t, msg: 'AI detected event' }, { t: Date.now(), msg: 'Snapshot saved and alert sent' }]
  };
  db.alerts.unshift(alert);
  if (db.alerts.length > 5000) db.alerts.length = 5000;
  saveDb();
  broadcast('alert', alert);
  recordClip(alert); // video clip of the alert (clips.js)
  return alert;
}

export async function analyze(cam, jpeg, { manual = false } = {}) {
  const rules = rulesFor(cam);
  const w = workers.get(cam.id);
  const prev = w?.lastObs || observations.items.find(o => o.camId === cam.id);
  const t = Date.now();
  const started = Date.now();
  const { text, usage, model } = await chat({
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: buildPrompt(cam, rules, prev) }],
    images: [jpeg], json: true
  });
  let r;
  try { r = parseJson(text); } catch { r = { description: String(text).slice(0, 400), people: 0, vehicles: 0, objects: [], tags: [], rules: [] }; }
  const frame = saveFrame(cam.id, t, jpeg);
  const objects = (Array.isArray(r.objects) ? r.objects : []).slice(0, 20).map(o => ({
    label: String(o.label || 'object').toLowerCase(), attributes: String(o.attributes || ''),
    box: Array.isArray(o.box) && o.box.length === 4 && o.box.every(n => typeof n === 'number') ? o.box.map(n => Math.max(0, Math.min(1, n > 1 ? n / 1000 : n))) : null
  }));
  const obs = {
    id: uid('o_'), t, camId: cam.id, siteId: cam.siteId, frame, model, ms: Date.now() - started, manual,
    description: String(r.description || ''), people: Number(r.people) || 0, vehicles: Number(r.vehicles) || 0,
    objects, tags: (Array.isArray(r.tags) ? r.tags : []).map(x => String(x).toLowerCase()).slice(0, 20),
    tokens: usage?.total_tokens || 0
  };
  observations.items.unshift(obs);
  const max = db.settings.analysis.maxObservations || 20000;
  if (observations.items.length > max) observations.items.length = max;
  saveObs();
  if (w) w.lastObs = obs;
  broadcast('observation', obs);

  // Rule matches -> alerts (with per-rule, per-camera cooldown).
  const alerts = [];
  const site = db.sites.find(s => s.id === cam.siteId);
  for (const m of Array.isArray(r.rules) ? r.rules : []) {
    const rule = rules.find(x => x.id === m.id);
    if (!rule || !m.matched || (Number(m.confidence) || 0) < (rule.minConfidence ?? 0.6)) continue;
    const last = db.alerts.find(a => a.ruleId === rule.id && a.camId === cam.id);
    if (last && t - last.time < (rule.cooldownSec ?? 180) * 1000) continue;
    const a = makeAlert({ cam, t, frame, severity: rule.severity, title: rule.name, summary: String(m.reason || obs.description), confidence: Number(m.confidence) || 0, ruleId: rule.id, objects });
    alerts.push(a);
    notifyAlert(a, cam, site, jpeg);
  }
  // License plate watchlist.
  if (db.plates.length) for (const o of objects) {
    const seen = normPlate(o.attributes);
    const hit = seen && db.plates.find(p => normPlate(p.plate).length >= 4 && seen.includes(normPlate(p.plate)));
    if (!hit) continue;
    const last = db.alerts.find(a => a.kind === 'plate' && a.camId === cam.id && a.title.includes(hit.plate));
    if (last && t - last.time < 600e3) continue;
    const a = makeAlert({ cam, t, frame, severity: 'critical', title: `Watchlist plate ${hit.plate}`, summary: `${o.label}: ${o.attributes}${hit.note ? ' · ' + hit.note : ''}`, confidence: 0.8, ruleId: null, objects, kind: 'plate' });
    alerts.push(a); notifyAlert(a, cam, site, jpeg);
  }
  return { observation: obs, alerts };
}

// Manual "Analyze now" from the UI.
export async function analyzeNow(cam) {
  const jpeg = await latestFrame(cam, { width: db.settings.analysis.frameWidth || 768 });
  return analyze(cam, jpeg, { manual: true });
}

function onFrame(cam, w, jpeg) {
  const a = db.settings.analysis;
  try {
    const g = grid(jpeg);
    w.motion = Math.max(w.motion, motionScore(w.grid, g));
    w.grid = g;
  } catch { w.motion = 100; }
  w.lastFrameAt = Date.now();
  const interval = (cam.ai?.intervalSec || a.defaultIntervalSec || 20) * 1000;
  const now = Date.now();
  if (w.busy || now - w.lastRun < interval || inFlight >= (a.maxConcurrent || 2) || !hasKey()) return;
  const heartbeatDue = now - w.lastRun >= (a.heartbeatSec || 300) * 1000;
  if (a.motionGate && w.motion < (a.motionThreshold ?? 4) && !heartbeatDue) { w.skipped++; return; }
  w.busy = true; inFlight++; w.lastRun = now; w.motion = 0;
  analyze(cam, jpeg)
    .then(() => { w.error = ''; w.runs++; })
    .catch(e => { w.error = e.message; stats.lastError = `${cam.name}: ${e.message}`; stats.lastErrorAt = Date.now(); console.warn('[ai]', cam.name, e.message); })
    .finally(() => { w.busy = false; inFlight--; });
}

// Start/stop workers so they match the current settings. Called on a timer and after changes.
export function reconcile() {
  const on = db.settings.analysis.enabled && hasKey();
  const want = new Set(on ? db.cameras.filter(c => c.enabled !== false && c.ai?.enabled).map(c => c.id) : []);
  for (const [id, w] of workers) if (!want.has(id)) { w.unsub(); workers.delete(id); }
  for (const id of want) if (!workers.has(id)) {
    const w = { lastRun: 0, busy: false, motion: 100, grid: null, runs: 0, skipped: 0, error: '', status: 'starting', lastObs: null, lastFrameAt: 0 };
    w.unsub = follow(id, 'ai', 0, jpeg => { const cam = db.cameras.find(c => c.id === id); if (cam) onFrame(cam, w, jpeg); }, s => { w.status = s.status; if (s.error) w.streamError = s.error; });
    workers.set(id, w);
  }
}

export function aiStatus() {
  return {
    enabled: db.settings.analysis.enabled, hasKey: hasKey(), inFlight, lastError: stats.lastError, lastErrorAt: stats.lastErrorAt,
    cameras: Object.fromEntries([...workers].map(([id, w]) => [id, { status: w.status, runs: w.runs, skipped: w.skipped, error: w.error || (w.status === 'error' ? w.streamError : ''), lastRun: w.lastRun, busy: w.busy }]))
  };
}

// Delete old frames/observations, keeping frames that alerts point to.
export function cleanup() {
  const days = db.settings.analysis.retentionDays || 7, cutoff = Date.now() - days * 864e5;
  const keep = new Set(db.alerts.map(a => a.frame));
  observations.items = observations.items.filter(o => o.t >= cutoff || keep.has(o.frame));
  saveObs();
  if (!fs.existsSync(FRAMES_DIR)) return;
  for (const dir of fs.readdirSync(FRAMES_DIR)) {
    const full = path.join(FRAMES_DIR, dir);
    for (const f of fs.readdirSync(full)) {
      const t = parseInt(f, 10);
      if (t < cutoff && !keep.has(`${dir}/${f}`)) fs.rmSync(path.join(full, f), { force: true });
    }
  }
}

export function startAnalyzer() {
  reconcile();
  setInterval(reconcile, 5000);
  setInterval(cleanup, 3600e3);
  setTimeout(cleanup, 60e3);
}
