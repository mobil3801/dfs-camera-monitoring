// Local storage: the one place that decides where the app's files go and how they are written.
// - The storage folder (Settings > Local storage) holds everything the app records: a folder per site in sites/,
//   with everything of that site, and beside it what belongs to the whole server (STORAGE_LAYOUT and SITE_LAYOUT in
//   config.js). data/storage.json remembers the choice across restarts; without it the storage folder is DATA_DIR
//   itself. moveLegacyFiles takes what was stored before sites had their own folders into them, and moveSiteFiles
//   a site's files into another site's.
// - writeFileAtomic is how every file is saved: a temporary file, flushed to disk, then renamed into place, so a
//   crash or power cut leaves the old file or the new one, never half of one. unique:true never replaces a file.
//   writeFileAtomicAsync does the same for the large files written while the server runs (the data files, alert
//   clips) without holding up its one thread while the disk works.
// - loadJson reads a JSON store and falls back to its .bak copy when the file is damaged; a damaged file is kept
//   aside, never overwritten.
// - moveStorage copies everything to a new folder, checks each file, switches over without a restart, and only
//   then (if asked) removes the old copies.
// - startLogging copies the server's console output to logs/server-YYYY-MM-DD.log.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import util from 'node:util';
import crypto from 'node:crypto';
import {
  ROOT, DATA_DIR, STORAGE_LAYOUT, SITE_LAYOUT, STORAGE_POINTER, readStoragePointer, setStorageDir, pauseSync,
  STORAGE_DIR, DB_DIR, LOGS_DIR, siteDir
} from './config.js';
import { processName } from './instance.js';
import { dayOf, addDays, stamp, fileStamp } from '../public/js/time.js';

const WIN = process.platform === 'win32';
const LOG_DAYS = 30;
const OWNER = '.owner.json';                 // { pid } of the server using a storage folder
const DB_FILES = ['db.json', 'observations.json', 'vehicles.json', 'faces.json']; // as they lay in data/ before the storage folder had subfolders (migrateLegacy)
const folderOf = k => STORAGE_LAYOUT[k][0];
// Where the pictures and clips of every site lay together until 2026-12-21, one folder per camera (and
// images/faces/<person>): the storage folder's images/ and videos/ (moveLegacyFiles).
const LEGACY = ['images', 'videos'];
// The folders of a storage folder that hold data files (the stores write them from memory: db.js): the server's
// own and each site's; and those files, with their .bak copies.
function dataDirs(dir) {
  const sites = path.join(dir, folderOf('sites')), out = [path.join(dir, folderOf('database'))];
  try { for (const d of fs.readdirSync(sites, { withFileTypes: true })) if (d.isDirectory()) out.push(path.join(sites, d.name, SITE_LAYOUT.database[0])); } catch { /* no site has a folder yet */ }
  return out;
}
const dataFiles = dir => dataDirs(dir).flatMap(d => { try { return fs.readdirSync(d).filter(f => /\.json(\.bak)?$/.test(f)).map(f => path.join(d, f)); } catch { return []; } });
const fmtBytes = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' KB';

// ---------- paths ----------
const norm = p => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
const samePath = (a, b) => norm(a) === norm(b);
// Is a strictly inside b?
const isInside = (a, b) => { const r = path.relative(norm(b), norm(a)); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };

// ---------- safe writes ----------
// Windows refuses a rename for a moment while an antivirus or indexer has the file open: retry.
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      pauseSync(50 * (i + 1));
    }
  }
}

// file-1.jpg, file-2.jpg... the first name not taken yet.
function freeName(file) {
  if (!fs.existsSync(file)) return file;
  const { dir, name, ext } = path.parse(file);
  for (let i = 1; ; i++) { const f = path.join(dir, `${name}-${i}${ext}`); if (!fs.existsSync(f)) return f; }
}

// A temporary name next to file (its folder is created), for a file another program writes, such as ffmpeg.
export function tempPath(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
}

