// Tiny JSON-file store. Two files: db.json (config, alerts, cases...) and observations.json
// (high-volume AI frame descriptions), in the storage folder's database/ subfolder (storage.js). Writes are
// debounced, atomic and flushed to disk, and keep the previous version as .bak.
// First: instance.js checks for a running copy with top-level await, and only modules that import it wait for
// that check. This store writes db.json on load and on exit, so it must never load in a second copy.
import './instance.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { DB_DIR } from './config.js';
import { initStorage, loadJson, writeFileAtomic } from './storage.js';
import { DEFAULT_RULES } from './rules-catalog.js';

initStorage();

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
  analysis: {
    enabled: true,
    defaultIntervalSec: 20,
    motionGate: true,
    motionThreshold: 4,       // % mean pixel change needed to spend an AI call
    heartbeatSec: 300,        // analyze at least this often even without motion
    maxConcurrent: 2,
    frameWidth: 768,
    retentionDays: 7,
    maxObservations: 20000
  },
  clips: {
    enabled: true,            // record a video clip for every alert (clips.js)
    seconds: 10,              // clip length from the alert on (5-60)
    stream: 'sub',            // 'sub' (smaller files, less CPU) or 'main' (sharper)
    retentionDays: 30         // clips older than this are deleted
  },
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

// Merge settings defaults so new keys appear after upgrades.
const s = main.data.settings;
for (const k of Object.keys(DEFAULT_SETTINGS)) s[k] = { ...DEFAULT_SETTINGS[k], ...(s[k] || {}) };
if (!main.data.sites.length) main.data.sites.push({ id: uid('s_'), name: 'Main site', address: '' });
if (!main.data.rules.length) main.data.rules = DEFAULT_RULES.map(r => ({ ...r, id: uid('r_'), cameraIds: [] }));
main.save(0);

export const db = main.data;
export const observations = obs.data;
export const saveDb = d => main.save(d);
export const saveObs = () => obs.save(5000);
export const DEFAULTS = DEFAULT_SETTINGS;

export function audit(msg, user = 'admin') {
  db.audit.unshift({ t: Date.now(), msg, user });
  if (db.audit.length > 500) db.audit.length = 500;
  saveDb();
}

export function flushAll(strict = false) { for (const st of [main, obs]) st.flush(strict); }
process.on('exit', () => flushAll());
