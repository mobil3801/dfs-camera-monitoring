// Automatic updates from GitHub Releases, for every PC set up by the store PC installer, wherever it is.
// Each PC pulls: the running app asks GitHub every few minutes whether a new release is out (watchReleases) and then
// starts the "DFS Camera Update" task (setup-windows.ps1), which runs scripts/update.js; the task also runs at 03:00
// and after logon, and Settings > Updates can ask for a check or an update now. A release (scripts/release.js) has an update package
// (zip of APP_FILES) and manifest.json signed with the publisher's ECDSA P-384 key; only a package whose signature
// matches server/release-key.pub.pem (shipped with the app) and whose SHA-256 matches the manifest is installed.
// Applying: stop the app, move the current code to data/update/previous, put the new code in place, npm install if
// the packages changed, start the app and wait for it to answer. If any step fails, the previous code goes back
// (rollback) and that version is skipped until a newer one is released. data/ (settings, cameras) is never touched.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, DATA_DIR, PORT, pauseSync } from './config.js';
import { APP_FILES, unzip } from './installer.js';

const PKG_FILE = path.join(ROOT, 'package.json');
const KEY_FILE = path.join(ROOT, 'server', 'release-key.pub.pem');
const DIR = path.join(DATA_DIR, 'update');
const CONFIG = path.join(DATA_DIR, 'update.json');         // { auto } set in Settings > Updates
const STATUS = path.join(DATA_DIR, 'update-status.json');  // last check / update, shown in Settings > Updates
const REQUEST = path.join(DATA_DIR, 'update-request.json'); // { action: 'check' | 'apply' } from Settings
// GitHub's API, or a mirror/mock with the same release routes (UPDATE_API_URL).
const API = (process.env.UPDATE_API_URL || 'https://api.github.com').replace(/\/+$/, '');
export const APP_TASK = 'DFS Camera Monitoring';
export const UPDATE_TASK = 'DFS Camera Update';

const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1)); };

export const currentVersion = () => readJson(PKG_FILE, {}).version || '0.0.0';
// Where releases are published: package.json "updates.repo" (owner/name, a public repository: no token needed).
export const releaseRepo = () => readJson(PKG_FILE, {}).updates?.repo || '';
export const loadConfig = () => ({ auto: true, ...readJson(CONFIG, {}) });
export const readStatus = () => readJson(STATUS, {});
export const writeStatus = patch => { const s = { ...readStatus(), ...patch, current: currentVersion() }; writeJson(STATUS, s); return s; };

// "1.2.10" > "1.2.9". Returns >0 when a is newer.
export function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}
export const validVersion = v => /^\d+\.\d+\.\d+$/.test(String(v));

// The exact text the publisher signs; the manifest carries it field by field.
export const signedText = m => `dfs-camera-update\n${m.version}\n${m.file}\n${m.size}\n${m.sha256}`;
export function verifyManifest(m, publicKeyPem = fs.readFileSync(KEY_FILE, 'utf8')) {
  if (!m || !validVersion(m.version) || !/^[\w.-]+\.zip$/.test(m.file || '') || !/^[0-9a-f]{64}$/.test(m.sha256 || '')) return false;
  try { return crypto.verify('sha384', Buffer.from(signedText(m)), publicKeyPem, Buffer.from(m.sig || '', 'base64')); } catch { return false; }
}

// Settings > Updates: install new versions automatically (default) or only report them.
export function saveConfig({ auto }) { writeJson(CONFIG, { auto: !!auto }); return publicConfig(); }
export const publicConfig = () => ({ auto: loadConfig().auto, repo: releaseRepo() });

const apiHeaders = (accept = 'application/vnd.github+json') => ({ Accept: accept, 'User-Agent': 'dfs-camera-monitoring', 'X-GitHub-Api-Version': '2022-11-28' });
const repoOk = repo => /^[\w.-]+\/[\w.-]+$/.test(repo);
async function github(url, accept) {
  const headers = apiHeaders(accept);
  let r;
  try { r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(120000) }); }
  catch (e) { throw new Error(`GitHub cannot be reached (${e.cause?.code || e.message}). Check this PC's internet connection.`); }
  if (r.ok) return r;
  const repo = releaseRepo();
  if (r.status === 404) throw new Error(`No release found in github.com/${repo} (it must be public). Publish one with "npm run release".`);
  if (r.status === 403 || r.status === 429) throw new Error('GitHub is rate-limiting this PC. It tries again at the next check.');
  throw new Error(`GitHub answered HTTP ${r.status}.`);
}