// A finished, flushed temporary file takes its place as file. unique: keep an existing file and use the next free
// name. backup: the replaced version is kept as file.bak. Returns the path written. Only names change here, so it
// takes no time worth counting.
function place(tmp, file, { unique = false, backup = false } = {}) {
  const target = unique ? freeName(file) : file;
  if (backup && fs.existsSync(target)) renameRetry(target, target + '.bak');
  renameRetry(tmp, target);
  return target;
}
// Put a finished temporary file in place as file: flushed to disk, then renamed (place). The temporary file is
// removed on failure. Returns the path written.
function commitTemp(tmp, file, opts = {}) {
  try {
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return place(tmp, file, opts);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}
// The same without holding up the server's one thread while the disk works: a flush of tens of megabytes (a data
// file, an alert clip) takes the disk from a tenth of a second to a second, and nothing else runs in that time when
// it is waited for on that thread (seen on the VPS, 2026-12-21: the thread held up 0.4 to 1.6 s at a time).
// current: asked once the file is flushed; false = a newer version was written meanwhile, so this one is dropped
// (resolves null).
export async function commitTempAsync(tmp, file, { current, ...opts } = {}) {
  try {
    const fh = await fsp.open(tmp, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    if (current && !current()) { await fsp.rm(tmp, { force: true }); return null; }
    return place(tmp, file, opts);
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
}

// Save data to file atomically (see commitTemp for unique and backup). Returns the path written.
export function writeFileAtomic(file, data, opts = {}) {
  const tmp = tempPath(file);
  try { fs.writeFileSync(tmp, data, { flag: 'wx' }); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return commitTemp(tmp, file, opts);
}
// The same without holding up the server's thread (commitTempAsync). data: a string, a Buffer, or the text piece by
// piece (an async iterable of strings: db.js writes a long list of records that way).
export async function writeFileAtomicAsync(file, data, opts = {}) {
  const tmp = tempPath(file);
  try { await fsp.writeFile(tmp, data, { flag: 'wx' }); } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
  return commitTempAsync(tmp, file, opts);
}

// Remove a stored file (recursive: a folder with everything in it) that is no longer needed. It never throws: the
// sweeps that call it run from timers, where an error would stop the server, and a file that could not go (in use,
// no permission) is tried again by the next sweep. A failure is logged once per path. Returns whether it is gone.
const stuck = new Set();
export function removeStored(file, { recursive = false } = {}) {
  try { fs.rmSync(file, { force: true, recursive }); stuck.delete(file); return true; }
  catch (e) {
    if (!stuck.has(file)) { if (stuck.size > 1000) stuck.clear(); stuck.add(file); console.warn(`[storage] Could not remove ${file}: ${e.code || e.message}`); }
    return false;
  }
}

// A JSON store's content, from file or else its .bak copy; null when neither exists (first run). A damaged file
// is renamed to file.corrupt-<time> so it is never overwritten, and a file that cannot be read stops the start.
export function loadJson(file) {
  for (const f of [file, file + '.bak']) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw new Error(`${f} cannot be read (${e.code || e.message}). The app stops so it does not save over it.`); }
    try {
      const v = JSON.parse(text);
      if (f !== file) console.warn(`${file} was missing or damaged: restored from its backup ${path.basename(f)}.`);
      return v;
    } catch {
      const keep = `${f}.corrupt-${Date.now()}`;
      renameRetry(f, keep);
      console.error(`${f} is damaged and was kept as ${path.basename(keep)}.`);
    }
  }
  return null;
}

// ---------- start ----------
// Data from before the storage folder had subfolders (data/db.json, data/frames...) is moved into them.
function migrateLegacy() {
  if (!samePath(STORAGE_DIR, DATA_DIR)) return;
  const moves = [...DB_FILES.map(f => [f, path.join(DB_DIR, f)]), ['frames', path.join(STORAGE_DIR, LEGACY[0])]];
  for (const [name, to] of moves) {
    const from = path.join(DATA_DIR, name);
    if (!fs.existsSync(from)) continue;
    if (fs.existsSync(to)) { console.warn(`Old ${from} left in place: ${to} already exists.`); continue; }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    renameRetry(from, to);
    console.log(`Storage: moved ${name} to ${path.relative(DATA_DIR, to)}`);
  }
}

const ensureLayout = dir => { for (const k of Object.keys(STORAGE_LAYOUT)) fs.mkdirSync(path.join(dir, folderOf(k)), { recursive: true }); };
const readOwner = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, OWNER), 'utf8')); } catch { return null; } };
const writeOwner = dir => writeFileAtomic(path.join(dir, OWNER), JSON.stringify({ pid: process.pid, at: Date.now() }));
// Another running copy of the app records itself in the folder: its PID still belongs to a node process.
const ownedByOther = dir => { const o = readOwner(dir); return !!o?.pid && o.pid !== process.pid && /node/i.test(processName(o.pid)); };

