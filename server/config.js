// Paths and process-level settings. Everything a user can change at runtime lives in the DB settings instead.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';
import { ZONE } from '../public/js/time.js';

// The whole project runs on New York time (public/js/time.js). This makes it the zone of this process and of the
// programs it starts (ffmpeg, go2rtc), whatever the machine's own clock is set to.
process.env.TZ = ZONE;

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The version this process runs: read once at start, so code pulled later does not change it until a restart.
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
// Fingerprint of the code this process started with (package.json, server/, public/). The server sends it to every
// browser when its event stream connects (events.js); a page that sees it change loads the new version (app.js).
export const BUILD = (() => {
  const h = crypto.createHash('sha1');
  for (const dir of ['server', 'public']) for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true }).sort()) {
    const p = path.join(ROOT, dir, f);
    if (fs.statSync(p).isFile()) h.update(f).update(fs.readFileSync(p));
  }
  return h.update(fs.readFileSync(path.join(ROOT, 'package.json'))).digest('hex').slice(0, 12);
})();
// The app's own folder: the start lock, go2rtc files and app.log. It also holds storage.json, which says where the storage folder is.
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
export const STORAGE_POINTER = path.join(DATA_DIR, 'storage.json');

// The storage folder (Settings > Local storage, storage.js) holds everything the app records. key -> [folder, label,
// what is in it]. Only storage.js and the setter below build paths from it.
// Every site has a folder of its own in sites/ (owner, 2026-12-21: "automatically create a dedicated storage folder
// for each site and store all site-specific data, recordings, snapshots, detections, and alerts separately"): what a
// site records is in its folder and nowhere else, so sites that share a server never share a file. database/ holds
// only what belongs to the whole server.
export const STORAGE_LAYOUT = {
  database: ['database', 'Server database', 'What belongs to the whole server: user accounts and roles, the list of sites and site servers, the server settings and the audit log (db.json)'],
  sites: ['sites', 'Sites', 'One folder per site (sites/<site id>/), with everything of that site and nothing of another: see the sites below'],
  models: ['models', 'AI models', 'Face recognition and person check models, downloaded on first use'],
  logs: ['logs', 'Logs', 'Server log, one file per day (server-YYYY-MM-DD.log)']
};
// A site's folder, sites/<site id>/: key -> [folder, label, what is in it].
export const SITE_LAYOUT = {
  database: ['database', 'Database', 'The site\'s cameras, recorders, alert rules, alerts, cases, watchlist plates and settings (db.json), AI observations (observations.json), plates seen (vehicles.json), people and face sightings (faces.json), POS transactions (pos.json)'],
  images: ['images', 'Alert and AI images', 'Snapshots of AI-analyzed frames and alerts, plate close-ups (<camera>/<time>.jpg) and face crops (faces/<person>/)'],
  videos: ['videos', 'Alert videos', 'The video clips of each alert (<camera>/<time>.mp4, extended video <time>-full.mp4), see Alert video clips below']
};

// The storage folder: storage.json's choice, else DATA_DIR. These are live bindings: storage.js moves the storage
// at runtime with setStorageDir, so read them when a file is written, never copy them into a module-level constant.
export const readStoragePointer = () => {
  try { const d = JSON.parse(fs.readFileSync(STORAGE_POINTER, 'utf8')).dir; return d ? path.resolve(d) : DATA_DIR; } catch { return DATA_DIR; }
};
export let STORAGE_DIR, DB_DIR, SITES_DIR, MODELS_DIR, LOGS_DIR;
export function setStorageDir(dir) {
  STORAGE_DIR = path.resolve(dir || DATA_DIR);
  const sub = k => path.join(STORAGE_DIR, STORAGE_LAYOUT[k][0]);
  DB_DIR = sub('database');
  SITES_DIR = sub('sites');
  MODELS_DIR = sub('models');
  LOGS_DIR = sub('logs');
}
setStorageDir(readStoragePointer());
// The one place that says where a site's files are. siteDir(siteId): the site's folder; with a kind (a key of
// SITE_LAYOUT), that folder in it. A site's id is the folder's name: it never changes and no two sites share one,
// while a site's name can change and need not be one a folder may have. Something that names no site (a record
// from before records carried their site) is kept apart in sites/_none, never in a site's folder.
const SITE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const siteDir = (siteId, kind = '') => path.join(SITES_DIR, SITE_ID.test(String(siteId ?? '')) ? String(siteId) : '_none', kind ? SITE_LAYOUT[kind][0] : '');
// A stored picture (kind 'images', served under /frames) or clip ('videos', under /clips) of a site. Records keep
// the path inside that folder (<camera>/<time>.jpg, faces/<person>/<time>.jpg), and their site says which folder.
export const storedPath = (siteId, kind, rel) => path.join(siteDir(siteId, kind), rel);

// Blocks the thread for ms milliseconds (sync retries, waiting for Windows to release a file).
export const pauseSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const PUBLIC_DIR = path.join(ROOT, 'public');
export const PORT = Number(process.env.PORT) || 8080;
// The one ffmpeg every module runs (stream.js, clips.js, relay.js): FFMPEG_PATH when set, else the ffmpeg-static
// package's own binary. The Dockerfile sets it to Debian's ffmpeg: the static Linux build crashes when it looks up
// a hostname (statically linked glibc), so a camera addressed by name never connected there.
export const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic;
export const HOST = process.env.HOST || '0.0.0.0';
// A site server (README "Site servers"): this same app holding one site on a server of its own, started with HUB_KEY,
// the key it shares with the console that installed it. It has no user accounts and no pages: every request carries
// the console's signed word of who asks (hub.js, auth.js authOf). TLS_CERT and TLS_KEY name the certificate it
// answers https with (index.js); the console accepts that certificate alone (servers.js).
export const HUB_KEY = process.env.HUB_KEY || '';
export const SITE_SERVER = !!HUB_KEY;
export const TLS_FILES = process.env.TLS_CERT && process.env.TLS_KEY ? { cert: process.env.TLS_CERT, key: process.env.TLS_KEY } : null;
export const APP_NAME = 'DFS Camera Monitoring';
// CLIP_DAYS=30 (set in the Dockerfile for a rented server): alert clips are kept exactly this many days, whatever
// the setting says. 0 = not locked, Settings > Local storage > Keep clips decides.
export const CLIP_DAYS_LOCK = Math.max(0, Math.round(Number(process.env.CLIP_DAYS)) || 0);
// An alert clip runs at least this many seconds past the alert's frame (clips.js clipPlan), so the setting "Seconds
// before the alert" is at most the clip's length less this (db.js, api.js).
export const CLIP_AFTER_SEC = 5;
// Days an alert is kept, counted from its time: after them it is deleted with its snapshot and video, whatever its
// status (alerts.js cleanupAlerts). A clip is never kept longer than its alert, and Playback's longest period is this.
export const ALERT_DAYS = 31;
// Days a plate's visit stays on the Vehicles page (vehicles.json, analyzer.js logPlates), counted from its last
// sighting: after them it is deleted with its pictures (cleanup), whatever the AI's own retention (owner, 2026-12-15).
export const PLATE_DAYS = 30;
// Days a face sighting is kept (faces.json, faces.js cleanup), counted from its end: after them it is deleted with its
// picture, whoever it is of, and an unknown person goes with their last sighting (owner, 2026-12-18).
export const FACE_DAYS = 30;

// Severity order shared by the analyzer, notifier and API filters.
export const SEVERITIES = ['info', 'warning', 'critical'];
export const sevRank = s => Math.max(0, SEVERITIES.indexOf(s));
