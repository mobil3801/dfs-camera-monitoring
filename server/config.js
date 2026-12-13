// Paths and process-level settings. Everything a user can change at runtime lives in the DB settings instead.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The app's own folder: the start lock, go2rtc, tunnel and update files, and app.log, which the installer's tasks
// and scripts look for here. It also holds storage.json, which says where the storage folder is.
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
export const STORAGE_POINTER = path.join(DATA_DIR, 'storage.json');

// The storage folder (Settings > Local storage, storage.js) holds everything the app records, one subfolder per
// kind. key -> [folder, label, what is in it]. Only storage.js and the setter below build paths from it.
export const STORAGE_LAYOUT = {
  database: ['database', 'Database', 'Settings, cameras, alerts, cases and audit log (db.json), AI observations (observations.json), face recognition (faces.json)'],
  images: ['images', 'Alert and AI images', 'Snapshots of AI-analyzed frames and alerts (<camera>/<time>.jpg) and face crops (faces/)'],
  videos: ['videos', 'Alert videos', 'A video clip of each alert (<camera>/<time>.mp4), see Alert video clips below'],
  recordings: ['recordings', 'Recordings', 'Around-the-clock recording of cameras without DVR/NVR playback (<camera>/<time>.ts), for Playback'],
  models: ['models', 'AI models', 'Face recognition models, downloaded on first use'],
  logs: ['logs', 'Logs', 'Server log, one file per day (server-YYYY-MM-DD.log)']
};

// The storage folder: storage.json's choice, else DATA_DIR. These are live bindings: storage.js moves the storage
// at runtime with setStorageDir, so read them when a file is written, never copy them into a module-level constant.
export const readStoragePointer = () => {
  try { const d = JSON.parse(fs.readFileSync(STORAGE_POINTER, 'utf8')).dir; return d ? path.resolve(d) : DATA_DIR; } catch { return DATA_DIR; }
};
export let STORAGE_DIR, DB_DIR, FRAMES_DIR, FACES_DIR, MODELS_DIR, LOGS_DIR, VIDEOS_DIR, RECORDINGS_DIR;
export function setStorageDir(dir) {
  STORAGE_DIR = path.resolve(dir || DATA_DIR);
  const sub = k => path.join(STORAGE_DIR, STORAGE_LAYOUT[k][0]);
  DB_DIR = sub('database');
  FRAMES_DIR = sub('images');              // served under /frames; alerts and observations keep paths relative to it
  FACES_DIR = path.join(FRAMES_DIR, 'faces'); // face crops: faces/<personId>/<t>.jpg (faces.js)
  MODELS_DIR = sub('models');
  LOGS_DIR = sub('logs');
  VIDEOS_DIR = sub('videos');
  RECORDINGS_DIR = sub('recordings');
}
setStorageDir(readStoragePointer());

// Blocks the thread for ms milliseconds (sync retries, waiting for Windows to release a file).
export const pauseSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const PUBLIC_DIR = path.join(ROOT, 'public');
export const PORT = Number(process.env.PORT) || 8080;
export const HOST = process.env.HOST || '0.0.0.0';
export const APP_NAME = 'DFS Camera Monitoring';
// RECORDING=off (set in the Dockerfile for a rented server): around-the-clock recording never runs, whatever the
// setting says. Such a server saves alert clips only; Playback's Recorder mode plays from the DVR/NVR.
export const RECORDING_ALLOWED = process.env.RECORDING !== 'off';
// CLIP_DAYS=30 (set in the Dockerfile for a rented server): alert clips are kept exactly this many days, whatever
// the setting says. 0 = not locked, Settings > Local storage > Keep clips decides.
export const CLIP_DAYS_LOCK = Math.max(0, Math.round(Number(process.env.CLIP_DAYS)) || 0);

// Severity order shared by the analyzer, notifier and API filters.
export const SEVERITIES = ['info', 'warning', 'critical'];
export const sevRank = s => Math.max(0, SEVERITIES.indexOf(s));