// Run once by db.js before it loads the stores.
export function initStorage() {
  if (!samePath(STORAGE_DIR, DATA_DIR) && !fs.existsSync(path.join(DB_DIR, 'db.json')) && !fs.existsSync(STORAGE_DIR))
    throw new Error(`The storage folder ${STORAGE_DIR} (Settings > Local storage) is not there. Connect the drive it is on, or delete ${STORAGE_POINTER} to use the default folder ${DATA_DIR}.`);
  migrateLegacy();
  ensureLayout(STORAGE_DIR);
  // A data file's write that the last run did not finish (the server ended while the disk was still working: an
  // unfinished copy of up to tens of megabytes): nothing reads it, and no other copy of the app runs on this folder.
  for (const d of dataDirs(STORAGE_DIR)) try { for (const f of fs.readdirSync(d)) if (f.endsWith('.tmp')) fs.rmSync(path.join(d, f), { force: true }); } catch { /* nothing to clear */ }
  writeOwner(STORAGE_DIR);
  process.on('exit', () => { if (readOwner(STORAGE_DIR)?.pid === process.pid) fs.rmSync(path.join(STORAGE_DIR, OWNER), { force: true }); });
}

// ---------- a site's own folder ----------
// Everything in a folder goes into another (which may exist): a folder whole when the other has none of that name,
// else what is in it; a file never over one that is there. The emptied folder is removed. Only names change (both
// are in the storage folder), so it takes no time worth counting. Returns how many files or folders could not go.
export function moveFolder(from, to) {
  let entries; try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch { return 0; } // nothing stored there
  let left = 0;
  if (!fs.existsSync(to)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try { renameRetry(from, to); return 0; } catch { /* in use as a whole: what is in it, one by one */ }
  }
  fs.mkdirSync(to, { recursive: true });
  for (const e of entries) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) left += moveFolder(a, b);
    else if (fs.existsSync(b)) { left++; console.warn(`[storage] ${a} left in place: ${b} already exists.`); }
    else try { renameRetry(a, b); } catch (err) { left++; console.warn(`[storage] ${a} could not be moved to ${b}: ${err.code || err.message}`); }
  }
  try { fs.rmdirSync(from); } catch { /* something stayed */ }
  return left;
}
// One site moved into another (api.js): its stored pictures and clips become the other site's.
export function moveSiteFiles(fromId, toId) {
  for (const kind of LEGACY) moveFolder(siteDir(fromId, kind), siteDir(toId, kind));
}
// What was stored before every site had its own folder goes into them (run by db.js at every start, once its
// stores are read; it does nothing when nothing is left there). sites(): { cam, person }, each id -> the site its
// records name. A camera's or person's folder that no record names a site for stays where it is: nothing is
// deleted here.
export function moveLegacyFiles(sites) {
  const old = LEGACY.map(k => path.join(STORAGE_DIR, k)).filter(d => fs.existsSync(d));
  if (!old.length) return;
  const { cam, person } = sites(), list = d => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; } };
  let moved = 0, left = 0;
  const take = (from, siteId, kind, rel) => { if (siteId && !moveFolder(from, path.join(siteDir(siteId, kind), rel))) moved++; else left++; };
  for (const kind of LEGACY) {
    const dir = path.join(STORAGE_DIR, kind);
    for (const name of list(dir)) {
      if (kind === 'images' && name === 'faces') { for (const id of list(path.join(dir, name))) take(path.join(dir, name, id), person(id), kind, path.join(name, id)); try { fs.rmdirSync(path.join(dir, name)); } catch { /* some stayed */ } }
      else take(path.join(dir, name), cam(name), kind, name);
    }
    try { fs.rmdirSync(dir); } catch { /* some stayed */ }
  }
  if (moved || left) console.log(`Storage: every site has its own folder now (${path.join(STORAGE_DIR, folderOf('sites'))}): the pictures and clips of ${moved} cameras and people moved into their site's${left ? `; ${left} folders that no camera, person or record of this database names stay in ${old.join(' and ')}` : ''}.`);
}
// The folders in sites/ that belong to no site of this server (ids: its sites'): left by a database that was
// restored without them, or lost. Nothing reads or removes them.
export function strayFolders(ids) {
  try { return fs.readdirSync(path.join(STORAGE_DIR, folderOf('sites')), { withFileTypes: true }).filter(d => d.isDirectory() && !ids.includes(d.name)).map(d => d.name); } catch { return []; }
}

