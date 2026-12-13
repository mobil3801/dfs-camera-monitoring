// Tiny JSON-file store. Two files: db.json (config, alerts, cases...) and observations.json
// (high-volume AI frame descriptions). Writes are debounced and atomic (tmp file + rename).
// First: instance.js checks for a running copy with top-level await, and only modules that import it wait for
// that check. This store writes db.json on load and on exit, so it must never load in a second copy.
import './instance.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, FRAMES_DIR } from './config.js';
import { DEFAULT_RULES } from './rules-catalog.js';

fs.mkdirSync(FRAMES_DIR, { recursive: true });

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
  notifications: { browser: true, minSeverity: 'info', webhookUrl: '', telegramToken: '', telegramChatId: '' },
  security: { passwordHash: '' }
};

class Store {
  constructor(file, defaults) {
    this.file = path.join(DATA_DIR, file);
    this.timer = null;
    let data = {};
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    this.data = { ...structuredClone(defaults), ...data };
  }
  save(delay = 400) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), delay);
  }
  flush() {
    clearTimeout(this.timer);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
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

export function flushAll() { main.flush(); obs.flush(); }
process.on('exit', flushAll);
