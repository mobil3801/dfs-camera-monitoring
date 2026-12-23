// Tiny JSON-file store. Five stores: db.json (config, per-site settings, alerts, cases...), observations.json
// (high-volume AI frame descriptions), vehicles.json (plates seen), faces.json (face recognition) and pos.json (the
// POS feed's transactions, pos.js). Each is one set of lists in memory and one file per site on disk: what a site
// owns of a store is in that site's own folder (sites/<site id>/database/<store>, config.js siteDir), and the
// storage folder's database/ subfolder keeps only what belongs to the whole server (Store, below). Writes are batched (a change is on disk within the save delay), atomic and flushed to disk, and keep the previous version as .bak.
// While the server runs the disk's work is not waited for on the server's thread, and the long record lists
// (observations, plate visits, transactions) are put into text a slice at a time (Store.write).
// First: instance.js checks for a running copy with top-level await, and only modules that import it wait for
// that check. This store writes db.json on load and on exit, so it must never load in a second copy.
import './instance.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DB_DIR, siteDir, ALERT_DAYS, CLIP_AFTER_SEC } from './config.js';
import { initStorage, loadJson, writeFileAtomic, writeFileAtomicAsync, moveLegacyFiles } from './storage.js';
import { DEFAULT_RULES, CATALOG_V, RULES_ADDED } from './rules-catalog.js';
import { SEED_ROLES } from './permissions.js';

initStorage();

export const uid = (p = '') => p + crypto.randomUUID().replace(/-/g, '').slice(0, 12);

// Settings each site has its own copy of (db.siteSettings, read through siteSettings() below): a site is an
// independent project with its own AI keys, models and agents, analysis, faces, clips and notifications.
const SITE_DEFAULTS = {
  // The site's model settings, for every provider, and OpenRouter's key (apiKey, referer). No provider and no model
  // is the default: the site picks its vision model from the providers it has a key for (openrouter.js aiMissing).
  openrouter: {
    apiKey: '',
    model: '',                             // the site's one AI model (every call: looks, search, reports, Ask AI): an OpenRouter id or "<provider>:<model>"; '' = none picked yet
    maxTokens: 900,
    temperature: 0.1,
    jsonMode: true,
    thinking: true,                        // OpenRouter models that think before answering: may they think
    thinkingTokens: 512,                   // …and the most tokens one call may spend on it
    referer: 'http://localhost'
  },
  // Direct AI providers (providers.js), used by models named "<provider>:<model>"; OpenRouter's key is openrouter.apiKey above.
  providers: {
    openai: { apiKey: '', baseUrl: 'https://api.openai.com/v1', label: '' }, // any OpenAI-compatible server
    google: { apiKey: '' },
    anthropic: { apiKey: '' }
  },
  analysis: {
    defaultIntervalSec: 20,   // one camera costs one look per this many seconds, and waits this long between two looks while it keeps moving (analyzer.js LOOKS_IN_HAND: the start and the end of a motion event do not wait for it)
    cameraIntervals: false,   // false: defaultIntervalSec is every camera's interval; true: a camera's own (camera.ai.intervalSec) comes first
    motionGate: true,         // monitoring mode: true = on motion, driven by motion events (analyzer.js EVENT_END_MS; plus the heartbeat, when set), false = continuous (every interval, moving or not)
    motionThreshold: 0.5,     // % of the picture that must be moving (motion.js MotionGate) to spend an AI call
    motionSensitivity: 'normal', // 'low' | 'normal' | 'high': how strongly a part of the picture must change to count as moving (motion.js SENSITIVITY)
    motionGateV: 2,           // which motion gate motionThreshold was set for (the upgrade below)
    heartbeatSec: 0,          // on motion: an idle camera is analyzed this often anyway; 0 = never (AI calls only in a motion event)
    motionOnlyV: 2,           // which upgrade to AI calls on motion only was done (below)
    lookMode: 'cues',         // on motion: 'cues' = the AI looks only when something on the server asks for it (a tracker's cue, someone or a vehicle arriving, a part of the picture that looks like what a rule describes, the cash watch, the POS feed, the still picture after a movement), and the rules a detector can decide are decided on the server with no AI call (local-rules.js); 'motion' = every interval for as long as a movement goes on (analyzer.js cueMode)
    plateCameras: [],         // the cameras that read license plates (ticked on the Vehicles page); no alert rule and no camera group decides it (analyzer.js readsPlates)
    plateCamerasV: 1,         // which upgrade to that list was done (below)
    plateReading: true,       // license plate reading, by the server's plate reader, on the cameras of plateCameras; off = on none, and the plate reader does not run (analyzer.js readsPlates; the Vehicles page's switch)
    plateZoom: true,          // the plate reader reads each vehicle's plate from a cut of the full-size picture; off = from the frame (analyzer.js readPlates)
    cashZoom: true,           // bank note close-up: a look at a camera in the cash rule also gets the cash area at full resolution (analyzer.js cashCloseUp)
    trackReview: true,        // person track review: on a camera in a rule about taking merchandise, a shopper who leaves the view with their last moments unjudged gets a look whose video is their own track, up to 12 moments of their last 20 s cut around them (analyzer.js trackSheet)
    personCheck: true,        // on motion: a local detector checks a frame for people (and vehicles) before it goes to the AI, and a camera whose checks have proven themselves skips the looks with nobody in view (analyzer.js stage 1b)
    personTrack: true,        // the person tracker: the same detector follows the people in view about once a second and measures how long they stay, stand still, fall or scuffle; on theft-rule cameras also their hands and the merchandise in them, found by the goods detector (people.js, goods.js, analyzer.js stage 1c)
    lookMarks: true,          // the AI's pictures carry the server's own detections, each boxed and named (Person A, Employee B, Merchandise A, Hand 3 Cash 90%, Car and its plate), on the look's frame and on the look's video's moments (look-marks.js)
    cashWatch: true,          // the cash watch: on a camera in the cash rule the server itself finds the hands and the bank notes in them a few times a second, draws them, tells the AI and checks the AI's cash marks (cash-watch.js)
    sharpPose: true,          // sharper poses: people too small in the tracker's picture for the pose model (far down an aisle) are cut from the camera's full-resolution held video and posed there (analyzer.js sharpPoses)
    shadowModel: '',          // compare a model: every look's prompt and pictures also go to this model, whose answers raise nothing and are only kept beside the real ones (analyzer.js shadowLook); '' = off
    frameWidth: 0,            // the width of the AI's pictures: 0 = automatic, each camera's own picture width (camDetect), at most FRAME_MAX (1280); a number = at most that wide (fewer tokens)
    frameWidthV: 1,           // which upgrade to that was done (below)
    retentionDays: 7,
    maxObservations: 20000
  },
  // Face recognition. Its switch and its cameras are each site's own (FACE_OWN); everything else is one set for
  // every site of the server (shareFaces below).
  faces: {
    enabled: false,           // face recognition (faces.js); runs locally, no AI key needed
    cameraIds: [],            // cameras to watch; none = every enabled camera
    stream: 'main',           // 'main' (sharper faces) or 'sub' (less CPU)
    fps: 4,                   // frames per second checked per camera: a person walks through a door in two or three seconds (at 1, until 2026-12-21, that was two or three frames to find their face in)
    frameWidth: 1280,
    workers: 0,               // face worker threads; 0 = automatic (a quarter of the CPU cores, 1-4). One pool serves every site
    minFacePx: 20,            // smaller faces are left out (counted: the Faces page says how many). 40 until 2026-12-21: a face at a door some metres from the camera is 25-45 pixels wide in a 1280-wide picture
    detectScore: 0.5,         // face detector confidence (0-1; InsightFace's SCRFD: 0.5 is its own default)
    matchThreshold: 0.45,     // cosine similarity that counts as the same person (InsightFace's ArcFace)
    modelV: 1,                // which face models those two numbers were set for (the upgrade below): 1 = InsightFace's
    alertCooldownSec: 300,    // one watchlist alert per person per this many seconds
    sightingGapSec: 60        // a person seen again on the same camera within this time is the same visit
  },
  clips: {
    enabled: true,            // record a video clip for every alert (clips.js)
    preSeconds: 10,           // the alert clip starts at least this long before the analyzed frame, earlier when the incident began earlier (clips.js; 0 to clipSeconds - config.js CLIP_AFTER_SEC)
    clipSeconds: 20,          // length of the alert clip (15-30)
    extended: true,           // also save the extended video (the alert page's Extended video button)
    extendedSeconds: 60,      // length of the extended video (45-60), the alert clip in its middle
    stream: 'sub',            // 'sub' (smaller files, 6 fps) or 'main' (HD, 15 fps, smooth)
    retentionDays: 30         // clips older than this are deleted (at most config.js ALERT_DAYS: a clip goes with its alert)
  },
  // AI agents (analyzer.js): one per enabled alert rule, with a sub-agent per camera ticked in it, made from the
  // rules themselves. Stored here is only the model an agent asks, by rule id ('' or none = the default vision model).
  agents: { models: {} },
  notifications: { browser: true, minSeverity: 'info', webhookUrl: '', telegramToken: '', telegramChatId: '' },
  // The POS feed (pos.js): the store's cash register system sends its transactions to POST /api/pos/transactions
  // with the site's token; each is kept with the camera that sees its register, and goes into that camera's looks.
  pos: {
    enabled: false,           // take this site's transactions (with its token)
    token: '',                // the site's POS token: made on request (api.js PUT /settings, pos.newToken), never shown whole after that
    registers: [],            // [{ id, name, camId }]: the camera that sees a register (a register seen by two cameras has two rows)
    exceptions: ['no_sale', 'void', 'refund', 'cancel', 'paid_out', 'price_override'], // the types that are exceptions: listed in Reports, and the register's camera is looked at at once
    windowSec: 120            // a look at a register's camera is told that register's transactions of this many seconds before its frame
  },
  // Reports (reports.js): the shifts the alerts are counted by ({ id, name, start 'HH:MM' }, New York time), each from
  // its start to the next one's, sorted by start.
  reports: { shifts: [{ id: 'morning', name: 'Morning', start: '06:00' }, { id: 'evening', name: 'Evening', start: '14:00' }, { id: 'night', name: 'Night', start: '22:00' }] }
};
// One per server, whatever the site (db.settings): how people sign in (Settings → Security, auth.js authSettings).
// security.passwordHash is the single login PIN or password of versions before user accounts: it is only read as
// proof for the first administrator's setup (accounts.js) and removed once that account exists.
const SERVER_DEFAULTS = {
  security: { passwordHash: '' },
  auth: {
    registration: false,             // may anyone create an account on the sign-in page
    registrationAllCameras: false,   // a self-registered account sees every camera (true) or none until an administrator gives access
    defaultRoleId: 'role_viewer',    // the role of an account made by registration (and the invite form's first choice)
    requireEmailVerification: false, // a self-registered account signs in only after its email address is confirmed
    passwordMinLength: 10, passwordUpper: true, passwordLower: true, passwordDigit: true, passwordSymbol: false,
    sessionTimeoutMin: 60,           // a sign-in without "Keep me signed in" ends after this long without activity
    allowRemember: true, rememberDays: 30, // "Keep me signed in": the sign-in lasts this many days
    maxFailedAttempts: 5, lockoutMin: 15,  // wrong passwords in a row before an account is locked, and for how long
    invitesEnabled: true, inviteExpiryHours: 72,
    publicUrl: '',                   // the console's address in emailed links ('' = the address of the request)
    smtpHost: '', smtpPort: 587, smtpSecure: false, smtpUser: '', smtpPass: '', smtpFrom: '' // outgoing email (mail.js)
  }
};
// Copy the known keys of a settings section, typed like its defaults (a number that is 0 or not a number keeps the default).
export function mergeSection(target, defaults, input, limits = {}) {
  for (const [k, v] of Object.entries(input)) {
    if (!(Object.hasOwn(defaults, k))) continue;
    const d = defaults[k];
    if (typeof d === 'number') {
      const n = Number(v), [lo, hi] = limits[k] || [-Infinity, Infinity];
      if (v !== '' && v != null && typeof v !== 'boolean' && Number.isFinite(n)) target[k] = Math.min(hi, Math.max(lo, n));
    } else if (typeof d === 'boolean') target[k] = !!v;
    else if (Array.isArray(d)) { if (Array.isArray(v)) target[k] = v.map(String); }
    else target[k] = String(v ?? '');
  }
}
const newUsage = () => ({ calls: 0, errors: 0, promptTokens: 0, completionTokens: 0, cost: 0, byDay: {} });