// ---------- logs ----------
// One file per New York day; each line starts with its New York time ('2026-12-14T09:05:33-05:00').
function logLine(level, args) {
  const now = Date.now();
  try { fs.appendFileSync(path.join(LOGS_DIR, `server-${dayOf(now)}.log`), `${stamp(now)} ${level} ${util.format(...args)}\n`); } catch { /* a log line is never worth a crash */ }
}
function pruneLogs() {
  const cutoff = addDays(dayOf(), -LOG_DAYS);
  try { for (const f of fs.readdirSync(LOGS_DIR)) { const d = /^server-(\d{4}-\d\d-\d\d)\.log$/.exec(f)?.[1]; if (d && d < cutoff) fs.rmSync(path.join(LOGS_DIR, f), { force: true }); } } catch { /* none yet */ }
}
// Console output also goes to the storage folder's logs, kept LOG_DAYS days.
export function startLogging() {
  for (const [m, level] of [['log', 'INFO'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
    const orig = console[m].bind(console);
    console[m] = (...a) => { orig(...a); logLine(level, a); };
  }
  process.on('uncaughtExceptionMonitor', e => logLine('FATAL', [e]));
  pruneLogs();
  setInterval(pruneLogs, 864e5).unref();
}

// ---------- usage ----------
// Every file under dir: [{ rel, size }], rel relative to base. Temporary and partial files are left out.
async function walk(dir, base = dir, out = []) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, out);
    else if (e.isFile() && !/\.(tmp|part)$/.test(e.name)) {
      try { out.push({ rel: path.relative(base, full), size: (await fsp.stat(full)).size }); } catch { /* deleted meanwhile */ }
    }
  }
  return out;
}
// Free and total bytes of the disk a folder is on (null when it cannot be read). Also the System tab's (metrics.js).
export function disk(dir) {
  try { const s = fs.statfsSync(dir); return { free: s.bavail * s.bsize, size: s.blocks * s.bsize }; } catch { return { free: null, size: null }; }
}

// ---------- moving ----------
let job = null; // the last move: { state: copying | switching | done | failed, from, to, ... }
const running = () => job && ['copying', 'switching'].includes(job.state);
const publicJob = () => job && { ...job, created: undefined, replaced: undefined, copiedText: fmtBytes(job.copied || 0), totalText: fmtBytes(job.total || 0) };

