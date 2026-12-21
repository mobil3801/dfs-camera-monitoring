// Everything of a site goes with it: its settings, AI usage counters, alert rules and watchlist plates, and everything
// recorded for it. Run when a site is deleted (api.js), when a site has gone to a server of its own (site-move.js) and
// at startup (for data left by sites deleted before this existed): every record whose site no longer exists, or runs
// on its own server now, goes, with its files: its recorders and cameras, alerts (frame,
// clip), cases, AI observations (frame), the plate log's entries (frame and close-up; the Vehicles page), POS
// transactions (pos.js), face sightings (crop; faces.js forgetSites) and, for its cameras that are gone too, their
// leftover picture and video folders.
// The audit log stays.
import path from 'node:path';
import { db, observations, vehicleLog, posLog, faceDb, saveDb, saveObs, saveVehicles, savePos } from './db.js';
import { FRAMES_DIR, VIDEOS_DIR } from './config.js'; // live: they follow a storage move, so read them at call time
import { forgetSites } from './faces.js';
import { clipFiles } from './clips.js';
import { removeStored } from './storage.js';
import { restartCamera } from './stream.js';

// A stored file's place: kind 'images' (under /frames) or 'videos' (under /clips), and its path in that folder.
export const storedPath = (kind, rel) => path.join(kind === 'videos' ? VIDEOS_DIR : FRAMES_DIR, rel);
// The stored files of the records of the sites `of` picks, each once: [[kind, path], ...]. The one list of what a
// site's records keep on disk: deleting a site removes them, moving it to its own server copies them (site-move.js).
export function recordFiles(of) {
  const out = new Map(), add = (kind, rel) => { if (rel) out.set(`${kind}/${rel}`, [kind, rel]); };
  for (const a of db.alerts) if (of(a.siteId)) { add('images', a.frame); add('images', a.closeUp?.frame); for (const f of clipFiles(a.clip)) add('videos', f); }
  for (const o of observations.items) if (of(o.siteId)) add('images', o.frame);
  for (const v of vehicleLog.visits) if (of(v.siteId)) { add('images', v.frame); add('images', v.shot?.frame); }
  for (const p of faceDb.people) if (of(p.siteId)) { add('images', p.cover); for (const s of p.sightings) add('images', s.thumb); }
  return [...out.values()];
}

export function purgeGoneSites() {
  // Gone: deleted, or on a server of its own, which then holds everything of it.
  const sites = new Set(db.sites.filter(s => !s.serverId).map(s => s.id)), gone = id => !!id && !sites.has(id), cams = new Set();
  const take = list => list.filter(x => { if (!gone(x.siteId)) return true; if (x.camId) cams.add(x.camId); return false; });
  const alerts = db.alerts.length, cases = db.cases.length, obs = observations.items.length, visits = vehicleLog.visits.length, txs = posLog.items.length, devices = db.cameras.length + db.recorders.length;
  for (const [kind, rel] of recordFiles(gone)) removeStored(storedPath(kind, rel));
  // Their cameras' streams end, and nothing keeps the cameras' own records (the person check's: analyzer.js trustOf).
  for (const c of db.cameras) if (gone(c.siteId)) { cams.add(c.id); restartCamera(c.id); delete db.checks[c.id]; }
  db.cameras = db.cameras.filter(c => !gone(c.siteId)); db.recorders = db.recorders.filter(r => !gone(r.siteId));
  db.alerts = take(db.alerts); db.cases = take(db.cases); observations.items = take(observations.items); vehicleLog.visits = take(vehicleLog.visits); posLog.items = take(posLog.items);
  const boxes = [db.siteSettings, db.siteUsage, db.modelChecks, db.shadow ||= {}], held = () => db.rules.length + db.plates.length + boxes.reduce((n, b) => n + Object.keys(b).length, 0);
  const owned = held();
  db.rules = db.rules.filter(r => !gone(r.siteId)); db.plates = db.plates.filter(p => !gone(p.siteId));
  for (const box of boxes) for (const id of Object.keys(box)) if (gone(id)) delete box[id];
  const n = { alerts: alerts - db.alerts.length, cases: cases - db.cases.length, observations: obs - observations.items.length, plates: visits - vehicleLog.visits.length, pos: txs - posLog.items.length, faces: forgetSites(gone) };
  for (const id of cams) if (!db.cameras.some(c => c.id === id)) for (const dir of [FRAMES_DIR, VIDEOS_DIR]) removeStored(path.join(dir, id), { recursive: true });
  if (n.alerts || n.cases || owned !== held() || devices !== db.cameras.length + db.recorders.length) saveDb();
  if (n.observations) saveObs();
  if (n.plates) saveVehicles();
  if (n.pos) savePos();
  return n;
}