// A record list's JSON text, a piece at a time: what else the store holds and which records it has are taken as they
// are at this moment, and the records are then put into text SLICE_MS of work at a time, the thread free in between
// (20,000 observations in one go held it up for a tenth of a second and more, every 15 s). Only for a store whose
// records each stand on their own: one that changes meanwhile is written as it then is, and is saved again anyway.
const SLICE_MS = 6;
async function* recordsText(data, key) {
  const { [key]: all, ...rest } = data, list = all.slice(), head = JSON.stringify(rest);
  yield `${head === '{}' ? '{' : head.slice(0, -1) + ','}${JSON.stringify(key)}:[`;
  let part = '', since = performance.now();
  for (let i = 0; i < list.length; i++) {
    part += (i ? ',' : '') + JSON.stringify(list[i]);
    if (performance.now() - since < SLICE_MS) continue;
    yield part; part = '';
    await new Promise(setImmediate);
    since = performance.now();
  }
  yield part + ']}';
}

// Several lists, each kept by their own site's file, as one list in the order the server keeps it: newest first by
// `key` (alerts, observations: the lists the sweeps and pages walk from the newest), a list's own order never changed;
// with no key, one site's after another's.
function inOrder(lists, key) {
  lists = lists.filter(l => l.length);
  if (lists.length < 2 || !key) return lists.flat();
  const out = [], at = lists.map(() => 0);
  for (;;) {
    let best = -1, top = -Infinity;
    for (let i = 0; i < lists.length; i++) { if (at[i] >= lists[i].length) continue; const v = Number(lists[i][at[i]][key]) || 0; if (v > top) { top = v; best = i; } }
    if (best < 0) return out;
    out.push(lists[best][at[best]++]);
  }
}