// Can the storage move to dir? { ok, dir, problem, existing: holds this app's data, occupied: has files in a
// storage subfolder, free, need }
export async function checkTarget(input) {
  const raw = String(input || '').trim();
  const no = problem => ({ ok: false, problem });
  if (!raw || !path.isAbsolute(raw)) return no(`Enter a full folder path, for example ${WIN ? 'D:\\DFS Camera Data' : '/srv/dfs-camera-data'}.`);
  const dir = path.resolve(raw);
  if (samePath(dir, STORAGE_DIR)) return no('This is already the storage folder. Type another folder or use Browse.');
  if (isInside(dir, STORAGE_DIR)) return no('Choose a folder outside the current storage folder.');
  const up = path.relative(norm(dir), norm(STORAGE_DIR)).split(path.sep)[0];
  if (isInside(STORAGE_DIR, dir) && Object.values(STORAGE_LAYOUT).some(([f]) => f.toLowerCase() === up.toLowerCase()))
    return no(`The current storage folder is that folder's "${up}" subfolder. Choose another folder.`);
  if (!samePath(dir, DATA_DIR) && (isInside(dir, ROOT) || isInside(dir, DATA_DIR)))
    return no(`Choose a folder outside the app folder ${ROOT} (a new version of the app replaces it), or the default folder ${DATA_DIR}.`);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return no(`The folder cannot be created: ${e.code === 'ENOENT' ? 'that drive or folder is not there' : e.message}.`); }
  try {
    const f = writeFileAtomic(path.join(dir, '.dfs-write-test'), 'ok');
    const back = fs.readFileSync(f, 'utf8'); fs.rmSync(f, { force: true });
    if (back !== 'ok') throw new Error('the test file read back wrong');
  } catch (e) { return no(`This folder cannot be written to (${e.code || e.message}). Choose another folder or give the app's Windows user write access.`); }
  if (ownedByOther(dir)) return no('Another running copy of the app uses that folder. Choose another folder.');
  const existing = fs.existsSync(path.join(dir, folderOf('database'), 'db.json'));
  const occupied = existing || Object.values(STORAGE_LAYOUT).some(([f]) => { try { return fs.readdirSync(path.join(dir, f)).length > 0; } catch { return false; } });
  const need = (await walk(STORAGE_DIR)).reduce((s, f) => s + f.size, 0);
  const { free } = disk(dir);
  if (free != null && free < need * 1.05 + 200e6) return no(`Not enough free space there: the data needs ${fmtBytes(need)} and ${fmtBytes(free)} is free.`);
  return { ok: true, dir, existing, occupied, free, need };
}

// Files to move: every storage subfolder except the data files, the server's and each site's (the stores are
// written from memory at the switch).
async function filesToCopy(from) {
  const out = [];
  for (const k of Object.keys(STORAGE_LAYOUT)) {
    if (k === 'database') continue;
    for (const f of await walk(path.join(from, folderOf(k)))) if (!(k === 'sites' && f.rel.split(path.sep)[1] === SITE_LAYOUT.database[0])) out.push({ rel: path.join(folderOf(k), f.rel), size: f.size });
  }
  return out;
}

// Copy one file, never over an existing one: to a .part file, size checked, then renamed. false when the source
// was deleted meanwhile (retention clean-up), which is not an error.
async function copyOne(from, to, rel, created) {
  const src = path.join(from, rel), dst = path.join(to, rel), part = `${dst}.${process.pid}.part`;
  if (fs.existsSync(dst)) return true; // already copied (catch-up pass)
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  try { await fsp.copyFile(src, part, fs.constants.COPYFILE_EXCL); } catch (e) {
    await fsp.rm(part, { force: true });
    if (e.code === 'ENOENT' && !fs.existsSync(src)) return false;
    throw new Error(`Copying ${rel} failed: ${e.code || e.message}`);
  }
  const [a, b] = await Promise.all([fsp.stat(src).catch(() => null), fsp.stat(part)]);
  if (a && a.size !== b.size) { await fsp.rm(part, { force: true }); throw new Error(`Copying ${rel} failed: the copy has a different size`); }
  if (fs.existsSync(dst)) { await fsp.rm(part, { force: true }); throw new Error(`${dst} appeared while copying; nothing is overwritten`); }
  renameRetry(part, dst);
  created.push(dst);
  return true;
}

