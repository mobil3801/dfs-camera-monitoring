// Everything of a site goes with it: its settings, AI usage counters, alert rules and watchlist plates, and everything
// recorded for it. Run when a site is deleted (api.js), when a site has gone to a server of its own (site-move.js) and
// at startup (for data left by sites deleted before this existed): every record whose site no longer exists, or runs
// on its own server now, goes, with its files: its recorders and cameras, alerts (frame,
// clip), cases, AI observations (frame), the plate log's entries (frame and close-up; the Vehicles page), POS
// transactions (pos.js), face sightings (crop; faces.js forgetSites) and, last, the site's own folder with whatever
// is left in it (config.js siteDir: its data files, and pictures no record pointed to).
// The audit log stays.
import path from 'node:path';
import { db, observations, vehicleLog, posLog, faceDb, saveDb, saveObs, saveVehicles, savePos, flushAll } from './db.js';
import { siteDir, storedPath } from './config.js';
import { forgetSites } from './faces.js';
import { clipFiles } from './clips.js';
import { removeStored } from './storage.js';
import { restartCamera } from './stream.js';

// The stored files of the records of the sites `of` picks, each once: [[kind, path, siteId], ...] (kind 'images' or
// 'videos', the path in that folder of the site: config.js storedPath). The one list of what a site's records keep
// on disk: deleting a site removes them, moving it to its own server copies them (site-move.js).
export function recordFiles(of) {
  const out = new Map(), add = (x, kind, rel) => { if (rel) out.set(`${x.siteId}/${kind}/${rel}`, [kind, rel, x.siteId]); };
  for (const a of db.alerts) if (of(a.siteId)) { add(a, 'images', a.frame); add(a, 'images', a.closeUp?.frame); for (const f of clipFiles(a.clip)) add(a, 'videos', f); }
  for (const o of observations.items) if (of(o.siteId)) add(o, 'images', o.frame);
  for (const v of vehicleLog.visits) if (of(v.siteId)) { add(v, 'images', v.frame); add(v, 'images', v.shot?.frame); }
  for (const p of faceDb.people) if (of(p.siteId)) { add(p, 'images', p.cover); for (const s of p.sightings) add(p, 'images', s.thumb); }
  return [...out.values()];
}

// also: sites known to be gone now (the one just deleted or handed over), whose folders go even when no record of
// theirs was left. Folders are removed only for sites this run saw go: a folder in sites/ that names no site and
// has no record here (a database restored without it, or lost) is never touched.
export function purgeGoneSites(also = []) {
  // Gone: deleted, or on a server of its own, which then holds everything of it.
  const sites = new Set(db.sites.filter(s => !s.serverId).map(s => s.id)), gone = id => !!id && !sites.has(id), went = new Set(also.filter(gone));
  const take = list => list.filter(x => { if (!gone(x.siteId)) return true; went.add(x.siteId); return false; });
  for (const p of faceDb.people) if (gone(p.siteId)) went.add(p.siteId);
  const alerts = db.alerts.length, cases = db.cases.length, obs = observations.items.length, visits = vehicleLog.visits.length, txs = posLog.items.length, devices = db.cameras.length + db.recorders.length;
  for (const [kind, rel, siteId] of recordFiles(gone)) removeStored(storedPath(siteId, kind, rel));
  // Their cameras' streams end, and nothing keeps the cameras' own records (the person check's: analyzer.js trustOf).
  for (const c of db.cameras) if (gone(c.siteId)) { restartCamera(c.id); delete db.checks[c.id]; }
  db.cameras = take(db.cameras); db.recorders = take(db.recorders);
  db.alerts = take(db.alerts); db.cases = take(db.cases); observations.items = take(observations.items); vehicleLog.visits = take(vehicleLog.visits); posLog.items = take(posLog.items);
  const boxes = [db.siteSettings, db.siteUsage, db.modelChecks, db.shadow ||= {}], held = () => db.rules.length + db.plates.length + boxes.reduce((n, b) => n + Object.keys(b).length, 0);
  const owned = held();
  db.rules = take(db.rules); db.plates = take(db.plates);
  for (const box of boxes) for (const id of Object.keys(box)) if (gone(id)) { went.add(id); delete box[id]; }
  if (faceDb.seqs) for (const id of Object.keys(faceDb.seqs)) if (gone(id)) delete faceDb.seqs[id];
  const n = { alerts: alerts - db.alerts.length, cases: cases - db.cases.length, observations: obs - observations.items.length, plates: visits - vehicleLog.visits.length, pos: txs - posLog.items.length, faces: forgetSites(gone) };
  // The site's own folder, whole: nothing of another site is in it. (An id that is no folder name has none.) The
  // stores are written first, without the site: a save that was on its way to its folder is overtaken, so none
  // lands there after the folder went.
  if (went.size) flushAll();
  for (const id of went) { const dir = siteDir(id); if (path.basename(dir) === id) removeStored(dir, { recursive: true }); }
  if (n.alerts || n.cases || owned !== held() || devices !== db.cameras.length + db.recorders.length) saveDb();
  if (n.observations) saveObs();
  if (n.plates) saveVehicles();
  if (n.pos) savePos();
  return n;
}