// One store: one object in memory (data), as every module reads and changes it, and on disk one file per site plus
// the server's own (owner, 2026-12-21: "automatically create a dedicated storage folder for each site and store all
// site-specific data ... separately. Enforce strict data isolation"). What of the store a site owns:
//   lists: lists whose records carry their site (siteId); boxes: objects with one entry per site id; byCam: objects
//   with one entry per camera id (the camera's site owns it).
// A site's file holds its records of those lists and its own entries, and nothing of another site; a record is
// written to the folder of the site it names and to no other, whatever file it was read from. The server's file
// (database/<name>) holds everything else, a record that names no site of this server until purge.js takes it, and
// the mark bySite. A file without that mark is one store for every site, as it was until 2026-12-21: it is read
// whole and written by site from then on (the storage folder's own first write does the same for every store).
// newest: list -> the key its records are newest first by (inOrder). sites: the store that lists the sites (none:
// this one). A site that runs on a server of its own has its files there, none here.
class Store {
  // records: the key of the store's one long list of records that each stand on their own (recordsText), if it is such a store.
  constructor(name, defaults, { records = '', lists = [], boxes = [], byCam = [], newest = {}, sites = null } = {}) {
    Object.assign(this, { name, records, lists, boxes, byCam, newest, sites });
    this.timer = null;
    this.failing = false;
    this.writing = false;  // a write is on its way to the disk (write)
    this.again = false;    // ...and the data was due again meanwhile
    this.version = 0;      // counts the writes begun: the newest one is the one that may take the file's place
    const { bySite, ...whole } = loadJson(this.file) || {};
    this.data = { ...structuredClone(defaults), ...whole };
    if (bySite) this.join();
    else if (this.split) this.save(1000); // one file for every site until now: each site gets its own
  }
  get split() { return this.lists.length + this.boxes.length + this.byCam.length > 0; }
  // Follows the storage folder when it moves (storage.js).
  get file() { return path.join(DB_DIR, this.name); }
  siteFile(siteId) { return path.join(siteDir(siteId, 'database'), this.name); }
  siteIds() { return (this.sites || this).data.sites.filter(x => !x.serverId).map(x => x.id); }
  // The sites' files joined to what the server's own file gave (the constructor).
  join() {
    const per = Object.fromEntries(this.lists.map(k => [k, [this.data[k] || []]]));
    for (const id of this.siteIds()) {
      const part = loadJson(this.siteFile(id));
      if (!part) continue;
      for (const k of this.lists) if (Array.isArray(part[k])) per[k].push(part[k]);
      for (const k of this.boxes) if (part[k] !== undefined) (this.data[k] ||= {})[id] = part[k];
      for (const k of this.byCam) Object.assign(this.data[k] ||= {}, part[k]);
    }
    for (const k of this.lists) this.data[k] = inOrder(per[k], this.newest[k]);
  }
  // What goes to disk: [[file, data], ...], each site's file and the server's own last (a site's records are in
  // its folder before the server's file stops holding them, the first time).
  parts() {
    if (!this.split) return [[this.file, this.data]];
    const ids = this.siteIds(), per = new Map(ids.map(id => [id, {}])), rest = { ...this.data, bySite: 1 };
    for (const k of this.boxes) { rest[k] = {}; for (const [id, v] of Object.entries(this.data[k] || {})) if (per.has(id)) per.get(id)[k] = v; else rest[k][id] = v; }
    if (this.byCam.length) {
      const siteOf = new Map(this.data.cameras.map(c => [c.id, c.siteId]));
      for (const k of this.byCam) { rest[k] = {}; for (const [camId, v] of Object.entries(this.data[k] || {})) { const part = per.get(siteOf.get(camId)); if (part) (part[k] ||= {})[camId] = v; else rest[k][camId] = v; } }
    }
    for (const k of this.lists) {
      const mine = new Map(ids.map(id => [id, []])); rest[k] = [];
      for (const x of this.data[k] || []) (mine.get(x.siteId) || rest[k]).push(x);
      for (const id of ids) per.get(id)[k] = mine.get(id);
    }
    return [...ids.map(id => [this.siteFile(id), per.get(id)]), [this.file, rest]];
  }
  // Written at most `delay` ms after the first unsaved change: a later save() never pushes a pending write back
  // (with a camera analyzed every few seconds, a write that waited for a quiet moment never happened).
  save(delay = 400) {
    const due = Date.now() + delay;
    if (this.timer && this.due <= due) return;
    clearTimeout(this.timer);
    this.due = due;
    this.timer = setTimeout(() => this.write(), delay);
  }
  saved() { if (this.failing) console.log(`${this.file} saved again.`); this.failing = false; }
  // A failed write (disk full, drive removed) is retried every 10 s and never loses the data in memory.
  failed(e) {
    if (!this.failing) console.error(`Could not save ${this.name} (${e.code || e.message}${e.path ? `, ${e.path}` : ''}). Retrying every 10 s.`);
    this.failing = true;
    this.save(10000);
  }
  // The write of a save that is due, while the server runs: the data is put into text on the server's thread (a
  // record list a slice at a time), and the disk's work (writing it, flushing it, tens of megabytes of it) is not
  // waited for there (storage.js writeFileAtomicAsync). One write at a time, one file after another: data due again
  // meanwhile is written right after it. A write that flush overtook is dropped, so a file never goes back to an
  // older version.
  async write() {
    clearTimeout(this.timer); this.timer = null;
    if (this.writing) { this.again = true; return; }
    this.writing = true;
    const v = ++this.version;
    try {
      let whole = true;
      for (const [file, data] of this.parts()) {
        const text = Array.isArray(data[this.records]) ? recordsText(data, this.records) : JSON.stringify(data);
        if (!await writeFileAtomicAsync(file, text, { backup: true, current: () => this.version === v })) { whole = false; break; }
      }
      if (whole) this.saved();
    } catch (e) { this.failed(e); }
    this.writing = false;
    if (this.again) { this.again = false; this.save(0); }
  }
  // Written now, before this returns (the server ends, a settings save waits for the disk, the storage folder
  // moves). strict: throw when it fails (storage.js, when it switches folders; commitDb).
  flush(strict = false) {
    clearTimeout(this.timer); this.timer = null;
    this.version++;
    try {
      for (const [file, data] of this.parts()) writeFileAtomic(file, JSON.stringify(data), { backup: true });
      this.saved();
    } catch (e) {
      if (strict) throw e;
      this.failed(e);
    }
  }
}