// The target's own storage subfolders are kept aside in replaced-<time>/ (mode 'replace'), never deleted.
function setAside(dir) {
  const aside = path.join(dir, `replaced-${fileStamp()}`), moved = [];
  for (const [f] of Object.values(STORAGE_LAYOUT)) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue;
    fs.mkdirSync(aside, { recursive: true });
    renameRetry(p, path.join(aside, f)); moved.push([path.join(aside, f), p]);
  }
  return moved;
}

function writePointer(dir) {
  writeFileAtomic(STORAGE_POINTER, JSON.stringify({ dir: samePath(dir, DATA_DIR) ? '' : dir, changedAt: Date.now() }, null, 1));
}

// Start moving the storage to dir. mode, for a folder that already has storage subfolders with files:
//   'use'     it holds this app's data: switch to that data at the next restart (nothing is copied);
//   'replace' keep its subfolders aside in replaced-<time>/ and copy the current data in.
// keepOld: false removes the old copies once everything is copied and checked. flush(strict) writes the stores.
// Returns the job at once; storageStatus().job follows it.
export async function moveStorage({ dir, mode = '', keepOld = true }, flush) {
  if (running()) throw new Error('Storage is already being moved.');
  const c = await checkTarget(dir);
  if (!c.ok) throw new Error(c.problem);
  if (c.occupied && !['use', 'replace'].includes(mode)) throw new Error('That folder already has storage folders with files. Choose whether to use or replace them.');
  if (mode === 'use' && !c.existing) throw new Error('That folder has no data of this app to use.');
  if (mode === 'use') {
    writePointer(c.dir);
    job = { state: 'done', from: STORAGE_DIR, to: c.dir, restart: true, finishedAt: Date.now() };
    console.log(`Storage: ${c.dir} is used after the next restart.`);
    return publicJob();
  }
  job = { state: 'copying', from: STORAGE_DIR, to: c.dir, keepOld, total: 0, copied: 0, files: 0, done: 0, startedAt: Date.now(), created: [], replaced: [] };
  runMove(job, c.occupied, flush).catch(e => {
    if (job.switched) return Object.assign(job, { state: 'done', finishedAt: Date.now(), created: [], warning: e.message });
    for (const f of job.created) fs.rmSync(f, { force: true });
    for (const [aside, back] of job.replaced) { try { renameRetry(aside, back); } catch { /* left in replaced-... */ } }
    Object.assign(job, { state: 'failed', error: e.message, finishedAt: Date.now() });
    console.error(`Storage move to ${job.to} failed: ${e.message}. The storage stays in ${job.from}.`);
  });
  return publicJob();
}

async function runMove(j, occupied, flush) {
  const { from, to } = j;
  console.log(`Storage: moving ${from} -> ${to}`);
  if (occupied) j.replaced = setAside(to);
  const files = await filesToCopy(from);
  j.files = files.length; j.total = files.reduce((s, f) => s + f.size, 0);
  for (const f of files) { await copyOne(from, to, f.rel, j.created); j.done++; j.copied += f.size; }

  // Switch: files saved during the copy are copied too, then the stores are written to the new folder and
  // storage.json points there. Nothing else runs meanwhile, so no file lands in the old folder after this.
  j.state = 'switching';
  for (const f of await filesToCopy(from)) if (!fs.existsSync(path.join(to, f.rel))) await copyOne(from, to, f.rel, j.created);
  flush(true);
  setStorageDir(to);
  try {
    ensureLayout(to);
    flush(true);
    for (const f of dataFiles(to)) if (f.endsWith('.json')) JSON.parse(fs.readFileSync(f, 'utf8'));
    writeOwner(to);
    writePointer(to); // last: until here a restart still uses the old folder
  } catch (e) {
    for (const f of [...dataFiles(to), path.join(to, OWNER)]) fs.rmSync(f, { force: true });
    setStorageDir(from); flush(false); throw new Error(`switching failed (${e.message})`); }
  j.switched = true; // from here on the new folder is live: a later error never removes its files
  fs.rmSync(path.join(from, OWNER), { force: true });
  console.log(`Storage: now in ${to} (${j.files} files, ${fmtBytes(j.total)} copied)`);

  if (!j.keepOld) try {
    // Only files whose copy is there with the same size are removed; the old database files too (just written new).
    let removed = 0;
    for (const f of await filesToCopy(from)) {
      try { const a = fs.statSync(path.join(from, f.rel)), b = fs.statSync(path.join(to, f.rel)); if (a.size === b.size) { fs.rmSync(path.join(from, f.rel)); removed++; } } catch { /* kept */ }
    }
    for (const f of dataFiles(from)) fs.rmSync(f, { force: true });
    for (const [f] of Object.values(STORAGE_LAYOUT)) removeEmptyDirs(path.join(from, f));
    j.removed = removed;
  } catch (e) { console.error(`Storage: removing the old copies in ${from} stopped: ${e.message}. They can be deleted by hand.`); }
  Object.assign(j, { state: 'done', finishedAt: Date.now(), created: [] });
}

