// Everything of a site goes with it: its settings, AI usage counters, alert rules and watchlist plates, and everything
// recorded for it. Run when a site is deleted (api.js) and at startup (for data left by
// sites deleted before this existed): every record whose site no longer exists goes, with its files: alerts (frame,
// clip), cases, AI observations (frame; the Vehicles page reads its plates from them), face sightings (crop; faces.js
// forgetSites) and, for its cameras that are gone too, their recording on this PC and leftover frame folder.
// The audit log stays.
import fs from 'node:fs';
import path from 'node:path';
import { db, observations, saveDb, saveObs } from './db.js';
import { FRAMES_DIR, VIDEOS_DIR } from './config.js'; // live: they follow a storage move, so read them at call time
import { forgetSites } from './faces.js';
import { removeRecordings } from './recorder.js';

const rm = (dir, rel) => { if (rel) fs.rmSync(path.join(dir, rel), { force: true }); };

export function purgeGoneSites() {
  const sites = new Set(db.sites.map(s => s.id)), gone = id => !!id && !sites.has(id), cams = new Set();
  const take = list => list.filter(x => { if (!gone(x.siteId)) return true; if (x.camId) cams.add(x.camId); return false; });
  const alerts = db.alerts.length, cases = db.cases.length, obs = observations.items.length;
  for (const a of db.alerts) if (gone(a.siteId)) { rm(FRAMES_DIR, a.frame); if (a.clip?.file) rm(VIDEOS_DIR, a.clip.file); }
  for (const o of observations.items) if (gone(o.siteId)) rm(FRAMES_DIR, o.frame);
  db.alerts = take(db.alerts); db.cases = take(db.cases); observations.items = take(observations.items);
  const owned = db.rules.length + db.plates.length + Object.keys(db.siteSettings).length + Object.keys(db.siteUsage).length;
  db.rules = db.rules.filter(r => !gone(r.siteId)); db.plates = db.plates.filter(p => !gone(p.siteId));
  for (const box of [db.siteSettings, db.siteUsage]) for (const id of Object.keys(box)) if (gone(id)) delete box[id];
  const n = { alerts: alerts - db.alerts.length, cases: cases - db.cases.length, observations: obs - observations.items.length, faces: forgetSites(gone) };
  for (const id of cams) if (!db.cameras.some(c => c.id === id)) {
    removeRecordings(id);
    fs.rmSync(path.join(FRAMES_DIR, id), { recursive: true, force: true });
  }
  if (n.alerts || n.cases || owned !== db.rules.length + db.plates.length + Object.keys(db.siteSettings).length + Object.keys(db.siteUsage).length) saveDb();
  if (n.observations) saveObs();
  return n;
}
