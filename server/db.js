// Tiny JSON-file store. Three files: db.json (config, alerts, cases...), observations.json
// (high-volume AI frame descriptions) and faces.json (face recognition), in the storage folder's database/
// subfolder (storage.js). Writes are debounced, atomic and flushed to disk, and keep the previous version as .bak.
// First: instance.js checks for a running copy with top-level await, and only modules that import it wait for
// that check. This store writes db.json on load and on exit, so it must never load in a second copy.
import './instance.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { DB_DIR } from './config.js';
import { initStorage, loadJson, writeFileAtomic } from './storage.js';
import { DEFAULT_RULES } from './rules-catalog.js';

initStorage();

// How many AI agents the settings offer (Settings → AI models → AI agents).
export const AGENT_SLOTS = 20;
export const uid = (p = '') => p + crypto.randomUUID().replace(/-/g, '').slice(0, 12);

const DEFAULT_SETTINGS = {
  openrouter: {
    apiKey: '',
    model: 'google/gemini-3.1-flash-lite', // vision model used for camera analysis
    chatModel: '',                         // optional text model for search re-ranking / summaries ('' = same as model)
    maxTokens: 900,
    temperature: 0.1,
    jsonMode: true,
    referer: 'http://localhost'
  },
  // Direct AI providers (providers.js), used by models named "<provider>:<model>"; OpenRouter is openrouter above.
  providers: {
    openai: { apiKey: '', baseUrl: 'https://api.openai.com/v1', label: '' }, // any OpenAI-compatible server
    google: { apiKey: '' },
    anthropic: { apiKey: '' }
  },
  analysis: {
    enabled: true,
    defaultIntervalSec: 20,
    motionGate: true,
    motionThreshold: 4,       // % mean pixel change needed to spend an AI call
    heartbeatSec: 300,        // analyze at least this often even without motion
    verifyMatches: true,      // second look at the frame before a rule match becomes an alert (analyzer.js verifyMatch)
    frameWidth: 768,
    retentionDays: 7,
    maxObservations: 20000
  },
  faces: {
    enabled: false,           // face recognition (faces.js); runs locally, no AI key needed
    cameraIds: [],            // cameras to watch; none = every enabled camera
    stream: 'main',           // 'main' (sharper faces) or 'sub' (less CPU)
    fps: 1,                   // frames per second checked per camera
    frameWidth: 1280,
    workers: 0,               // face worker threads; 0 = automatic (a quarter of the CPU cores, 1-4)
    minFacePx: 40,            // smaller faces are ignored: too few pixels to recognize reliably
    detectScore: 0.75,        // face detector confidence (0-1)
    matchThreshold: 0.4,      // cosine similarity that counts as the same person (SFace: 0.36 and up)
    alertCooldownSec: 300,    // one watchlist alert per person per this many seconds
    sightingGapSec: 60,       // a person seen again on the same camera within this time is the same visit
    retentionDays: 30         // sightings of people not on the watchlist are kept this long
  },
  clips: {
    enabled: true,            // record a video clip for every alert (clips.js)
    preSeconds: 10,           // video kept from before the analyzed frame (0-30; clips.js pre-roll buffer)
    seconds: 10,              // video recorded after the alert is raised (5-60)
    stream: 'main',           // 'main' (HD, 15 fps, smooth) or 'sub' (smaller files, 6 fps)
    retentionDays: 30         // clips older than this are deleted
  },
  recording: {
    enabled: true,            // record cameras without DVR/NVR playback on this PC (recorder.js), for Playback
    retentionDays: 7,         // recordings older than this are deleted
    minFreeGB: 20             // the oldest recordings go first when the disk has less free than this
  },
  // AI agents (analyzer.js): AGENT_SLOTS slots, each a model that takes camera frames; filled in below.
  // mode 'auto': the analyzer picks how many agents (up to maxAgents) and splits the cameras between them;
  // 'manual': each agent's own on/off and camera ticks decide.
  agents: { mode: 'auto', maxAgents: 20, slots: [] },
  notifications: { browser: true, minSeverity: 'info', webhookUrl: '', telegramToken: '', telegramChatId: '' },
  security: { passwordHash: '' }
};