const main = new Store('db.json', {
  sites: [], recorders: [], cameras: [], rules: [], alerts: [], cases: [], plates: [], audit: [],
  // The site servers this console installed (servers.js; README "Site servers"); a site that runs on one names it
  // (site.serverId) and keeps nothing else here: its cameras, rules, settings and records are on its server.
  servers: [],
  // Accounts (auth.js): users -> roles by user.roleIds; sessions and tokens -> users by userId.
  users: [], roles: [], sessions: {}, tokens: [],
  settings: SERVER_DEFAULTS, siteSettings: {}, siteUsage: {},
  // Per site, what each model whose provider's list does not say it answered the picture check (openrouter.js checkPictures).
  modelChecks: {},
  // Per site, the last looks a second model answered beside the real one (analyzer.js shadowLook; Settings → Compare a model).
  shadow: {},
  // The person check's record per camera (analyzer.js trustOf): how often it found what the AI's looks found.
  checks: {}
}, { lists: ['recorders', 'cameras', 'rules', 'alerts', 'cases', 'plates'], boxes: ['siteSettings', 'siteUsage', 'modelChecks', 'shadow'], byCam: ['checks'], newest: { alerts: 'time' } });
const obs = new Store('observations.json', { items: [] }, { records: 'items', lists: ['items'], newest: { items: 't' }, sites: main });
// The plate log (analyzer.js logPlates, the Vehicles page): one entry per visit of a plate to a camera, kept
// config.js PLATE_DAYS, apart from the observations (which go after the AI retention or the observation cap).
// seeded: the plates the observations held when the log came in were copied into it once.
const vstore = new Store('vehicles.json', { visits: [], seeded: false }, { records: 'visits', lists: ['visits'], newest: { visits: 'lastSeen' }, sites: main });
// Face recognition: people with their face signatures and sightings (faces.js). Kept apart from db.json because
// the signatures are bulky and change with every recognized face. seqs: per site, the number its last new person got
// (each site counts its own people from 1: faces.js nextNum).
const fstore = new Store('faces.json', { people: [], seqs: {} }, { lists: ['people'], boxes: ['seqs'], sites: main });
// The POS feed's transactions (pos.js), every site's, newest first, kept config.js ALERT_DAYS.
const pstore = new Store('pos.json', { items: [] }, { records: 'items', lists: ['items'], newest: { items: 't' }, sites: main });

// Pictures and clips stored before every site had its own folder go into the folder of the site their camera or
// person belongs to (storage.js): a camera's site is its own, or for a deleted camera the one its records name.
moveLegacyFiles(() => {
  const cam = new Map();
  for (const list of [vstore.data.visits, obs.data.items, main.data.alerts]) for (const x of list) if (x.siteId && x.camId) cam.set(x.camId, x.siteId);
  for (const c of main.data.cameras) if (c.siteId) cam.set(c.id, c.siteId);
  const person = new Map(fstore.data.people.map(p => [p.id, p.siteId]));
  return { cam: id => cam.get(id), person: id => person.get(id) };
});

