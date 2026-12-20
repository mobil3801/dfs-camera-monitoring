// Alert records, their snapshots and video clips (clips.js), shared by every detector (AI rules and plates in
// analyzer.js, faces in faces.js), how long an alert is kept (cleanupAlerts) and which are kept as evidence
// (heldAlerts), and the alerts as the pages get them (alertsOut).
import path from 'node:path';
import { db, saveDb, uid } from './db.js';
import { FRAMES_DIR, ALERT_DAYS } from './config.js';
import { writeFileAtomic } from './storage.js';
import { broadcast } from './events.js';
import { recordClip } from './clips.js';

// Store a frame as <storage>/images/<camId>/<t>.jpg (<t>-1.jpg... if that name is taken: nothing is overwritten)
// and return its path relative to the images folder.
export function saveFrame(camId, t, jpeg) {
  const file = writeFileAtomic(path.join(FRAMES_DIR, camId, `${t}.jpg`), jpeg, { unique: true });
  return path.relative(FRAMES_DIR, file).split(path.sep).join('/');
}

// notify: channels the rule's text chose ({ browser, telegram, webhook }), else the notification settings decide.
// kind: 'rule' (an alert rule matched), 'plate' (watchlist plate) or 'face' (watchlist face).
// closeUp: { frame, box } the bank note close-up of the look (analyzer.js cashCloseUp) and where in the frame it was cut.
// began: when the incident began, as the analyzer judges it (analyzer.js incidentStart), before t; the alert clip
// starts there (clips.js clipBefore). 0 or none: the clip starts as the clip settings say.
export function makeAlert({ cam, t, frame, severity, title, summary, confidence, ruleId, objects, kind = 'rule', faceId, notify, closeUp, began = 0 }) {
  const alert = {
    id: uid('a_'), time: t, camId: cam.id, siteId: cam.siteId, ruleId, kind, severity, title, summary,
    confidence: Number(confidence?.toFixed?.(2) ?? confidence ?? 0), frame, objects: objects || [],
    status: 'open', verdict: null, comments: [],
    log: [{ t, msg: kind === 'face' ? 'Watchlist face recognized' : 'AI detected event' }, { t: Date.now(), msg: 'Snapshot saved and alert sent' }]
  };
  if (faceId) alert.faceId = faceId;
  if (began > 0 && began < t) alert.began = began;
  if (closeUp) alert.closeUp = closeUp;
  if (notify) alert.notify = notify; // the rule's own channels (events.js notifyAlert, browser pop-up in app.js)
  db.alerts.unshift(alert);
  // Past MAX_ALERTS the oldest go, never one kept as evidence (heldAlerts).
  if (db.alerts.length > MAX_ALERTS) { const held = heldAlerts(); let n = 0; db.alerts = db.alerts.filter(a => held.has(a.id) || ++n <= MAX_ALERTS); }
  saveDb();
  broadcast('alert', alert);
  recordClip(alert);
  return alert;
}

const MAX_ALERTS = 5000; // alerts kept at most (those kept as evidence on top)

// ---------- evidence ----------
// An alert is kept as evidence while it is marked Keep (alert.keep: { by, t, why }: by hand, or when it was marked
// suspicious: api.js) or a case holds it (case.alertIds, the one place a case names its alerts). Such an alert stays
// past ALERT_DAYS and the MAX_ALERTS cap, and so do its snapshot, its close-up (analyzer.js cleanup keeps every
// alert's frames) and its video clips (clips.js cleanupClips), until it is released and no case holds it.
// caseMap: the cases that hold each alert ({ id, title } each), by alert id.
function caseMap() {
  const m = new Map();
  for (const c of db.cases) for (const id of c.alertIds || []) (m.get(id) || m.set(id, []).get(id)).push({ id: c.id, title: c.title });
  return m;
}
export function heldAlerts() {
  const m = caseMap();
  return new Set(db.alerts.filter(a => a.keep || m.has(a.id)).map(a => a.id));
}
// Alerts as the pages get them: each with cases, the cases that hold it ([{ id, title }], [] for none).
export function alertsOut(list) {
  const m = caseMap();
  return list.map(a => ({ ...a, cases: m.get(a.id) || [] }));
}
export const alertOut = a => alertsOut([a])[0];

// At the start and hourly: alerts older than ALERT_DAYS go, open or resolved, unless they are kept as evidence
// (heldAlerts). Their files follow in the sweeps that delete what no alert points to: the snapshot in analyzer.js
// cleanup, the videos in clips.js cleanupClips. Returns how many alerts went.
export function cleanupAlerts() {
  const cut = Date.now() - ALERT_DAYS * 864e5, held = heldAlerts(), kept = db.alerts.filter(a => a.time >= cut || held.has(a.id)), n = db.alerts.length - kept.length;
  if (!n) return 0;
  db.alerts = kept;
  saveDb();
  console.log(`[alerts] Deleted ${n} alert${n === 1 ? '' : 's'} older than ${ALERT_DAYS} days.`);
  return n;
}
export function startAlerts() {
  cleanupAlerts();
  setInterval(cleanupAlerts, 3600e3).unref();
}