function removeEmptyDirs(dir) {
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) if (e.isDirectory()) removeEmptyDirs(path.join(dir, e.name));
  try { fs.rmdirSync(dir); } catch { /* not empty */ }
}

// ---------- views ----------
// Settings > Local storage: where everything is, how much it takes, and the last move. sites: the server's sites;
// each has a row of its own, its folder (a folder in sites/ of no site here too: strayFolders).
export async function storageStatus(sites = []) {
  const folders = [], sum = files => files.reduce((s, f) => s + f.size, 0);
  const row = async (key, name, label, desc) => { const files = await walk(path.join(STORAGE_DIR, name)), bytes = sum(files); folders.push({ key, name, label, desc, path: path.join(STORAGE_DIR, name), files: files.length, bytes, sizeText: fmtBytes(bytes) }); return files; };
  for (const [key, [name, label, desc]] of Object.entries(STORAGE_LAYOUT)) {
    if (key !== 'sites') { await row(key, name, label, desc); continue; }
    const here = sites.filter(x => !x.serverId);
    for (const id of [...here.map(x => x.id), ...strayFolders(here.map(x => x.id))]) {
      const site = here.find(x => x.id === id), files = await row(`site:${id}`, path.join(name, id), site ? site.name : 'No site of this server', '');
      folders.at(-1).desc = site ? `Everything ${site.name} records, and nothing of another site. ${Object.values(SITE_LAYOUT).map(([f, l, d]) => `${l} (${f}/, ${fmtBytes(sum(files.filter(x => x.rel.split(path.sep)[0] === f)))}): ${d}`).join('. ')}`
        : 'A folder left by a site that is not in this database (the database was restored without it, or lost). Nothing uses it and nothing deletes it.';
    }
  }
  const pointed = readStoragePointer(), total = folders.reduce((s, f) => s + f.bytes, 0), d = disk(STORAGE_DIR);
  return {
    dir: STORAGE_DIR, defaultDir: DATA_DIR, isDefault: samePath(STORAGE_DIR, DATA_DIR),
    pending: samePath(pointed, STORAGE_DIR) ? '' : pointed, folders, total, totalText: fmtBytes(total),
    freeText: d.free == null ? '' : fmtBytes(d.free), diskText: d.size == null ? '' : fmtBytes(d.size), job: publicJob()
  };
}

const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', 'windows', 'programdata', '$windows.~bt', 'recovery', 'node_modules']);
// The folder picker: subfolders of p on the server (drives when p is empty on Windows).
export async function browse(p) {
  if (!p) {
    if (WIN) {
      const drives = [];
      for (let c = 65; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; try { await fsp.access(d); drives.push({ name: d, path: d }); } catch { /* none */ } }
      return { path: '', parent: null, dirs: drives };
    }
    p = '/';
  }
  const dir = path.resolve(String(p));
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { throw new Error(`${dir} cannot be opened (${e.code || e.message}).`); }
  const dirs = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name.toLowerCase()))
    .map(e => ({ name: e.name, path: path.join(dir, e.name) })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 500);
  const up = path.dirname(dir);
  return { path: dir, parent: up === dir ? (WIN ? '' : null) : up, dirs };
}