// Latest release, with its manifest verified. Throws a plain-language Error.
export async function latestRelease() {
  const repo = releaseRepo();
  if (!repoOk(repo)) throw new Error('No releases repository is set (package.json "updates.repo").');
  const rel = await (await github(`${API}/repos/${repo}/releases/latest`)).json();
  const asset = name => rel.assets?.find(a => a.name === name);
  const ma = asset('manifest.json');
  if (!ma) throw new Error(`Release ${rel.tag_name} has no manifest.json. Publish releases with "npm run release".`);
  const manifest = await (await github(ma.url, 'application/octet-stream')).json();
  if (!verifyManifest(manifest)) throw new Error(`Release ${rel.tag_name} is not signed with this app's release key, so it is not installed.`);
  const za = asset(manifest.file);
  if (!za) throw new Error(`Release ${rel.tag_name} is missing ${manifest.file}.`);
  return { manifest, assetUrl: za.url, notes: rel.body || '', url: rel.html_url };
}

// Check only (Settings, scheduled run with auto-update off): records what is available.
export async function check() {
  try {
    const { manifest, url, notes } = await latestRelease();
    // A version that already failed here is not offered again; its rollback explanation stays visible.
    const failed = manifest.version === readStatus().badVersion;
    const available = cmpVersion(manifest.version, currentVersion()) > 0 && !failed;
    return writeStatus({ checkedAt: Date.now(), latest: manifest.version, available, releaseUrl: url, notes: notes.slice(0, 2000), ...(failed ? {} : { error: '' }) });
  } catch (e) { return writeStatus({ checkedAt: Date.now(), error: e.message }); }
}

// ---------- applying (scripts/update.js, run by the update task with administrator rights) ----------
const win = process.platform === 'win32';
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 600000, ...opts });
export const taskExists = name => win && run('schtasks', ['/Query', '/TN', name]).status === 0;

function stopApp() {
  run('schtasks', ['/End', '/TN', APP_TASK]);
  const lock = path.join(DATA_DIR, 'server.pid');
  const pid = Number(readJson(lock, {}).pid);
  if (pid) run('taskkill', ['/T', '/F', '/PID', String(pid)]); // the server and its ffmpeg/go2rtc children
  fs.rmSync(lock, { force: true }); // a forced kill skips the server's own cleanup (server/instance.js)
  pauseSync(2000); // let Windows release the files
}
function startApp() { if (run('schtasks', ['/Run', '/TN', APP_TASK]).status !== 0) throw new Error('The app task could not be started.'); }
async function appAnswers(seconds = 90) {
  for (let i = 0; i < seconds; i += 2) {
    await new Promise(r => setTimeout(r, 2000));
    try { if ((await fetch(`http://127.0.0.1:${PORT}/api/session`, { signal: AbortSignal.timeout(2000) })).ok) return true; } catch { /* starting */ }
  }
  return false;
}
function npmInstall() {
  const npm = path.join(path.dirname(process.execPath), win ? 'npm.cmd' : 'npm');
  // .cmd files need a shell on Windows; quoted because Node.js usually lives in "C:\\Program Files".
  const r = run(win ? `"${npm}"` : npm, ['install', '--no-fund', '--no-audit'], { shell: win });
  if (r.status !== 0) throw new Error('npm install failed: ' + String(r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(' '));
}
const lockHash = dir => { try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'package-lock.json'))).digest('hex'); } catch { return ''; } };

function swapIn(fromDir, backupDir) {
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.mkdirSync(backupDir, { recursive: true });
  for (const f of APP_FILES) if (fs.existsSync(path.join(ROOT, f))) fs.renameSync(path.join(ROOT, f), path.join(backupDir, f));
  for (const f of APP_FILES) if (fs.existsSync(path.join(fromDir, f))) fs.renameSync(path.join(fromDir, f), path.join(ROOT, f));
}
function restore(backupDir) {
  for (const f of APP_FILES) {
    if (!fs.existsSync(path.join(backupDir, f))) continue;
    fs.rmSync(path.join(ROOT, f), { recursive: true, force: true });
    fs.renameSync(path.join(backupDir, f), path.join(ROOT, f));
  }
}