// ---------- per-site data ----------
// Everything a site owns carries its siteId: recorders, cameras, rules, alerts, cases, plates, observations and
// people (faces.js); its settings, AI usage and models' picture checks are db.siteSettings[siteId],
// db.siteUsage[siteId] and db.modelChecks[siteId].
const data = main.data;
// A site's settings made complete: defaults for keys an upgrade added, and older keys dropped. siteId: the stored
// site's, for the upgrade from the 20 agent slots (oldAgents).
function complete(s, siteId = '') {
  for (const k of Object.keys(SITE_DEFAULTS)) s[k] = { ...structuredClone(SITE_DEFAULTS[k]), ...(s[k] || {}) };
  delete s.recording; // around-the-clock recording was removed: only alert clips are saved
  delete s.analysis.noRuleIntervalSec; // a camera no alert rule watches makes no AI call (camRules), so it has no interval
  delete s.analysis.verifyMatches; delete s.analysis.fastFirstLook; // a match is alerted at once, with no second look (analyzer.js)
  delete s.clips.seconds; // "seconds after" became the alert clip's length (clipSeconds)
  delete s.faces.retentionDays; // face sightings are kept config.js FACE_DAYS, the same for everyone
  s.clips.preSeconds = Math.max(0, Math.min(s.clips.preSeconds, s.clips.clipSeconds - CLIP_AFTER_SEC)); // the old limit was 30: the clip must reach past the alert's frame
  if (typeof s.openrouter.thinking !== 'boolean') s.openrouter.thinking = s.openrouter.thinking !== 'off'; // was 'short' | 'off'
  delete s.analysis.maxConcurrent; // calls at the same time were the old agents' (oldAgents)
  delete s.openrouter.chatModel; // one field sets the AI model (owner, 2026-12-20): text calls use the default vision model too
  if (Array.isArray(s.agents.slots)) s.agents = { models: oldAgents(s.agents, siteId) };
  if (!s.agents.models || typeof s.agents.models !== 'object' || Array.isArray(s.agents.models)) s.agents.models = {};
  // The vision model server (a machine with a graphics card, provider `local`) is gone: a model of it picked as the
  // default, to compare or for an agent is no model now (none picked: the site picks another in Settings → AI models).
  const gone = m => /^local:/.test(String(m || ''));
  if (gone(s.openrouter.model)) s.openrouter.model = '';
  if (gone(s.analysis.shadowModel)) s.analysis.shadowModel = '';
  for (const [r, m] of Object.entries(s.agents.models)) if (gone(m)) delete s.agents.models[r];
  return s;
}
// Upgrade from the 20 agent slots (automatic or manual, each with its own model, cameras and calls at once) to one
// agent per alert rule (owner, 2026-12-20): when the slots that made the calls (automatic, the old default: agent 1,
// the one every plan began with; manual: those that were on) asked one model of their own, every rule's agent of the
// site asks it, so the calls keep their model; otherwise each asks the default vision model, as every new agent does.
function oldAgents(old, siteId) {
  const used = (old.mode || 'auto') === 'auto' ? old.slots.slice(0, 1) : old.slots.filter(x => x.enabled);
  const models = [...new Set(used.map(x => x.model || ''))];
  if (models.length !== 1 || !models[0] || !siteId) return {};
  return Object.fromEntries(data.rules.filter(r => r.siteId === siteId).map(r => [r.id, models[0]]));
}
// The one place a site's settings are read: every module takes the settings of the camera's (or the request's)
// site from here. An unknown site gets the defaults, never stored.
export const siteSettings = siteId => data.siteSettings[siteId] || complete({});
// Face recognition's settings are one set for every site (owner, 2026-12-21: "Face Setting should be same for all
// existing and future created sites"): how fast, how sharp, how small a face, how strict a match. A site's own are
// only its switch and its cameras (FACE_OWN). Each site's settings still hold the whole section, so every reader
// takes it from siteSettings as before and a site that moves to its own server takes it along (site-move.js); this
// is the one place that keeps them the same: shareFaces(from) gives every other site the settings of `from` and
// returns the sites it changed (each with its settings' revision moved on, so a page still showing the old ones
// cannot save them back: api.js PUT /settings). Called when Faces → Settings is saved in any site, and at every
// start (below). A new site starts as a copy of another's (initSite), so it has them from the first moment.
const FACE_OWN = ['enabled', 'cameraIds'];
export function shareFaces(from) {
  const src = data.siteSettings[from]?.faces, keys = Object.keys(SITE_DEFAULTS.faces).filter(k => !FACE_OWN.includes(k)), changed = [];
  if (src) for (const site of data.sites) {
    const f = site.id !== from && data.siteSettings[site.id]?.faces;
    if (!f || keys.every(k => f[k] === src[k])) continue;
    for (const k of keys) f[k] = src[k];
    data.siteSettings[site.id].rev = (data.siteSettings[site.id].rev || 0) + 1; changed.push(site);
  }
  return changed;
}
// A camera's own detection settings (camera.ai.detect; DVR / NVR & Cameras → edit camera → Detection), as stored:
// only the ones that are set, within their limits. mode: 'motion' | 'continuous';
// sensitivity: 'low' | 'normal' | 'high'; heartbeatSec: 0 = no heartbeat on this camera.
export const SENSITIVITIES = ['low', 'normal', 'high'];
// Monitoring's "The AI looks" (analysis.lookMode).
export const LOOK_MODES = ['cues', 'motion'];
// A heartbeat as stored: 0 (off) or 30 s and up.
export const cleanHeartbeat = v => { const n = Math.round(Number(v)) || 0; return n <= 0 ? 0 : Math.min(86400, Math.max(30, n)); };
// The widest picture the AI gets on automatic (analysis.frameWidth 0), and its width until the camera's first picture
// is in; a typed width may go up to DETECT_LIMITS' 1920. Live on MOBIL, 2026-12-21: automatic without this limit gave
// the 13 cameras whose AI reads a 1920 x 1080 main stream pictures of that size, six times the pixels of the 768 px
// they had, and the server's CPU went from about 40 % to 60-70 % with its main thread held up to 650 ms at a time.
// camWidths: camId -> the width of the pictures its AI stream gives now (stream.js sets it).
export const FRAME_MAX = 1280;
export const camWidths = new Map();
const DETECT_LIMITS = { motionThreshold: [0.1, 50], heartbeatSec: [30, 86400], minConfidence: [0.3, 0.95], frameWidth: [320, 1920] };
// The limits of every number in a site's settings (api.js PUT /settings keeps a saved value inside them), by section.
// A number without an entry is not one the settings pages can set (analysis.motionGateV, heartbeatSec: cleanHeartbeat).
export const SETTING_LIMITS = {
  analysis: { defaultIntervalSec: [5, 86400], motionThreshold: DETECT_LIMITS.motionThreshold, frameWidth: DETECT_LIMITS.frameWidth, retentionDays: [1, 90], maxObservations: [1000, 200000] },
  faces: { fps: [0.2, 5], frameWidth: [320, 1920], workers: [0, 8], minFacePx: [20, 200], detectScore: [0.3, 0.99], matchThreshold: [0.25, 0.9], alertCooldownSec: [10, 86400], sightingGapSec: [5, 3600] },
  clips: { preSeconds: [0, 25], clipSeconds: [15, 30], extendedSeconds: [45, 60], retentionDays: [1, ALERT_DAYS] }
};
export function cleanDetect(d) {
  const out = {};
  if (['motion', 'continuous'].includes(d?.mode)) out.mode = d.mode;
  if (SENSITIVITIES.includes(d?.sensitivity)) out.sensitivity = d.sensitivity;
  for (const [k, [lo, hi]] of Object.entries(DETECT_LIMITS)) {
    const n = Number(d?.[k]);
    if (d?.[k] !== '' && d?.[k] != null && Number.isFinite(n) && n > 0) out[k] = Math.min(hi, Math.max(lo, n));
    else if (k === 'heartbeatSec' && d?.[k] !== '' && d?.[k] != null && n === 0) out[k] = 0;
  }
  return out;
}
// The one place a camera's detection settings are read: its site's Monitoring settings (analysis), each replaced by
// the camera's own where it has one. Read at every frame, so a change applies at once (frameWidth: api.js restarts
// the camera's AI stream). minConfidence: 0 = each rule's own only, else no rule alerts on this camera below it.
// personCheck: the site's person check (on motion only; whether it applies to the camera's rules: analyzer.js).
// personTrack: the site's person tracker (whether it runs for the camera's rules: analyzer.js trackPlan).
// lookMode: the site's (LOOK_MODES; whether the camera's looks are made on cues only now: analyzer.js cueMode).
export function camDetect(cam) {
  const a = siteSettings(cam.siteId).analysis, d = cam.ai?.detect || {};
  return {
    intervalSec: (a.cameraIntervals && cam.ai?.intervalSec) || a.defaultIntervalSec || 20,
    motionGate: d.mode ? d.mode === 'motion' : !!a.motionGate,
    lookMode: a.lookMode === 'motion' ? 'motion' : 'cues',
    personCheck: a.personCheck !== false,
    personTrack: a.personTrack !== false,
    motionThreshold: d.motionThreshold ?? a.motionThreshold ?? SITE_DEFAULTS.analysis.motionThreshold,
    motionSensitivity: d.sensitivity || a.motionSensitivity || 'normal',
    heartbeatSec: d.heartbeatSec ?? a.heartbeatSec ?? 0,
    minConfidence: d.minConfidence || 0,
    // frameCap: the most the AI's stream may give (what its ffmpeg is told). frameWidth: what its pictures are: the
    // number set, or on automatic the camera's own picture width (at most FRAME_MAX).
    frameCap: d.frameWidth || a.frameWidth || FRAME_MAX,
    frameWidth: d.frameWidth || a.frameWidth || camWidths.get(cam.id) || FRAME_MAX
  };
}
// The alert rules a camera is in: the enabled rules of its site that have it ticked. A rule watches only the cameras
// ticked in it (none ticked = none), and a camera that no enabled rule ticks gets no AI call (analyzer.js rulesFor
// adds each rule's hours, reconcile starts the cameras' AI workers). There is no other AI switch: not per camera,
// not per site (the upgrade below).
export const camRules = cam => data.rules.filter(r => r.enabled && r.siteId === cam.siteId && r.cameraIds?.includes(cam.id));
// The sites this server reads no camera of for the moment: a site that is being handed to a server of its own
// (site-move.js: from the last copy of its files until that server has it, or the hand-over is called off).
export const heldSites = new Set();
// Is a camera on: enabled, and its site not held. The one answer the AI workers, the plate readers, face recognition
// and the clips' buffers go by.
export const camOn = cam => cam.enabled !== false && !heldSites.has(cam.siteId);
export const aiWatched = cam => camOn(cam) && camRules(cam).length > 0;
// A site's own record in one of the per-site boxes, made on first use: kept only for a site that exists.
const ofSite = (box, siteId, make) => data[box][siteId] || (data.sites.some(s => s.id === siteId) ? (data[box][siteId] = make()) : make());
// A site's AI usage counters (openrouter.js track, Analytics).
export const siteUsage = siteId => ofSite('siteUsage', siteId, newUsage);
// A site's picture check answers, by model id (openrouter.js checkPictures).
export const siteModelChecks = siteId => ofSite('modelChecks', siteId, () => ({}));
// A site's compared looks, newest first (analyzer.js shadowLook).
export const siteShadow = siteId => { data.shadow ||= {}; return ofSite('shadow', siteId, () => []); };
// The main site: the site a new site is made like, and whose alert rules every other site of this server follows
// (owner, 2026-12-21: a new site gets the same alert rules and settings as MOBIL; syncRules). It is the site of this
// server with the most cameras when first asked for, and stays that one for as long as it is here (data.mainSiteId):
// a site that grows past it never takes its place and its rules. site: a site that cannot be it (the new one); none
// on a server whose only site is new.
function modelSite(site = null) {
  const here = x => !x.serverId && data.siteSettings[x.id], cams = x => data.cameras.filter(c => c.siteId === x.id).length;
  let main = data.sites.find(x => x.id === data.mainSiteId && here(x));
  if (!main) { main = data.sites.filter(x => x !== site && here(x)).reduce((a, b) => (!a || cams(b) > cams(a) ? b : a), null); if (main) data.mainSiteId = main.id; }
  return main && main !== site ? main : null;
}
// A site's copy of a rule of the main site: everything of it but what names the main site's cameras (the cameras
// ticked and the zones: the site ticks and marks its own). from: the rule it is a copy of.
const copyRule = (r, site) => ({ ...structuredClone(r), id: uid('r_'), siteId: site.id, from: r.id, cameraIds: [], ...(r.zones && { zones: {} }), ...(r.zoneNums && { zoneNums: [] }) });
// What of a rule is each site's own, never taken from the main site's: its cameras, its zones on them and its switch.
export const RULE_OWN = ['enabled', 'cameraIds', 'zones', 'zoneNums'];
const RULE_KEPT = ['id', 'siteId', 'from', 'actions', ...RULE_OWN];
// The main site's rule that a rule of another site follows (null for a rule of the main site, a site's own rule, and
// a copy whose rule the main site deleted: that one is the site's own again).
export const followsMain = rule => { const m = rule.from && data.rules.find(x => x.id === rule.from); return m && m.siteId === data.mainSiteId && m.siteId !== rule.siteId ? m : null; };
export const mainSiteName = () => data.sites.find(x => x.id === data.mainSiteId)?.name || '';
// The main site's rules that the other sites have a copy of: all of them but a copy of another of its own rules. Such
// a copy came in with a site moved into the main site (api.js: Move to…), limited to the moved cameras; it is the
// main site's own and is given to no site a second time.
const sharedRules = main => { const all = data.rules.filter(r => r.siteId === main.id), ids = new Set(all.map(r => r.id)); return all.filter(r => !ids.has(r.from)); };
// The main site was moved into another site, its rules with it (api.js: Move to…): that site is the main site from
// then on, so the other sites go on following the same rules and a new site is made like the site that has them.
export function mainMovedTo(fromId, toId) {
  if (data.mainSiteId !== fromId) return;
  data.mainSiteId = toId; delete data.rulesGiven?.[toId];
}
// The alert rules of every other site of this server follow the main site's (owner, 2026-12-21: "Automatically
// synchronize all detection improvements, AI instructions, verification logic, and alert configurations from MOBIL
// to all existing and future sites and alert rules, while preserving each site's individual camera settings and
// marked zones"). Each rule of the main site (sharedRules) has its copy in every site (found by `from`; a copy made
// before there was one, by the built-in rule's key or the rule's name; two copies where a site that had one was
// moved into another that had one too, each kept), which takes the main rule's name, group, description,
// words, severity, cooldown, minimum confidence and hours whenever they differ, and its reading (actions) when the
// copy has no good reading of those words as new as it. A rule new on the main site is copied to every site once
// (data.rulesGiven: the main rules each site was given; one the site deleted is not brought back), switched as on the
// main site, with no camera ticked. Each site's own stay: the cameras ticked, the zones on them and the switch
// (RULE_OWN), the rules it made itself, and all its settings. A rule the main site deletes stays in the other sites,
// as their own. The detectors, the prompts and the server's checks are this server's code: every site runs the same.
// Sites on a server of their own keep their rules there. Returns how many things it changed (the caller saves).
export function syncRules() {
  const main = modelSite(); if (!main) return 0;
  const theirs = sharedRules(main), good = a => !!a && !a.pending && !a.error, same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let n = 0;
  for (const site of data.sites) {
    if (site === main || site.serverId || !data.siteSettings[site.id]) continue;
    const given = data.rulesGiven ||= {}, mine = data.rules.filter(r => r.siteId === site.id), had = new Set(given[site.id] || []), taken = new Set();
    for (const m of theirs) {
      const copies = mine.filter(r => r.from === m.id), old = !copies.length && mine.find(r => !r.from && !taken.has(r) && (m.key ? r.key === m.key : !r.key && r.name === m.name));
      if (old) copies.push(old);
      if (!copies.length && !had.has(m.id)) { data.rules.push(copyRule(m, site)); n++; }
      had.add(m.id);
      for (const x of copies) {
        taken.add(x);
        if (x.from !== m.id) { x.from = m.id; n++; }
        for (const k of Object.keys(m)) if (!RULE_KEPT.includes(k) && !same(x[k], m[k])) { x[k] = structuredClone(m[k]); n++; }
        if (good(m.actions) && m.actions.text === x.prompt && !(good(x.actions) && x.actions.text === x.prompt && (x.actions.v || 0) >= (m.actions.v || 0))) { x.actions = structuredClone(m.actions); n++; }
      }
    }
    if (had.size !== (given[site.id] || []).length) { given[site.id] = [...had]; n++; }
  }
  return n;
}
// A new site starts as a copy of the main site (modelSite): its alert rules with their texts, readings, severities,
// hours and switches (copyRule; they follow the main site's from then on: syncRules), and its settings (models, agents' models, monitoring, faces, clips, notifications, POS exceptions,
// shifts). Not copied: the AI keys (the new site enters its own: no site uses another's key), the POS token, and
// what names the model site's cameras (the cameras ticked in a rule and its zones, the face and plate cameras, the
// POS registers): the new site ticks its own. With no model site (the first site of a server) it starts from the
// defaults: default settings and the built-in rules. The first site made after every site was deleted before the
// upgrade to per-site data adopts what that database held (db.orphan, loose records).
export function initSite(site) {
  const o = data.orphan; delete data.orphan;
  const like = !o && modelSite(site), loose = data.rules.filter(r => !r.siteId);
  const s = data.siteSettings[site.id] = complete(like ? structuredClone(data.siteSettings[like.id]) : o?.settings || {});
  if (o?.usage) data.siteUsage[site.id] = o.usage;
  if (loose.length) for (const r of loose) r.siteId = site.id;
  else if (like) {
    const ids = new Map(); // the model site's rule -> the new site's copy of it
    for (const r of sharedRules(like)) { const copy = copyRule(r, site); ids.set(r.id, copy.id); data.rules.push(copy); }
    (data.rulesGiven ||= {})[site.id] = [...ids.keys()];
    s.agents.models = Object.fromEntries(Object.entries(s.agents.models).filter(([id]) => ids.has(id)).map(([id, m]) => [ids.get(id), m]));
  } else data.rules.push(...DEFAULT_RULES.map(r => ({ ...r, id: uid('r_'), siteId: site.id, cameraIds: [] })));
  if (like) {
    delete s.rev;
    s.openrouter.apiKey = ''; for (const p of Object.values(s.providers)) p.apiKey = '';
    Object.assign(s.pos, { enabled: false, token: '', registers: [] });
    s.faces.cameraIds = []; s.analysis.plateCameras = [];
  }
  for (const x of [...data.plates, ...data.cases]) if (!x.siteId) x.siteId = site.id;
}

