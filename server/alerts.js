// Alert records, their snapshots and video clips (clips.js), shared by every detector (AI rules and plates in
// analyzer.js, faces in faces.js), how long an alert is kept (cleanupAlerts) and which are kept as evidence
// (heldAlerts), and the alerts as the pages get them (alertsOut).
import path from 'node:path';
import { db, saveDb, uid, audit } from './db.js';
import { siteDir, ALERT_DAYS } from './config.js';
import { writeFileAtomic } from './storage.js';
import { broadcast } from './events.js';
import { recordClip } from './clips.js';
import { noteAlert } from './track.js';

// Store a camera's frame in its site's own images folder (config.js siteDir), as <camId>/<t>.jpg (<t>-1.jpg... if
// that name is taken: nothing is overwritten), and return its path in that folder.
export function saveFrame(cam, t, jpeg) {
  const dir = siteDir(cam.siteId, 'images'), file = writeFileAtomic(path.join(dir, cam.id, `${t}.jpg`), jpeg, { unique: true });
  return path.relative(dir, file).split(path.sep).join('/');
}

// notify: channels the rule's text chose ({ browser, telegram, webhook }), else the notification settings decide.
// kind: 'rule' (an alert rule matched), 'plate' (watchlist plate) or 'face' (watchlist face).
// closeUp: { frame, box } the bank note close-up of the look (analyzer.js cashCloseUp) and where in the frame it was cut.
// track: { frame, who, frames, seconds } one person's track sheet the look's theft rule judged (analyzer.js trackSheet):
// its picture, the person's letter, and how many moments of how many seconds it shows.
// began: when the incident began, as the analyzer judges it (analyzer.js incidentStart), before t; the alert clip
// starts there (clips.js clipBefore). 0 or none: the clip starts as the clip settings say.
// check: a quiet alert to look at, the AI sure of it (from the rule's minimum confidence: below it nothing is raised; analyzer.js checkDue), but
// (unseen) sure of a person the server's own detector did not find in the frame (analyzer.js unseenBy), of cash moving
// where the server's bank note model saw no bank notes (noCashSeen: 'cash'), or of a theft whose item only the AI or
// only the server's item tracker, or neither where the tracker could not tell, saw being taken (untaken: 'item').
// local: the server decided the rule by itself, from its own detectors, with no AI call (analyzer.js localAlert); the
// alert keeps it (alert.local: the pages say so).
const UNSEEN = { cash: "the server's bank note model saw no bank notes on this camera", item: "the AI or the server's item tracker did not see an item being taken from a shelf" };
export function makeAlert({ cam, t, frame, severity, title, summary, confidence, ruleId, objects, kind = 'rule', faceId, notify, closeUp, track, began = 0, check = false, unseen = false, local = false }) {
  const alert = {
    id: uid('a_'), time: t, camId: cam.id, siteId: cam.siteId, ruleId, kind, severity, title, summary,
    confidence: Number(confidence?.toFixed?.(2) ?? confidence ?? 0), frame, objects: objects || [],
    status: 'open', verdict: null, comments: [],
    log: [{ t, msg: kind === 'face' ? 'Watchlist face recognized' : kind === 'plate' ? "Watchlist plate read by the server's plate reader (no AI call)" : UNSEEN[unseen] ? `AI flagged it to check (${UNSEEN[unseen]})` : unseen ? "AI flagged it to check (the server's person detector found no person in the picture)" : check ? 'AI flagged it to check' : local ? "Detected on the server by its own detectors (no AI call)" : 'AI detected event' }, { t: Date.now(), msg: 'Snapshot saved and alert sent' }]
  };
  if (check) alert.check = true;
  if (local) alert.local = true;
  if (unseen) alert.unseen = UNSEEN[unseen] ? unseen : true;
  if (faceId) alert.faceId = faceId;
  if (began > 0 && began < t) alert.began = began;
  if (closeUp) alert.closeUp = closeUp;
  if (track) alert.track = track;
  if (notify) alert.notify = notify; // the rule's own channels (events.js notifyAlert, browser pop-up in app.js)
  db.alerts.unshift(alert);
  // Past MAX_ALERTS the oldest go, never one kept as evidence (heldAlerts).
  if (db.alerts.length > MAX_ALERTS) { const held = heldAlerts(); let n = 0; db.alerts = db.alerts.filter(a => held.has(a.id) || ++n <= MAX_ALERTS); }
  saveDb();
  broadcast('alert', alert);
  noteAlert(cam.id, t, title); // the alert's caption in its clips (track.js)
  recordClip(alert);
  return alert;
}

const MAX_ALERTS = 5000; // alerts kept at most (those kept as evidence on top)

// ---------- a person's answer ----------
// A person's action on an alert: in its activity with their name (who). The first one is when the alert was
// answered (actedAt: Reports' response time); Resolve all is not an answer to each alert (answer false).
export function acted(a, msg, who, answer = true) {
  const t = Date.now();
  a.log.push({ t, msg, user: who });
  if (answer) a.actedAt ||= t;
}
// On it (on: someone is handling the alert, ack { by, t }, shown on every console) and the verdicts, the same from
// the Alerts page (api.js) and from Telegram's buttons (telegram.js). Either verdict resolves the alert (a resolved
// alert is in Playback, an open one in Alerts); Suspicious also keeps it as evidence (keep.auto), and Not suspicious
// releases what that kept. Each returns whether anything changed; the caller saves and tells the consoles.
// logged false: one of a batch (api.js POST /alerts/mark), whose audit line is the batch's own.
export function setAck(a, on, who) {
  if (on && !a.ack) { a.ack = { by: who, t: Date.now() }; acted(a, 'On it', who); return true; }
  if (!on && a.ack) { delete a.ack; acted(a, 'No longer on it', who); return true; }
  return false;
}
export function setVerdict(a, verdict, who, logged = true) {
  if (!['safe', 'suspicious'].includes(verdict)) return false;
  a.verdict = verdict; a.status = 'resolved';
  acted(a, `Marked ${verdict === 'safe' ? 'not suspicious' : 'suspicious'}`, who);
  if (verdict === 'suspicious' && !a.keep) { a.keep = { by: who, t: Date.now(), why: 'Marked suspicious', auto: true }; acted(a, 'Kept as evidence (marked suspicious)', who); }
  if (verdict === 'safe' && a.keep?.auto) { delete a.keep; acted(a, 'Released from evidence (marked not suspicious)', who); }
  if (logged) audit(`Alert marked ${verdict}: ${a.title}`, who);
  return true;
}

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