// log: progress lines (data/update.log). Returns the final status.
export async function apply({ force = false, log = console.log } = {}) {
  if (!taskExists(APP_TASK)) return writeStatus({ state: 'failed', error: 'This PC was not set up by the store PC installer, so it cannot update itself. Run the installer, or update this copy with git pull.' });
  const { manifest, assetUrl } = await latestRelease();
  const from = currentVersion(), to = manifest.version;
  if (cmpVersion(to, from) <= 0) { log(`Up to date (${from}).`); return writeStatus({ checkedAt: Date.now(), latest: to, available: false, state: 'idle', error: '' }); }
  const st = readStatus();
  if (!force && st.badVersion === to) { log(`Skipping ${to}: it failed before. Waiting for a newer release.`); return st; }

  writeStatus({ state: 'downloading', target: to, error: '' });
  log(`Downloading ${to}...`);
  const zipBuf = Buffer.from(await (await github(assetUrl, 'application/octet-stream')).arrayBuffer());
  if (zipBuf.length !== manifest.size || crypto.createHash('sha256').update(zipBuf).digest('hex') !== manifest.sha256)
    return writeStatus({ state: 'failed', error: `The ${to} download is damaged (checksum mismatch). It is tried again at the next check.` });

  const stage = path.join(DIR, 'new'), backup = path.join(DIR, 'previous');
  fs.rmSync(stage, { recursive: true, force: true });
  for (const [name, data] of unzip(zipBuf)) {
    const dest = path.join(stage, name);
    if (!dest.startsWith(stage + path.sep)) throw new Error(`Unsafe path in update: ${name}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  if (readJson(path.join(stage, 'package.json'), {}).version !== to) return writeStatus({ state: 'failed', error: `The ${to} package has a different version inside. It is not installed.` });

  writeStatus({ state: 'applying' });
  const oldLock = lockHash(ROOT), newLock = lockHash(stage);
  log(`Stopping the app and installing ${to} (was ${from})...`);
  stopApp();
  swapIn(stage, backup);
  try {
    if (oldLock !== newLock || !fs.existsSync(path.join(ROOT, 'node_modules', 'express'))) { log('Installing packages...'); npmInstall(); }
    startApp();
    log('Waiting for the app to answer...');
    if (!(await appAnswers())) throw new Error(`version ${to} did not start (see data\\app.log)`);
  } catch (e) {
    log(`Update failed: ${e.message}. Restoring ${from}...`);
    stopApp();
    restore(backup);
    try { if (lockHash(ROOT) !== newLock) npmInstall(); } catch (e2) { log(e2.message); }
    try { startApp(); } catch (e2) { log(e2.message); }
    const back = await appAnswers();
    return writeStatus({ state: 'rolled-back', badVersion: to, error: `Update to ${to} failed (${e.message}), so ${from} was restored${back ? '' : ' but did not answer yet'}. It is skipped until a newer release.` });
  }
  fs.rmSync(stage, { recursive: true, force: true });
  log(`Updated to ${to}.`);
  return writeStatus({ state: 'updated', updatedAt: Date.now(), from, latest: to, available: false, badVersion: '', error: '' });
}

// A request from Settings (check or apply now), consumed by the update task. null when there is none.
export function takeRequest() {
  const r = readJson(REQUEST, null);
  fs.rmSync(REQUEST, { force: true });
  return r;
}
// Settings > Updates: ask the update task to run now. false when this PC has no update task.
export function requestRun(action) {
  if (!taskExists(UPDATE_TASK)) return false;
  writeJson(REQUEST, { action, at: Date.now() });
  writeStatus({ state: action === 'apply' ? 'queued' : 'checking', error: '' });
  return run('schtasks', ['/Run', '/TN', UPDATE_TASK]).status === 0;
}

// ---------- noticing a release while the app runs ----------
// Every WATCH_MS the app asks GitHub whether the latest release changed (with the ETag of the last answer, so an
// unchanged release is a short "not modified"). A changed one is checked (signature, version); when a newer version
// is available and automatic updates are on, the update task is started. The same version is asked for again only
// after RETRY_MS, so a task that could not run is retried without restarting the app in a loop.
const WATCH_MS = 5 * 60e3, RETRY_MS = 30 * 60e3;
export function watchReleases() {
  let etag = '', asked = { version: '', at: 0 };
  const tick = async () => {
    const repo = releaseRepo();
    if (!repoOk(repo)) return;
    try {
      const r = await fetch(`${API}/repos/${repo}/releases/latest`, { headers: { ...apiHeaders(), ...(etag ? { 'If-None-Match': etag } : {}) }, signal: AbortSignal.timeout(30000) });
      await r.body?.cancel();
      if (r.status === 200 && !(await check()).error) etag = r.headers.get('etag') || '';
    } catch { /* offline: the next round asks again */ }
    const s = readStatus();
    if (!s.available || s.latest === s.badVersion || !loadConfig().auto || ['downloading', 'applying'].includes(s.state)) return;
    if (asked.version === s.latest && Date.now() - asked.at < RETRY_MS) return;
    asked = { version: s.latest, at: Date.now() };
    if (requestRun('apply')) console.log(`[update] Version ${s.latest} is out; installing it now.`);
  };
  setTimeout(tick, 60e3).unref(); // after start-up has settled
  setInterval(tick, WATCH_MS).unref();
}
