// Everything of a site goes with it: its settings, AI usage counters, alert rules and watchlist plates, and everything
// recorded for it. Run when a site is deleted (api.js) and at startup (for data left by
// sites deleted before this existed): every record whose site no longer exists goes, with its files: alerts (frame,
// clip), cases, AI observations (frame), the plate log's entries (frame and close-up; the Vehicles page), POS
// transactions (pos.js), face sightings (crop; faces.js forgetSites) and, for its cameras that are gone too, their
// leftover frame folder.
// The audit log stays.
import path from 'node:path';
import { db, observations, vehicleLog, posLog, saveDb, saveObs, saveVehicles, savePos } from './db.js';
import { FRAMES_DIR, VIDEOS_DIR } from './config.js'; // live: they follow a storage move, so read them at call time
import { forgetSites } from './faces.js';
import { clipFiles } from './clips.js';
import { removeStored } from './storage.js';

const rm = (dir, rel) => { if (rel) removeStored(path.join(dir, rel)); };

export function purgeGoneSites() {
  const sites = new Set(db.sites.map(s => s.id)), gone = id => !!id && !sites.has(id), cams = new Set();
  const take = list => list.filter(x => { if (!gone(x.siteId)) return true; if (x.camId) cams.add(x.camId); return false; });
  const alerts = db.alerts.length, cases = db.cases.length, obs = observations.items.length, visits = vehicleLog.visits.length, txs = posLog.items.length;
  for (const a of db.alerts) if (gone(a.siteId)) { rm(FRAMES_DIR, a.frame); rm(FRAMES_DIR, a.closeUp?.frame); for (const f of clipFiles(a.clip)) rm(VIDEOS_DIR, f); }
  for (const o of observations.items) if (gone(o.siteId)) rm(FRAMES_DIR, o.frame);
  for (const v of vehicleLog.visits) if (gone(v.siteId)) { rm(FRAMES_DIR, v.frame); rm(FRAMES_DIR, v.shot?.frame); }
  db.alerts = take(db.alerts); db.cases = take(db.cases); observations.items = take(observations.items); vehicleLog.visits = take(vehicleLog.visits); posLog.items = take(posLog.items);
  const owned = db.rules.length + db.plates.length + Object.keys(db.siteSettings).length + Object.keys(db.siteUsage).length;
  db.rules = db.rules.filter(r => !gone(r.siteId)); db.plates = db.plates.filter(p => !gone(p.siteId));
  for (const box of [db.siteSettings, db.siteUsage]) for (const id of Object.keys(box)) if (gone(id)) delete box[id];
  const n = { alerts: alerts - db.alerts.length, cases: cases - db.cases.length, observations: obs - observations.items.length, plates: visits - vehicleLog.visits.length, pos: txs - posLog.items.length, faces: forgetSites(gone) };
  for (const id of cams) if (!db.cameras.some(c => c.id === id)) removeStored(path.join(FRAMES_DIR, id), { recursive: true });
  if (n.alerts || n.cases || owned !== db.rules.length + db.plates.length + Object.keys(db.siteSettings).length + Object.keys(db.siteUsage).length) saveDb();
  if (n.observations) saveObs();
  if (n.plates) saveVehicles();
  if (n.pos) savePos();
  return n;
}