// Upgrade from one shared set of settings, rules and plates to per-site ones, losing nothing: every existing site
// gets the settings as they were, and its own copy of each rule and watchlist plate. The site with the most cameras
// keeps the records themselves (ids, AI usage); the other sites' alerts and observations are pointed at their copies.
// A rule or face recognition limited to cameras keeps only its own site's cameras; one that was limited
// to cameras of other sites (or deleted ones) only is switched off in that site, because an empty camera list means
// "every camera": no site starts watching or alerting on something it did not before.
function migrateToSites() {
  const legacy = Object.keys(data.settings).some(k => k in SITE_DEFAULTS);
  const usage = data.usage; delete data.usage;
  const { security, auth, ...shared } = data.settings;
  data.settings = { security: { ...SERVER_DEFAULTS.security, ...security }, auth: { ...SERVER_DEFAULTS.auth, ...auth } };
  if (!data.sites.length) { if (legacy) data.orphan = { settings: shared, usage }; return; }
  const camIds = site => new Set(data.cameras.filter(c => c.siteId === site.id).map(c => c.id));
  const primary = data.sites.reduce((a, b) => (camIds(b).size > camIds(a).size ? b : a));
  const others = data.sites.filter(s => s !== primary);
  if (legacy) for (const site of data.sites) {
    const s = structuredClone(shared), mine = camIds(site);
    const scope = x => { const had = x.cameraIds?.length; x.cameraIds = (x.cameraIds || []).filter(id => mine.has(id)); if (had && !x.cameraIds.length) x.enabled = false; };
    if (s.faces) scope(s.faces);
    data.siteSettings[site.id] = s;
  }
  if (usage) data.siteUsage[primary.id] = usage;
  const looseRules = data.rules.filter(r => !r.siteId), loosePlates = data.plates.filter(p => !p.siteId);
  const scoped = (r, site, id) => {
    const mine = camIds(site), ids = (r.cameraIds || []).filter(c => mine.has(c));
    return { ...structuredClone(r), id, siteId: site.id, cameraIds: ids, enabled: !!r.enabled && (!r.cameraIds?.length || ids.length > 0),
      ...(r.zones ? { zones: Object.fromEntries(Object.entries(r.zones).filter(([c]) => mine.has(c))) } : {}) };
  };
  for (const site of others) {
    const map = new Map(looseRules.map(r => [r.id, uid('r_')]));
    data.rules.push(...looseRules.map(r => scoped(r, site, map.get(r.id))));
    data.plates.push(...loosePlates.map(p => ({ ...p, id: uid('p_'), siteId: site.id })));
    if (!map.size) continue;
    for (const a of data.alerts) if (a.siteId === site.id && map.has(a.ruleId)) a.ruleId = map.get(a.ruleId);
    let touched = false;
    for (const o of obs.data.items) {
      if (o.siteId !== site.id) continue;
      for (const x of o.rules || []) if (map.has(x.id)) { x.id = map.get(x.id); touched = true; }
      for (const x of o.objects || []) if (x.rules?.length) x.rules = x.rules.map(id => map.get(id) || id);
    }
    if (touched) obs.save(0);
  }
  for (const r of looseRules) Object.assign(r, scoped(r, primary, r.id));
  for (const p of loosePlates) p.siteId = primary.id;
  for (const c of data.cases) if (!c.siteId) c.siteId = data.alerts.find(a => a.id === c.alertId)?.siteId || primary.id;
}
migrateToSites();
// Upgrade to user accounts: the built-in roles (once: a role an administrator deleted stays deleted, the
// Administrator role always exists), and the sign-ins of the single-password login end, as they belong to no user.
if (!data.rolesSeeded) { for (const r of SEED_ROLES) if (!data.roles.some(x => x.id === r.id)) data.roles.push({ ...structuredClone(r), createdAt: Date.now() }); data.rolesSeeded = true; }
if (!data.roles.some(r => r.id === SEED_ROLES[0].id)) data.roles.unshift({ ...structuredClone(SEED_ROLES[0]), createdAt: Date.now() });
delete data.settings.security.sessions;
delete data.modelServer; delete data.modelClient; // the vision model server and the console's certificate for it are gone
// A new install starts with one site. After that the owner may delete every site, so it is never re-created.
if (!data.sitesSeeded) { if (!data.sites.length) { const s = { id: uid('s_'), name: 'Main site', address: '' }; data.sites.push(s); initSite(s); } data.sitesSeeded = true; }
for (const site of data.sites) {
  const s = data.siteSettings[site.id] || {}, a = s.analysis;
  // Upgrade to one interval for all cameras (analysis.cameraIntervals): a site whose AI cameras had other intervals
  // than the site's keeps them.
  const own = a && a.cameraIntervals === undefined && data.cameras.some(c => c.siteId === site.id && c.ai?.enabled && c.ai.intervalSec && c.ai.intervalSec !== (a.defaultIntervalSec || SITE_DEFAULTS.analysis.defaultIntervalSec));
  // Upgrade to the motion gate that ignores picture noise (motion.js MotionGate): the old one counted noise as
  // motion, so a threshold set for it (even its most sensitive, 0.5-1) would now pass far less than it did. Such a
  // site starts at the new default; thresholds below it are kept.
  const oldGate = a && a.motionGateV === undefined;
  // Upgrade to AI calls on motion only (owner, 2026-12-13): every existing site is put on motion once, with the
  // heartbeat off. Again for event-driven monitoring (owner, 2026-12-14: an idle camera makes no AI call), this
  // time with the cameras' own detection settings, which the first one left alone: a camera set to continuous, or
  // with a heartbeat of its own, follows its site. All of it stays changeable under Settings → AI models →
  // Monitoring and in a camera's Detection settings.
  const motionOnly = a && (a.motionOnlyV || 0) < SITE_DEFAULTS.analysis.motionOnlyV;
  // Upgrade to plate cameras chosen on the Vehicles page (owner, 2026-12-21): the cameras that read plates until
  // then, those of the Outside group and those ticked in an enabled rule about vehicles, are the site's list once.
  const plateCams = a && a.plateCamerasV === undefined;
  // Upgrade to the automatic frame width (owner, 2026-12-21: the width "should automatically fill up from camera DVR
  // setting for all existing and future sites"): every existing site's typed width becomes automatic once. A camera's
  // own width (its Detection settings) is kept.
  const autoWidth = a && a.frameWidthV === undefined;
  // Upgrade to InsightFace's face models (owner, 2026-12-21): the detector's confidence and the match strictness were
  // set on the old models' scales (YuNet, SFace), which mean nothing on the new ones: every existing site starts at
  // the new defaults once. Both stay changeable in Faces → Settings.
  const faceModels = s.faces && s.faces.modelV === undefined;
  data.siteSettings[site.id] = complete(s, site.id);
  if (faceModels) Object.assign(data.siteSettings[site.id].faces, { detectScore: SITE_DEFAULTS.faces.detectScore, matchThreshold: SITE_DEFAULTS.faces.matchThreshold });
  if (autoWidth) Object.assign(data.siteSettings[site.id].analysis, { frameWidth: 0, frameWidthV: SITE_DEFAULTS.analysis.frameWidthV });
  if (plateCams) {
    const ruled = new Set(data.rules.filter(r => r.siteId === site.id && r.enabled && r.actions?.plates === true && r.actions.text === r.prompt).flatMap(r => r.cameraIds || []));
    Object.assign(data.siteSettings[site.id].analysis, { plateCameras: data.cameras.filter(c => c.siteId === site.id && (c.area === 'Outside' || ruled.has(c.id))).map(c => c.id), plateCamerasV: SITE_DEFAULTS.analysis.plateCamerasV });
  }
  if (motionOnly) {
    Object.assign(data.siteSettings[site.id].analysis, { motionGate: true, heartbeatSec: 0, motionOnlyV: SITE_DEFAULTS.analysis.motionOnlyV });
    for (const c of data.cameras) if (c.siteId === site.id && c.ai?.detect) { if (c.ai.detect.mode === 'continuous') delete c.ai.detect.mode; delete c.ai.detect.heartbeatSec; }
  }
  if (own) data.siteSettings[site.id].analysis.cameraIntervals = true;
  if (oldGate) data.siteSettings[site.id].analysis.motionThreshold = Math.min(data.siteSettings[site.id].analysis.motionThreshold, SITE_DEFAULTS.analysis.motionThreshold);
}
// One set of face settings for every site (shareFaces). The first time sites differ (the upgrade, 2026-12-21: AMOCO
// Rosedale read 1 frame a second and no face under 40 pixels, MOBIL 4 and 20) all take the main site's (modelSite:
// MOBIL, whose settings were tuned on its faces), as with the alert rules.
{
  const lead = modelSite(), changed = lead ? shareFaces(lead.id) : [];
  if (changed.length) console.log(`[faces] The face settings of ${lead.name} now apply to ${changed.map(x => x.name).join(', ')} too: one set for every site.`);
}
// Upgrade to AI by alert rules only (owner, 2026-12-16: "AI monitoring will only work on the cameras configured in
// the Alert Rules"): the cameras' own AI switch (camera.ai.enabled) and the site's master switch (analysis.enabled)
// are gone (camRules). What was analyzed before stays so: an enabled rule with no camera ticked (it watched every
// camera with AI on) gets those cameras ticked, and a site whose master switch was off has its rules turned off.
if (!data.aiByRules) {
  for (const site of data.sites) {
    const off = data.siteSettings[site.id]?.analysis?.enabled === false, aiCams = data.cameras.filter(c => c.siteId === site.id && c.ai?.enabled).map(c => c.id);
    for (const r of data.rules) if (r.siteId === site.id) {
      if (r.enabled && !r.cameraIds?.length) r.cameraIds = [...aiCams];
      if (off) r.enabled = false;
    }
  }
  for (const c of data.cameras) if (c.ai) delete c.ai.enabled;
  for (const s of Object.values(data.siteSettings)) delete s.analysis?.enabled;
  data.aiByRules = true;
}
// A camera's own "Double-check alerts" is gone with the second look (analyzer.js: a match is alerted at once).
for (const c of data.cameras) if (c.ai?.detect) delete c.ai.detect.verify;
// Upgrade to a larger catalog of built-in rules (rules-catalog.js CATALOG_V, RULES_ADDED): every site gets the rules
// added since this database last saw the catalog, once, off and with no camera ticked.
const catalogV = data.rulesCatalogV || 1;
if (catalogV < CATALOG_V) {
  for (const site of data.sites) if (!site.serverId) for (const r of DEFAULT_RULES) { // a site on its own server has its rules there
    if ((RULES_ADDED[r.key] || 1) > catalogV && !data.rules.some(x => x.siteId === site.id && x.key === r.key)) data.rules.push({ ...structuredClone(r), id: uid('r_'), siteId: site.id, cameraIds: [] });
  }
  data.rulesCatalogV = CATALOG_V;
}
// Upgrade to cases that hold several alerts (case.alertIds, the one place a case's alerts are named; alerts.js
// caseMap): a case made from one alert (its alertId) holds that alert.
for (const c of data.cases) if (!Array.isArray(c.alertIds)) { c.alertIds = c.alertId ? [c.alertId] : []; delete c.alertId; }
main.save(0);

