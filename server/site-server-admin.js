// Only an administrator can enroll a dedicated site VPS or start a remote
// installation. SSH credentials are transient, never in the database/API view.
import express from 'express';
import crypto from 'node:crypto';
import { db, commitDb, audit } from './db.js';
import { edgeEntry, publicEdge, validateProvision, tokenHash, EDGE_LEASE_MS } from './site-servers.js';
import { testSiteSsh, installSiteSsh } from './site-provision.js';
import { reconcile } from './analyzer.js';
import { restartCamera } from './stream.js';
import { broadcast } from './events.js';

export const siteServerAdmin = express.Router();
siteServerAdmin.use((req, res, next) => req.auth?.admin ? next() : res.status(403).json({ error: 'Administrator required' }));
const error = (res, status, message) => res.status(status).json({ error: message });
const jobs = new Set();
const site = id => db.sites.find(s => s.id === id);
siteServerAdmin.get('/', (req, res) => res.json(db.sites.map(s => ({ id: s.id, name: s.name, cameras: db.cameras.filter(c => c.siteId === s.id).length, server: publicEdge(edgeEntry(s.id)) }))));
function input(req, res) {
  if (!site(req.body.siteId)) { error(res, 404, 'Site not found'); return; }
  try {
    const c = validateProvision(req.body);
    const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    if (new URL(c.origin).host !== host) throw new Error('Use the HTTPS address of this central console');
    return c;
  } catch (e) { error(res, 400, e.message); }
}
siteServerAdmin.post('/test', async (req, res) => {
  const c = input(req, res); if (!c) return;
  try { const hardware = await testSiteSsh(c); res.json({ ok: true, hardware }); }
  catch { error(res, 502, 'SSH test failed. Verify host key, server address, root key access and Linux prerequisites.'); }
});
siteServerAdmin.post('/install', (req, res) => {
  const c = input(req, res); if (!c) return;
  const id = req.body.siteId, old = edgeEntry(id);
  if (jobs.has(id) || old?.active) return error(res, 409, 'A worker is already assigned or installing. Revoke it first if replacement is needed.');
  if (Object.values(db.siteServers || {}).some(e => e.siteId !== id && e.host === c.host && e.port === c.port && e.status !== 'revoked')) return error(res, 409, 'This VPS is already assigned to another site.');
  const token = crypto.randomBytes(32).toString('hex');
  const entry = { siteId: id, host: c.host, port: c.port, user: c.user, model: c.model, tokenHash: tokenHash(token), status: 'installing', createdAt: Date.now(), active: false, detail: 'Building the worker and installing the local models' };
  db.siteServers ||= {}; db.siteServers[id] = entry;
  try { commitDb(); } catch { if (old) db.siteServers[id] = old; else delete db.siteServers[id]; return error(res, 503, 'Site server settings could not be stored'); }
  jobs.add(id); audit('Dedicated site VPS installation started: ' + site(id).name);
  installSiteSsh(c, id, token).then(() => {
    if (edgeEntry(id) !== entry || entry.status === 'revoked') return;
    if (!entry.active) { entry.status = 'waiting for worker'; entry.detail = 'Installation finished; waiting for local model and worker heartbeat'; }
    else entry.detail = 'Dedicated monitoring worker connected';
    commitDb();
  }).catch(() => {
    if (edgeEntry(id) !== entry || entry.status === 'revoked') return;
    if (!entry.active) { entry.status = 'installation failed'; entry.detail = 'SSH, package installation, model download or Docker build failed. Check the VPS installation prerequisites and retry.'; }
    try { commitDb(); } catch { /* persistence retries in db.js */ }
  }).finally(() => jobs.delete(id));
  res.status(202).json({ accepted: true, server: publicEdge(entry) });
});
siteServerAdmin.post('/revoke', (req, res) => {
  const id = req.body.siteId, e = edgeEntry(id);
  if (!site(id) || !e) return error(res, 404, 'Site server not found');
  if (jobs.has(id)) return error(res, 409, 'Wait for the installation to finish before revoking');
  const old = { ...e };
  e.tokenHash = ''; e.status = 'revoked'; e.revokedAt = Date.now();
  e.detail = 'Worker revoked. Local monitoring is not resumed until its lease has expired.';
  try { commitDb(); } catch { Object.assign(e, old); return error(res, 503, 'Revocation could not be saved'); }
  audit('Dedicated site VPS revoked: ' + site(id).name); res.json(publicEdge(e));
});
siteServerAdmin.post('/resume-central', (req, res) => {
  const id = req.body.siteId, e = edgeEntry(id);
  if (!site(id) || !e) return error(res, 404, 'Site server not found');
  if (e.status !== 'revoked' || (e.active && Date.now() - e.revokedAt < EDGE_LEASE_MS)) return error(res, 409, 'Revoke the worker and wait ten minutes for its monitoring lease to expire.');
  delete db.siteServers[id];
  try { commitDb(); } catch { db.siteServers[id] = e; return error(res, 503, 'Central monitoring could not be resumed'); }
  for (const c of db.cameras.filter(c => c.siteId === id)) restartCamera(c.id);
  reconcile(); broadcast('config', { siteId: id, what: 'site-server' }); audit('Dedicated site VPS removed: ' + site(id).name);
  res.json({ ok: true });
});
