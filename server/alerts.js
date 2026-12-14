// Alert records, their snapshots and video clips (clips.js), shared by every detector (AI rules and plates in
// analyzer.js, faces in faces.js).
import path from 'node:path';
import { db, saveDb, uid } from './db.js';
import { FRAMES_DIR } from './config.js';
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
// review: why nobody confirmed this alert (analyzer.js: the second look failed, or agreed without being sure enough);
// the screens mark it "Needs review".
export function makeAlert({ cam, t, frame, severity, title, summary, confidence, ruleId, objects, kind = 'rule', faceId, notify, review }) {
  const alert = {
    id: uid('a_'), time: t, camId: cam.id, siteId: cam.siteId, ruleId, kind, severity, title, summary,
    confidence: Number(confidence?.toFixed?.(2) ?? confidence ?? 0), frame, objects: objects || [],
    status: 'open', verdict: null, comments: [],
    log: [{ t, msg: kind === 'face' ? 'Watchlist face recognized' : 'AI detected event' }, { t: Date.now(), msg: 'Snapshot saved and alert sent' }]
  };
  if (faceId) alert.faceId = faceId;
  if (review) { alert.review = review; alert.log.push({ t: Date.now(), msg: `Needs review: ${review}` }); }
  if (notify) alert.notify = notify; // the rule's own channels (events.js notifyAlert, browser pop-up in app.js)
  db.alerts.unshift(alert);
  if (db.alerts.length > 5000) db.alerts.length = 5000;
  saveDb();
  broadcast('alert', alert);
  recordClip(alert);
  return alert;
}
