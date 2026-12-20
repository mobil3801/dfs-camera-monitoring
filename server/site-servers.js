// Durable ownership of a site's rule engine. No automatic fallback to central/cloud
// inference: a disconnected site server must be shown as unavailable, not quietly billed.
import crypto from 'node:crypto';
import { db, siteSettings, posLog } from './db.js';

export const EDGE_HEARTBEAT_MS = 5000;
export const EDGE_OFFLINE_MS = 30000;
export const EDGE_LEASE_MS = 10 * 60 * 1000;
export const edgeWorker = !!process.env.DFS_EDGE_TOKEN;
const port = Number(process.env.DFS_EDGE_OLLAMA_PORT || 11434);
export const localVisionUrl = `http://127.0.0.1:${Number.isInteger(port) && port > 0 && port <= 65535 ? port : 11434}`;
let workerLease = 0;
export const setWorkerLease = until => { workerLease = until; };
export const workerLeaseValid = () => !edgeWorker || Date.now() < workerLease;
export const edgeEntry = id => db.siteServers?.[id];
export const edgeAssigned = id => !edgeWorker && !!edgeEntry(id)?.active;
export const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');
export function tokenMatches(entry, token) {
  if (!entry?.tokenHash || !/^[a-f0-9]{64}$/.test(String(token))) return false;
  const hash = tokenHash(token);
  return entry.tokenHash.length === hash.length && crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(entry.tokenHash));
}
const runtimes = new Map();
export const edgeRuntime = id => runtimes.get(id);
export function setEdgeRuntime(id, r) {
  if (!r || typeof r !== 'object' || !r.engine || !r.agents || !r.cameras) return;
  const cams = new Set(db.cameras.filter(c => c.siteId === id).map(c => c.id)), rules = new Set(db.rules.filter(r => r.siteId === id).map(r => r.id));
  const scoped = obj => Object.fromEntries(Object.entries(obj || {}).filter(([k]) => cams.has(k)));
  runtimes.set(id, { ...r, cameras: scoped(r.cameras), agents: Object.fromEntries(Object.entries(r.agents).filter(([k]) => rules.has(k)).map(([k, a]) => [k, { ...a, cameras: scoped(a.cameras) }])) });
}
export const edgeOnline = (entry, now = Date.now()) => !!entry?.lastSeen && now - entry.lastSeen < EDGE_OFFLINE_MS;
export function publicEdge(entry) {
  if (!entry) return null;
  const { siteId, host, port, user, model, status, active, lastSeen, version, detail, hardware, cameras, createdAt, revokedAt } = entry;
  return { siteId, host, port, user, model, status, active: !!active, online: edgeOnline(entry), lastSeen, version, detail, hardware, cameras, createdAt, revokedAt, resumeAt: active && revokedAt ? revokedAt + EDGE_LEASE_MS : 0 };
}
export function edgeConfig(id, model) {
  const site = db.sites.find(s => s.id === id);
  if (!site) throw new Error('Site not found');
  const settings = structuredClone(siteSettings(id));
  // Copy only the local model configuration. Never export a cloud AI key, POS
  // token, notification credential, user, session, or another site's data.
  settings.openrouter = { ...settings.openrouter, apiKey: '', model: 'openai:' + model, chatModel: 'openai:' + model, thinking: false };
  settings.providers = { openai: { apiKey: '', baseUrl: 'http://127.0.0.1:11434/v1', label: 'Local vision' }, google: { apiKey: '' }, anthropic: { apiKey: '' } };
  settings.agents = { models: {} };
  settings.notifications = { browser: false, minSeverity: 'critical', webhookUrl: '', telegramToken: '', telegramChatId: '' };
  // Face recognition has its own enrollment/identity store; it is not transferred
  // by the alert-rule worker. The central service retains that feature.
  settings.faces.enabled = false;
  settings.pos.token = '';
  const own = x => x.siteId === id;
  return { site, settings, cameras: db.cameras.filter(own), recorders: db.recorders.filter(own),
    rules: db.rules.filter(own), plates: db.plates.filter(own),
    pos: posLog.items.filter(p => own(p) && p.t > Date.now() - 10 * 60e3).slice(0, 1000) };
}
export function validateProvision(input) {
  const host = String(input.host || '').trim(), user = String(input.user || '').trim(), model = String(input.model || '').trim();
  const port = Number(input.port || 22), origin = new URL(String(input.origin || ''));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(host) || host.includes('..') || host.endsWith('.')) throw new Error('Enter a server hostname or IP address');
  if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(user)) throw new Error('Enter a valid SSH username');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SSH port');
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Enter the central console HTTPS origin (no path)');
  if (!/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(model) || /(?:[:.-]cloud|^https?:)/i.test(model)) throw new Error('Enter an Ollama vision model name');
  const key = String(input.privateKey || ''), hostKey = String(input.hostKey || '').trim();
  if (!/^-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----\r?\n/.test(key) || key.length > 20000) throw new Error('Paste an unencrypted SSH private key');
  if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/.test(hostKey)) throw new Error('Paste the verified SSH host public key (type and base64 only)');
  return { host, port, user, model, origin: origin.origin, key, hostKey };
}
