// Alert records, their snapshots and video clips (clips.js), shared by every detector (AI rules and plates in
// analyzer.js, faces in faces.js), and how long an alert is kept (cleanupAlerts).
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
  if (db.alerts.length > 5000) db.alerts.length = 5000;
  saveDb();
  broadcast('alert', alert);
  recordClip(alert);
  return alert;
}

// At the start and hourly: alerts older than ALERT_DAYS go, open or resolved. Their files follow in the sweeps that
// delete what no alert points to: the snapshot in analyzer.js cleanup, the videos in clips.js cleanupClips.
// Returns how many alerts went.
export function cleanupAlerts() {
  const cut = Date.now() - ALERT_DAYS * 864e5, kept = db.alerts.filter(a => a.time >= cut), n = db.alerts.length - kept.length;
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