export const db = main.data;
// The cameras of the sites that run on their own servers, as this console last heard of them (servers.js, every
// health check): camId -> { siteId, name, serverId }. Not stored: they are the site servers' own records. The camera scope of
// a user (auth.js) and the video sockets (index.js) know a camera of such a site by it.
export const remoteCams = new Map();
export const observations = obs.data;
export const saveDb = d => main.save(d);
// Writes db.json now and throws when that fails (a settings save is confirmed only once it is on disk: api.js
// commit). The retry timer then keeps trying for the other unsaved changes.
export function commitDb() {
  try { main.flush(true); } catch (e) { main.save(10000); throw e; }
}
export const saveObs = () => obs.save(15000);
export const vehicleLog = vstore.data;
export const saveVehicles = () => vstore.save(15000);
export const faceDb = fstore.data;
export const saveFaces = () => fstore.save(2000);
export const posLog = pstore.data;
export const savePos = () => pstore.save(2000);
// What a site owns in the stores, as site-move.js hands it to a server of its own: every list whose records carry
// their site, by the name it has there ([the store's data, its key]: the lists are replaced, never changed in place),
// and db.json's boxes with one entry per site. The same lists and boxes each site's own files hold (Store).
export const SITE_LISTS = { ...Object.fromEntries(main.lists.map(k => [k, [main.data, k]])), observations: [obs.data, 'items'], visits: [vstore.data, 'visits'], pos: [pstore.data, 'items'], people: [fstore.data, 'people'] };
export const SITE_BOXES = main.boxes;
export const DEFAULTS = SITE_DEFAULTS;
export const AUTH_DEFAULTS = SERVER_DEFAULTS.auth;

// Who is acting: set for the length of a request by the sign-in check (auth.js), so every audit() call made while
// handling it names the signed-in user and their address without being told.
export const actor = new AsyncLocalStorage();
// The one log of what happened (Admin Panel → Security & audit logs). type: 'activity' (a change made in the
// console) or a security event such as 'login', 'login-failed', 'user', 'role' (auth.js, accounts.js, admin.js).
// user: who did it, when it is not the request's signed-in user ('system' outside a request).
export function audit(msg, user, { type = 'activity', ip } = {}) {
  const who = actor.getStore();
  db.audit.unshift({ t: Date.now(), msg, type, user: user || who?.username || 'system', ip: ip ?? who?.ip ?? '' });
  if (db.audit.length > 5000) db.audit.length = 5000;
  saveDb();
}

export function flushAll(strict = false) { for (const st of [main, obs, vstore, fstore, pstore]) st.flush(strict); }
process.on('exit', () => flushAll());