class Store {
  constructor(name, defaults) {
    this.name = name;
    this.timer = null;
    this.failing = false;
    this.data = { ...structuredClone(defaults), ...(loadJson(this.file) || {}) };
  }
  // Follows the storage folder when it moves (storage.js).
  get file() { return path.join(DB_DIR, this.name); }
  save(delay = 400) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), delay);
  }
  // A failed write (disk full, drive removed) is retried every 10 s and never loses the data in memory.
  // strict: throw instead (storage.js, when it switches folders).
  flush(strict = false) {
    clearTimeout(this.timer);
    try {
      writeFileAtomic(this.file, JSON.stringify(this.data), { backup: true });
      if (this.failing) console.log(`${this.file} saved again.`);
      this.failing = false;
    } catch (e) {
      if (strict) throw e;
      if (!this.failing) console.error(`Could not save ${this.file} (${e.code || e.message}). Retrying every 10 s.`);
      this.failing = true;
      this.timer = setTimeout(() => this.flush(), 10000);
    }
  }
}

const main = new Store('db.json', {
  sites: [], recorders: [], cameras: [], rules: [], alerts: [], cases: [], plates: [], audit: [],
  settings: DEFAULT_SETTINGS, usage: { calls: 0, errors: 0, promptTokens: 0, completionTokens: 0, cost: 0, byDay: {} }
});
const obs = new Store('observations.json', { items: [] });
// Face recognition: people with their face signatures and sightings (faces.js). Kept apart from db.json because
// the signatures are bulky and change with every recognized face.
const fstore = new Store('faces.json', { people: [], seq: 0 });

// Merge settings defaults so new keys appear after upgrades.
const s = main.data.settings;
for (const k of Object.keys(DEFAULT_SETTINGS)) s[k] = { ...DEFAULT_SETTINGS[k], ...(s[k] || {}) };
// AI agents: always AGENT_SLOTS slots. On upgrade the first one takes over the old single-model setup
// (default vision model, all cameras, the old "Max AI calls at the same time").
const oldCalls = s.analysis.maxConcurrent; delete s.analysis.maxConcurrent;
const oldSlots = Array.isArray(s.agents.slots) ? s.agents.slots : [];
s.agents.slots = Array.from({ length: AGENT_SLOTS }, (_, i) => ({
  id: 'a' + (i + 1), name: 'Agent ' + (i + 1), enabled: false, model: '', cameraIds: [], calls: 1,
  ...(i === 0 && !oldSlots.length ? { enabled: true, calls: oldCalls || 2 } : {}), ...(oldSlots[i] || {})
}));
// A new install starts with one site. After that the owner may delete every site, so it is never re-created.
if (!main.data.sitesSeeded) { if (!main.data.sites.length) main.data.sites.push({ id: uid('s_'), name: 'Main site', address: '' }); main.data.sitesSeeded = true; }
if (!main.data.rules.length) main.data.rules = DEFAULT_RULES.map(r => ({ ...r, id: uid('r_'), cameraIds: [] }));
main.save(0);

export const db = main.data;
export const observations = obs.data;
export const saveDb = d => main.save(d);
export const saveObs = () => obs.save(5000);
export const faceDb = fstore.data;
export const saveFaces = () => fstore.save(2000);
export const DEFAULTS = DEFAULT_SETTINGS;

export function audit(msg, user = 'admin') {
  db.audit.unshift({ t: Date.now(), msg, user });
  if (db.audit.length > 500) db.audit.length = 500;
  saveDb();
}

export function flushAll(strict = false) { for (const st of [main, obs, fstore]) st.flush(strict); }
process.on('exit', () => flushAll());
