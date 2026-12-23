// REST API. Secrets (camera/recorder passwords, API keys) never leave the server unmasked.
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { db, observations, vehicleLog, faceDb, posLog, saveDb, commitDb, saveObs, saveVehicles, saveFaces, savePos, uid, audit, flushAll, DEFAULTS, SETTING_LIMITS, siteSettings, shareFaces, siteUsage, initSite, syncRules, followsMain, mainSiteName, mainMovedTo, RULE_OWN, heldSites, camDetect, aiWatched, cleanDetect, cleanHeartbeat, SENSITIVITIES, LOOK_MODES, mergeSection } from './db.js';
import { storageStatus, browse, checkTarget, moveStorage, moveSiteFiles } from './storage.js';
import { siteDir, storedPath, SEVERITIES, CLIP_DAYS_LOCK, CLIP_AFTER_SEC, ALERT_DAYS, PLATE_DAYS, FACE_DAYS, VERSION, BUILD, SITE_SERVER } from './config.js';
import { clipDays, heldNow } from './clips.js';
import { BRANDS, recorderUrl, maskUrl, unmaskUrl, retargetUrl, publicBrands, remoteSteps, typedAddress } from './brands.js';
import { findRecorder, tcpCheck } from './find-recorder.js';
import { grabOnce, sourceFor, snapshotUrl, liveSources, rtspOverHttp, latestFrame, restartCamera, restartProfile, cameraStatus, pipelineStats } from './stream.js';
import { trackStatus } from './track.js';
import { relayName, relayStatus } from './relay.js';
import { INSTANCE_ID } from './instance.js';
import * as onvif from './onvif.js';
import { listModels, resetModels, chat, parseJson, testKey, keyInfo, usageRows, hasKey, openRouterModels, checkPictures } from './openrouter.js';
import { PROVIDERS, ALL_PROVIDERS, providerModels, providerConfig, splitModel } from './providers.js';
import { analyzeNow, reconcile, aiStatus, shadowReport, applyReport, rulesFor, readsPlates, readRuleText, localCheck, staleReading, plateWatch, normPlate } from './analyzer.js';
import { sseHandler, broadcast } from './events.js';
import { once, digest, sameHost, paged, clamp, masked, isMasked, mapLimit, text } from './shared.js';
import { requireAuth, sameOrigin, bad, denied } from './auth.js';
import { accounts, meView } from './accounts.js';
import { admin } from './admin.js';
import { noteReport, systemStatus } from './metrics.js';
import { retune } from './detector.js';
import { findServer, plan, pushSite, emptyServer } from './servers.js';
import { missingFiles, takeFile, importSite, reach } from './site-move.js';
import { withRemoteSites } from './forward.js';
import { ensureModels } from './models.js';
import { RULE_GROUPS } from './rules-catalog.js';
import { cleanZones } from './zones.js';
import { purgeGoneSites } from './purge.js';
import { heldAlerts, alertsOut, alertOut, acted as actedBy, setAck, setVerdict } from './alerts.js';
import { posIngest, newPosToken, POS_KEYS } from './pos.js';
import { buildReport } from './reports.js';
import { clock, dayOf, addDays, dayStart, fmtFull, fmtT } from '../public/js/time.js';
import { facesStatus, restartFaces, watchesFaces, personView, findPerson, displayName, updatePerson, removePerson, removeSighting, mergePeople, enroll, similarPeople, facesAround, renumber } from './faces.js';

export const api = express.Router();
api.use(express.json({ limit: '2mb' }));
// Express 5 leaves req.body unset on a request without a JSON body: every route below reads an object.
api.use((req, res, next) => { if (!req.body || typeof req.body !== 'object') req.body = {}; next(); });
// What the API answers is the state of this moment: no browser or proxy keeps a copy.
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
const find = (list, id) => list.find(x => x.id === id);
// The site a request is about: every call from the console carries the selected site as ?siteId= (public/js/core.js
// api()). Each site is independent, so settings, rules, watchlists, cases, search and AI calls act on that site only.
const siteId = req => String(req.query.siteId || '');
// A site in the switch to its own server (site-move.js: some seconds) takes no change: it would be lost on the way.
const isHeld = (id, res) => heldSites.has(id) && (bad(res, `${find(db.sites, id)?.name || 'This site'} is being switched to its own server right now. Try again in a minute.`, 409), true);
const needSite = (req, res) => find(db.sites, siteId(req)) || (bad(res, 'Pick a site first (the site button in the sidebar).'), null);
// A settings or camera change is confirmed only once db.json is written (db.js commitDb). When the write fails,
// undo() puts the old values back, so memory and disk still agree, and the request is answered with the error.
function commit(res, undo) {
  try { commitDb(); return true; }
  catch (e) { undo(); bad(res, `Not saved: the database file could not be written (${e.code || e.message}). Nothing was changed. Check the storage folder (Settings → Local storage) and save again.`, 500); return false; }
}
// A list's ?limit=: a positive whole number up to max, else the list's default.
const lim = (v, def, max = 5000) => { const n = Math.floor(Number(v)); return n > 0 ? Math.min(n, max) : def; };
// A secret field left blank or sent back masked keeps the stored secret.
const kept = v => v === undefined || v === '' || v === '********';
const keepSecret = (incoming, old) => (kept(incoming) ? old : incoming);

// ---------- public views ----------
// snapshot: the recorder has an HTTP snapshot URL, so its cameras can use "Recorder snapshots" for AI. http: it has an
// HTTP live stream URL (its brand's or its own template), which the AI reads when RTSP cannot be reached.
const pubRecorder = r => ({ ...r, password: undefined, hasPassword: !!r.password, onvifChannels: undefined,
  snapshot: r.brand === 'onvif' ? !!r.onvifChannels?.some(c => c.snap) : !!recorderUrl(r, 1, 'snapshot'), http: !!recorderUrl(r, 1, 'httpSub') });
// relay: which profiles the browser can play through go2rtc (relay.js); others use JPEG frames.
// Someone who may watch a camera but not see its setup (no cameras.view) gets what the video pages need, without addresses.
const pubCamera = (c, a) => ({ ...(a.can('cameras.view')
  ? { ...c, url: c.url ? maskUrl(c.url) : '', subUrl: c.subUrl ? maskUrl(c.subUrl) : '', snapUrl: c.snapUrl ? maskUrl(c.snapUrl) : '', httpUrl: c.httpUrl ? maskUrl(c.httpUrl) : '' }
  : { ...pick(c, ['id', 'name', 'siteId', 'area', 'sourceType', 'enabled']), ai: pick(c.ai || {}, ['enabled', 'intervalSec', 'stream']) }),
  live: cameraStatus(c.id), relay: relayStatus().ready ? ['sub', 'main'].filter(p => relayName(c, p)) : [] });
// One site's settings as the browser gets them (a: who asks), plus the server's locks.
function pubSettings(id, a) {
  const s = structuredClone(siteSettings(id));
  s.openrouter.apiKey = masked(s.openrouter.apiKey);
  for (const p of Object.values(s.providers)) p.apiKey = masked(p.apiKey);
  s.notifications.telegramToken = s.notifications.telegramToken ? '********' : '';
  s.pos.token = masked(s.pos.token); // shown whole once, in the answer of the save that made it (PUT /settings posToken)
  if (!a.can('notifications.view', 'notifications.configure')) s.notifications = pick(s.notifications, ['browser', 'minSeverity']); // where alerts are sent is not everyone's to read
  s.clips.retentionDays = clipDays(id); s.clips.retentionLocked = !!CLIP_DAYS_LOCK;
  return s;
}

// ---------- sign-in pages and "My account" (accounts.js; before the sign-in check) ----------
api.use(sameOrigin);
if (!SITE_SERVER) api.use(accounts); // nobody signs in to a site server: its console says who asks (auth.js authOf)

// Answers with this process's random id, so the start lock (instance.js) can tell a port is served by this very app.
api.get('/setup/whoami', (req, res) => res.json({ id: INSTANCE_ID }));
// The version and build this server runs (config.js): the one answer every page, the sign-in screen too, compares
// the code it was loaded with against (public/js/update.js). The event stream's hello carries the same (events.js).
api.get('/version', (req, res) => res.json({ version: VERSION, build: BUILD }));
// The store's POS system sends its transactions here (pos.js posIngest): it signs in with its site's POS token
// (Settings → POS), not with a user account.
api.post('/pos/transactions', posIngest);

api.use(requireAuth);

// ---------- who may call what ----------
// Every route below is listed here with the permissions that open it (any one of them; permissions.js). A route
// that is not listed answers 404 to everyone, so a new route cannot be forgotten open. 'site': the selected site
// (?siteId=) must be one the user has whole, because the route reads or changes what belongs to the site itself.
// Which cameras' records a user gets is decided in the routes (scope, auth.js): what they may not see is "not found".
const ANY = null; // every signed-in user; the route itself answers by scope
const CAM_SETUP = ['cameras.create', 'cameras.edit'], SITE_CONFIG = ['ai.configure', 'watchlist.configure', 'recordings.configure', 'notifications.configure', 'alerts.configure'];
const ROUTES = [
  ['GET', '/events', ANY], ['GET', '/bootstrap', ANY], ['GET', '/status', ANY], ['POST', '/client-report', ANY],
  ['GET', '/hub/info', ANY], ['POST', '/hub/models', ANY], ['POST', '/hub/tune', ANY], // a site server's own, for its console alone (hubOnly below)
  ['POST', '/hub/reach', ANY], ['POST', '/hub/files', ANY], ['PUT', '/hub/file', ANY], ['POST', '/hub/site', ANY], // ...and its console's site handed over to it (site-move.js)
  ['POST', '/sites', ['settings.create']], ['PUT', '/sites/:id', ['settings.edit']], ['POST', '/sites/:id/move', ['settings.configure']], ['DELETE', '/sites/:id', ['settings.delete']],
  ['GET', '/recorders', ['cameras.view']], ['POST', '/recorders', ['cameras.create']], ['POST', '/recorders/test', CAM_SETUP], ['PUT', '/recorders/:id', ['cameras.edit']],
  ['DELETE', '/recorders/:id', ['cameras.delete']], ['POST', '/recorders/:id/scan', CAM_SETUP], ['POST', '/recorders/:id/import', ['cameras.create']],
  ['POST', '/onvif/discover', ['cameras.create']],
  ['GET', '/cameras', ANY], ['POST', '/cameras', ['cameras.create']], ['POST', '/cameras/test', CAM_SETUP], ['PUT', '/cameras/:id', ['cameras.edit']],
  ['DELETE', '/cameras/:id', ['cameras.delete']], ['GET', '/cameras/:id/snapshot', ['live.view', 'ai.edit', 'cameras.view']], ['POST', '/cameras/:id/analyze', ['ai.edit']],
  ['GET', '/rules', ['ai.view']], ['POST', '/rules', ['ai.create'], 'site'], ['PUT', '/rules/:id', ['ai.edit']], ['DELETE', '/rules/:id', ['ai.delete']], ['GET', '/rules/active/:camId', ANY],
  ['GET', '/alerts', ['alerts.view', 'recordings.view']], ['PUT', '/alerts/:id', ['alerts.edit']], ['POST', '/alerts/:id/comments', ['alerts.edit']], ['POST', '/alerts/resolve-all', ['alerts.edit']], ['POST', '/alerts/mark', ['alerts.edit']],
  ['DELETE', '/alerts/:id', ['alerts.delete']], ['POST', '/alerts/delete', ['alerts.delete']], ['POST', '/alerts/:id/report', ['cases.create']],
  ['GET', '/observations', ['events.view']], ['POST', '/search', ['events.view']], ['POST', '/ask', ['ai.view']],
  ['GET', '/faces', ['watchlist.view']], ['GET', '/alerts/:id/faces', ['watchlist.view']], ['POST', '/faces/enroll', ['watchlist.create'], 'site'], ['GET', '/faces/:id', ['watchlist.view']], ['GET', '/faces/:id/similar', ['watchlist.view']], ['PUT', '/faces/:id', ['watchlist.edit']],
  ['DELETE', '/faces/:id', ['watchlist.delete']], ['DELETE', '/faces/:id/sightings/:t', ['watchlist.delete']], ['POST', '/faces/:id/merge', ['watchlist.edit']],
  ['GET', '/cases', ['cases.view']], ['POST', '/cases', ['cases.create']], ['PUT', '/cases/:id', ['cases.edit']], ['DELETE', '/cases/:id', ['cases.delete']],
  ['GET', '/plates', ['watchlist.view']], ['POST', '/plates', ['watchlist.create'], 'site'], ['DELETE', '/plates/:id', ['watchlist.delete']],
  ['GET', '/vehicles', ['events.view']], ['GET', '/vehicles/:plate', ['events.view']], ['GET', '/analytics', ['analytics.view']], ['GET', '/reports', ['alerts.view']],
  ['GET', '/settings', ANY], ['PUT', '/settings', SITE_CONFIG, 'site'],
  ['POST', '/ai/providers/:p/test', ['ai.configure'], 'site'], ['GET', '/openrouter/models', ['ai.configure'], 'site'], ['POST', '/openrouter/models/check', ['ai.configure'], 'site'], ['POST', '/openrouter/test', ['ai.configure'], 'site'], ['GET', '/ai/usage', ['ai.configure'], 'site'], ['GET', '/ai/shadow', ['ai.configure'], 'site'],
  ['POST', '/notifications/test', ['notifications.configure'], 'site'],
  ['GET', '/storage', ['settings.view']], ['GET', '/storage/browse', ['settings.configure']], ['POST', '/storage/check', ['settings.configure']], ['POST', '/storage/move', ['settings.configure']]
].map(([method, route, perms, site]) => ({ method, re: new RegExp('^' + route.replace(/:\w+/g, '[^/]+') + '$'), perms, site }));
api.use((req, res, next) => {
  if (req.path.startsWith('/admin/')) return next(); // admin.js names each route's permission itself
  const rule = ROUTES.find(r => r.method === req.method && r.re.test(req.path)), id = siteId(req);
  if (!rule) return bad(res, 'Not found', 404);
  if (rule.perms && !req.auth.can(...rule.perms)) return denied(res);
  if (id && find(db.sites, id) && !(rule.site ? req.auth.scope.site(id) : req.auth.scope.sees(id))) return denied(res);
  if (req.method !== 'GET' && isHeld(id, res)) return;
  next();
});
// AI and camera settings live here, on the server, and nowhere else. A change to how a site is set up (its settings,
// cameras, rules, plate watchlist, recorders, or the sites themselves) is applied to the running engine by its route
// and told to every open browser as a 'config' event, so all of them show the same settings (public/js/app.js
// syncConfig). by: the tab that made the change (the X-Client header, core.js), which already shows it.
const CONFIG_PATHS = /^\/(settings|cameras|rules|plates|recorders|sites)(\/|$)/, NOT_CONFIG = /\/(test|scan|analyze|connect)$/;
api.use((req, res, next) => {
  if (req.method !== 'GET' && CONFIG_PATHS.test(req.path) && !NOT_CONFIG.test(req.path)) res.on('finish', () => {
    if (res.statusCode < 300) broadcast('config', { siteId: req.path.startsWith('/sites') ? '' : siteId(req), what: req.path.split('/')[1], by: String(req.get('x-client') || '').slice(0, 40) });
  });
  next();
});
api.use('/admin', admin);
// Scope helpers: sc(req) is the user's camera scope. A record the user may not see is answered like one that does
// not exist.
const sc = req => req.auth.scope;
const camOf = (req, res) => { const c = find(db.cameras, req.params.id); if (c && sc(req).cam(c.id)) return c; bad(res, 'Not found', 404); return null; };
const alertOf = (req, res) => { const a = find(db.alerts, req.params.id); if (a && sc(req).rec(a)) return a; bad(res, 'Not found', 404); return null; };
// The alerts a request names by id (a batch, a case's alerts), each once: the ones the user may see.
const alertsById = (req, ids) => [...new Set((Array.isArray(ids) ? ids : []).map(String))].map(id => find(db.alerts, id)).filter(a => a && sc(req).rec(a));
// What belongs to a site as a whole (its recorders, rules, watchlists) needs the whole site.
const wholeSite = (req, res, id) => sc(req).site(id) || (denied(res), false);
// A camera may only use a recorder (its address and login) of a site the user has whole.
// A recorder's cameras are at its site: a site's recorders and cameras are moved, handed to a server of its own and
// deleted together. Why a camera cannot be this recorder's (null = it can): a recorder the user may not see is "not
// found"; one at another site says how its cameras are moved.
function recorderProblem(req, cam) {
  const r = cam.recorderId && find(db.recorders, cam.recorderId);
  if (!r) return null;
  if (!sc(req).site(r.siteId)) return { msg: 'Not found', code: 404 };
  return r.siteId === cam.siteId ? null : { code: 400, msg: `${r.name} is at ${find(db.sites, r.siteId)?.name || 'another site'}, and a recorder's cameras are at its site. To move them, change the recorder's site (DVR / NVR & Cameras → DVR / NVR → Edit): its cameras go with it.` };
}
// What the server keeps per camera id (tracks, AI workers), for the cameras this user may see only.
const ownCams = (req, byCam) => Object.fromEntries(Object.entries(byCam || {}).filter(([id]) => sc(req).cam(id)));
// A site's AI status (analyzer.js aiStatus) with only this user's cameras in it.
const aiOf = (req, id) => { const s = aiStatus(id); return { ...s, cameras: ownCams(req, s.cameras), agents: Object.fromEntries(Object.entries(s.agents).map(([k, g]) => [k, { ...g, cameras: ownCams(req, g.cameras) }])) }; };

api.get('/events', sseHandler);
// A browser's own trouble (a script error, live video that stalled: public/js/core.js report()), for the System
// tab and the server log (metrics.js). At most REPORTS_PER_MIN a minute per user are taken.
const REPORTS_PER_MIN = 20, reportCount = new Map(); // username -> { t, n }
api.post('/client-report', (req, res) => {
  const u = req.auth.user.username, now = Date.now(), c = reportCount.get(u);
  if (!c || now - c.t > 60e3) reportCount.set(u, { t: now, n: 1 }); else if (++c.n > REPORTS_PER_MIN) return res.status(429).end();
  noteReport(u, req.body, req.get('user-agent'));
  res.status(204).end();
});

// siteId: the selected site (the first one when the browser's choice no longer exists); rules, settings, AI status
// and counts are that site's.
// The cameras and recorders of the sites that run on their own servers, and such a site's rules, settings and AI
// state when it is the selected one, come from those servers (forward.js withRemoteSites).
api.get('/bootstrap', async (req, res) => {
  const a = req.auth, s = a.scope, sites = db.sites.filter(x => s.sees(x.id));
  const id = (sites.find(x => x.id === siteId(req)) || sites[0])?.id || '';
  res.json(await withRemoteSites(req, {
    version: VERSION, alertDays: ALERT_DAYS, plateDays: PLATE_DAYS, faceDays: FACE_DAYS, me: meView(a), siteId: id, sites, recorders: a.can('cameras.view') ? db.recorders.filter(r => s.site(r.siteId)).map(pubRecorder) : [], cameras: db.cameras.filter(c => s.cam(c.id)).map(c => pubCamera(c, a)),
    // Without ai.view: only what the video pages need to draw the AI's marks (core.js ruleMarks).
    rules: db.rules.filter(r => r.siteId === id).map(r => (a.can('ai.view') ? r : pick(r, ['id', 'siteId', 'name', 'enabled', 'cameraIds', 'severity']))),
    ruleGroups: RULE_GROUPS, brands: publicBrands(), settings: pubSettings(id, a), ai: aiOf(req, id), aiProviders: ALL_PROVIDERS,
    counts: { openAlerts: a.can('alerts.view') ? db.alerts.filter(x => x.siteId === id && x.status === 'open' && s.rec(x)).length : 0 }, relay: relayStatus()
  }));
});

// ---------- a site server's own routes (README "Site servers") ----------
// Answered on a site server only, and only to its console itself (hub.js SYSTEM), never to a user's request sent on.
const hubOnly = (req, res, next) => (SITE_SERVER && req.auth.system ? next() : bad(res, 'Not found', 404));
// What the console's health check reads every few seconds (servers.js poll): the code this server runs, the site it
// holds, its cameras (the console knows a camera of this site by them), its numbers, what it detects with
// (detection: detector.js engineStatus), and its audit lines since ?since=, which the console's own log repeats.
api.get('/hub/info', hubOnly, (req, res) => {
  const st = systemStatus(() => true), since = Number(req.query.since) || 0;
  res.json({ build: BUILD, version: VERSION, site: pick(db.sites[0] || {}, ['id', 'name', 'address']), cameras: db.cameras.map(c => pick(c, ['id', 'name'])),
    now: st.now, warnings: st.warnings, cores: st.host.cores, memTotal: st.host.memTotal, disk: st.host.disk, detection: st.detection, audit: db.audit.filter(x => x.t > since).slice(0, 200) });
});
// Every detector model downloaded and checked now (models.js), so the first alert does not wait for one: the
// install's last step.
api.post('/hub/models', hubOnly, async (req, res) => res.json(await ensureModels()));
// The server's CPU tuning measured and saved now (detector.js retune: tuning.js): the install's "CPU tuning" step,
// and Tune on Admin Panel → System for this server.
// again: false (an install's step): the tuning measured before is kept when there is one.
api.post('/hub/tune', hubOnly, async (req, res) => { try { res.json(await retune({ again: req.body?.again !== false })); } catch (e) { bad(res, e.message, 409); } });
// The console's site handed over to this server (site-move.js): do the site's recorders answer from here, which of
// its stored files are missing here, one file (the request's content), and the site itself taken from what was sent.
const hub = fn => async (req, res) => { try { res.json(await fn(req)); } catch (e) { bad(res, e.message, e.status || 500); } };
api.post('/hub/reach', hubOnly, hub(req => reach(req.body.targets)));
api.post('/hub/files', hubOnly, hub(async req => ({ missing: await missingFiles(req.body.site, req.body.files) })));
api.put('/hub/file', hubOnly, hub(async req => { await takeFile(req, String(req.query.site || ''), String(req.query.kind || ''), String(req.query.path || '')); return { ok: true }; }));
api.post('/hub/site', hubOnly, hub(() => importSite()));
api.get('/status', (req, res) => res.json({ relay: relayStatus(), ai: aiOf(req, siteId(req)), cameras: Object.fromEntries(db.cameras.filter(c => sc(req).cam(c.id)).map(c => [c.id, cameraStatus(c.id)])), pipelines: pipelineStats().filter(p => sc(req).cam(String(p.key).split(':')[0])), tracks: ownCams(req, trackStatus()),
  usage: siteTotals(req, siteId(req)) }));
// A site's AI calls, tokens and cost (its usage counters), as a page may show them: the administrators' only.
function siteTotals(req, site) { return req.auth.admin ? siteUsage(site) : null; }

// ---------- sites ----------
// A site's own fields as sent: texts, the name never empty (the routes refuse that).
const siteFields = b => Object.fromEntries(Object.entries(pick(b, ['name', 'address'])).map(([k, v]) => [k, text(v)]));
// A new site is made like the console's main site (db.js initSite) and runs on this console's server, with all it has.
// serverId: the site is to run on that site server (README "Site servers"): it starts here like any other and the
// console hands it over at once (site-move.js), after which the console keeps only its name, address and server.
api.post('/sites', (req, res) => {
  if (SITE_SERVER) return bad(res, 'A site server holds one site.', 409);
  if (!sc(req).all) return bad(res, 'Only someone with access to all cameras can add a site.', 403); // nobody else would see it
  const f = siteFields(req.body);
  if (!f.name) return bad(res, 'Name is required');
  if (req.body.serverId) {
    const srv = findServer(String(req.body.serverId));
    if (!srv || srv.state !== 'installed') return bad(res, 'Pick a server the app is installed on (Admin Panel → Site servers).');
    const taken = find(db.sites, srv.siteId) || find(db.sites, srv.forSiteId);
    if (taken) return bad(res, `${srv.name} ${srv.siteId === taken.id ? 'runs' : 'is to run'} ${taken.name} already. A site server holds one site.`, 409);
  }
  const s = { id: uid('s_'), ...f };
  db.sites.push(s); initSite(s); audit(`Site added: ${s.name}`);
  if (req.body.serverId) plan(findServer(String(req.body.serverId)), s);
  res.json(s);
});
api.put('/sites/:id', async (req, res) => {
  const s = find(db.sites, req.params.id); if (!s || !sc(req).site(s.id)) return bad(res, 'Not found', 404);
  const f = siteFields(req.body), was = pick(s, ['name', 'address']), srv = s.serverId && findServer(s.serverId);
  if ('name' in f && !f.name) return bad(res, 'Name is required');
  if (isHeld(s.id, res)) return;
  Object.assign(s, f);
  // A site on its own server is named the same there (its notifications carry the name).
  if (srv) try { await pushSite(srv, s); } catch (e) { Object.assign(s, was); return bad(res, e.message, 502); }
  audit(`Site updated: ${s.name}`); res.json(s);
});
// Moves one site into another: its recorders, cameras, alerts, cases, AI observations, plate log, POS transactions,
// people and their face sightings, and its alert rules, each with the moved cameras it has ticked, so they keep watching what they watched
// and never the other site's cameras. The other site's own
// rules, settings and watchlist plates apply to the moved cameras too from then on. The emptied site keeps its
// settings and plates, and its rules when it had no camera to limit them to. The stored pictures and clips go from
// its folder to the other site's (storage.js moveSiteFiles), and the people who come in get the other site's next
// numbers (faces.js renumber): a number is one person's in a site.
// The rules the sites follow (db.js syncRules) are put right at once: the main site moved with its cameras makes the
// other site the main site, whose rules every site goes on following; a rule that comes into the main site as a copy
// of one of its own stays that site's, for the moved cameras, and is given to no other site.
api.post('/sites/:id/move', (req, res) => {
  const from = find(db.sites, req.params.id), to = find(db.sites, req.body.to);
  if (!from || !to || !sc(req).site(from.id) || !sc(req).site(to.id)) return bad(res, 'Not found', 404);
  if (from.id === to.id) return bad(res, 'Pick a different site');
  if (isHeld(from.id, res) || isHeld(to.id, res)) return;
  if (from.serverId || to.serverId) return bad(res, 'A site that runs on its own server keeps its cameras and records there: it cannot be moved into another site, and no site into it.', 409);
  let n = 0;
  const camIds = db.cameras.filter(c => c.siteId === from.id).map(c => c.id);
  // A moved rule's agent keeps the AI model picked for it (settings.agents.models, by rule id, is the site's).
  const models = siteSettings(from.id).agents.models, theirs = siteSettings(to.id).agents.models;
  if (camIds.length) {
    for (const r of db.rules) if (r.siteId === from.id) { r.siteId = to.id; n++; if (models[r.id]) { theirs[r.id] = models[r.id]; delete models[r.id]; } }
    mainMovedTo(from.id, to.id);
  }
  unlinkCameras(camIds, false); // the old site's face recognition forgets them; the moved rules keep them (and are their agents in the new site)
  const people = faceDb.people.filter(p => p.siteId === from.id);
  for (const list of [db.recorders, db.cameras, db.alerts, db.cases, observations.items, vehicleLog.visits, posLog.items, faceDb.people, ...faceDb.people.map(p => p.sightings)]) for (const x of list) if (x.siteId === from.id) { x.siteId = to.id; n++; }
  moveSiteFiles(from.id, to.id); renumber(people);
  syncRules(); reconcile();
  audit(`Site ${from.name} moved into ${to.name}`); flushAll(); // at once: the files are in the other site's folder already
  res.json({ ok: true, moved: n });
});
// Deletes the site with everything of it: its recorders and cameras, and (purge.js) its settings, rules, watchlist
// plates, alerts, cases, AI observations, plate log, POS transactions, people and face sightings, files included. ?everything=1 confirms it for a site that still
// has recorders or cameras.
// A site on its own server is deleted there (the same question first), which leaves that server installed and
// empty, ready for another site. A site server always holds one site: when its site is deleted, it starts a new one.
api.delete('/sites/:id', async (req, res) => {
  const s = find(db.sites, req.params.id); if (!s || !sc(req).site(s.id)) return bad(res, 'Not found', 404);
  if (isHeld(s.id, res)) return;
  if (s.serverId) {
    const srv = findServer(s.serverId);
    let removed = { alerts: 0, observations: 0, faces: 0 };
    if (srv) try { removed = (await emptyServer(srv, s.id, req.query.everything === '1')).removed; }
      catch (e) { if (e.status !== 404) return bad(res, e.status === 409 ? e.message : `${e.message} The site's data is on that server, so it cannot be deleted now. If the server is gone for good, remove it from the list (Admin Panel → Site servers), which takes the site off the console too.`, e.status === 409 ? 409 : 502); delete srv.siteId; } // 404: that server no longer holds this site
    db.sites = db.sites.filter(x => x !== s);
    purgeGoneSites([s.id]);
    audit(`Site deleted: ${s.name}${srv ? `, on the site server ${srv.name}` : ''}`); saveDb();
    return res.json({ ok: true, removed });
  }
  const cams = db.cameras.filter(c => c.siteId === s.id), recs = db.recorders.filter(r => r.siteId === s.id);
  if ((cams.length || recs.length) && req.query.everything !== '1') return bad(res, `${s.name} has ${cams.length} cameras and ${recs.length} recorders. Delete them and all of the site's data too?`, 409);
  dropCameras(cams); db.recorders = db.recorders.filter(r => r.siteId !== s.id);
  db.sites = db.sites.filter(x => x !== s);
  if (SITE_SERVER && !db.sites.length) { const fresh = { id: uid('s_'), name: 'Main site', address: '' }; db.sites.push(fresh); initSite(fresh); }
  const n = purgeGoneSites([s.id]);
  audit(`Site deleted: ${s.name} (${cams.length} cameras, ${recs.length} recorders, ${n.alerts} alerts, ${n.observations} AI observations, ${n.faces} face sightings, ${n.cases} cases, ${n.pos} POS transactions)`);
  saveDb(); res.json({ ok: true, removed: { cameras: cams.length, recorders: recs.length, ...n } });
});

// ---------- recorders (DVR / NVR / multi-channel devices) ----------
const REC_FIELDS = ['name', 'siteId', 'kind', 'brand', 'host', 'rtspPort', 'httpPort', 'onvifPort', 'username', 'channels', 'transport', 'mainTemplate', 'subTemplate', 'snapshotTemplate', 'httpTemplate', 'notes'];
const REC_TEXT = ['name', 'kind', 'brand', 'host', 'username', 'transport', 'mainTemplate', 'subTemplate', 'snapshotTemplate', 'httpTemplate', 'notes'];
function normRecorder(body, old = {}) {
  const r = { ...old, ...pick(body, REC_FIELDS) };
  // Its words are text, whatever a request sends (a template that is not text would break every list of recorders).
  for (const k of REC_TEXT) if (r[k] != null) r[k] = String(r[k]);
  r.password = String(keepSecret(body.password, old.password) || '');
  // A whole address typed as the host (rtsp://user:pass@host:554/path) brings its own login.
  const typed = body.host == null ? {} : typedAddress(body.host);
  if (typed.user) { r.username = typed.user; if (kept(body.password) && typed.pass) r.password = typed.pass; }
  r.channels = Math.max(1, Math.min(128, Number(r.channels) || 1));
  r.host = String(r.host || '').trim().replace(/^\w+:\/\//, '').replace(/\/.*$/, '').replace(/^.*@/, '');
  // "host:port" or "[v6]:port" typed in the host field: the port goes to the field it belongs to.
  const hp = /^\[([^\]]+)\](?::(\d+))?$/.exec(r.host) || /^([^:]+):(\d+)$/.exec(r.host);
  if (hp) { r.host = hp[1]; if (hp[2]) r[r.brand === 'onvif' ? 'onvifPort' : 'rtspPort'] = hp[2]; }
  for (const k of ['rtspPort', 'httpPort', 'onvifPort']) r[k] = Number(r[k]) || BRANDS[r.brand]?.[k] || undefined;
  return r;
}
// Why the recorder's saved password cannot stay with this change ('' = it can). The password belongs to the host it
// was saved for (shared.js sameHost): kept (the field left blank), it is sent neither to another host nor through a
// changed URL template that addresses anything but {host}. Typing the password again lifts both.
// After {host} only a port may come before the path: "{host}:80@other.example" would name other.example.
const TEMPLATE_HOST = /^[a-z][a-z0-9+.-]*:\/\/(?:\{auth\}|\{user\}(?::\{pass\})?@)?\{host\}(?::(?:\{port\}|\{http\}|\d{1,5}))?(?=[/?#]|$)/i;
function recSecretProblem(body, old, next) {
  if (!old.password || !kept(body.password)) return '';
  if (!sameHost(old.host, next.host)) return 'The recorder\'s address changed: enter its password again.';
  if (['mainTemplate', 'subTemplate', 'snapshotTemplate', 'httpTemplate'].some(k => next[k] && next[k] !== old[k] && !TEMPLATE_HOST.test(text(next[k]))))
    return 'A changed URL template must address {host}, for example rtsp://{auth}{host}:{port}/stream. To use another address in it, enter the recorder\'s password again.';
  return '';
}
// Phone apps (Tigersecu, XMeye, TUTK/Kalay, Danale…) connect through the maker's cloud with a device ID such as
// 5XA75FDJ1TXB63P6111A. That closed P2P protocol is not usable here: the server needs an address it can reach,
// so the error gives the brand's remote-access steps (brands.js remoteSteps).
function cloudIdProblem(host, brand) {
  const h = String(host || '');
  if (!/^[A-Za-z0-9]{15,32}$/.test(h) || !/\d/.test(h) || !/[A-Za-z]/.test(h)) return '';
  return `"${h}" is the recorder's cloud (P2P) ID from its phone app. That cloud is closed to other software, so this server connects to the recorder directly. `
    + 'From outside the store: ' + remoteSteps(brand).map((s, i) => `${i + 1}) ${s}`).join(' ');
}
api.get('/recorders', (req, res) => res.json(db.recorders.filter(r => sc(req).site(r.siteId)).map(pubRecorder)));
// A recorder by its id, for someone who has its whole site.
const recOf = (req, res, id = req.params.id) => { const r = find(db.recorders, id); if (r && sc(req).site(r.siteId)) return r; bad(res, 'Not found', 404); return null; };
api.post('/recorders', (req, res) => {
  const r = normRecorder(req.body);
  if (!r.name || !r.host || !BRANDS[r.brand]) return bad(res, 'Name, brand and host are required');
  if (cloudIdProblem(r.host, r.brand)) return bad(res, cloudIdProblem(r.host, r.brand));
  r.siteId = r.siteId || siteId(req) || db.sites[0]?.id; if (!find(db.sites, r.siteId)) return bad(res, 'Add a site first (Settings > Sites)');
  if (!wholeSite(req, res, r.siteId)) return;
  r.id = uid('d_'); r.createdAt = Date.now();
  db.recorders.push(r); audit(`Recorder added: ${r.name} (${BRANDS[r.brand].label}, ${r.host})`); res.json(pubRecorder(r));
});
api.put('/recorders/:id', (req, res) => {
  if (!recOf(req, res)) return;
  const i = db.recorders.findIndex(r => r.id === req.params.id);
  const next = normRecorder(req.body, db.recorders[i]);
  if (!next.name || !next.host || !BRANDS[next.brand]) return bad(res, 'Name, brand and host are required');
  if (!find(db.sites, next.siteId) || !sc(req).site(next.siteId)) return bad(res, 'Not found', 404);
  const was = db.recorders[i].siteId;
  if (next.siteId !== was) {
    if (isHeld(was, res) || isHeld(next.siteId, res)) return;
    if (find(db.sites, next.siteId).serverId) return bad(res, 'A site that runs on its own server has its recorders there: add this recorder at that site instead.', 409);
  }
  const secret = recSecretProblem(req.body, db.recorders[i], next); if (secret) return bad(res, secret);
  if (cloudIdProblem(next.host, next.brand)) return bad(res, cloudIdProblem(next.host, next.brand));
  const rec = db.recorders[i] = next;
  // Its cameras are at its site (recorderProblem): they go with it to another one, each as a camera moved by itself
  // does (PUT /cameras/:id): its old site's rules, face recognition, plate reading and POS registers forget it.
  const moved = rec.siteId === was ? [] : db.cameras.filter(c => c.recorderId === rec.id && c.siteId !== rec.siteId);
  if (moved.length) { unlinkCameras(moved.map(c => c.id)); for (const c of moved) c.siteId = rec.siteId; }
  // ONVIF-imported cameras hold full stream and snapshot URIs: point them at the new host, ports and login
  // (snapshots go to the ONVIF/HTTP port).
  if (rec.brand === 'onvif') {
    const web = { ...rec, rtspPort: rec.onvifPort };
    rec.onvifChannels?.forEach(c => { c.main = retargetUrl(c.main, rec); c.sub = retargetUrl(c.sub, rec); if (c.snap) c.snap = retargetUrl(c.snap, web); });
    db.cameras.filter(c => c.recorderId === rec.id && c.sourceType === 'rtsp').forEach(c => { c.url = retargetUrl(c.url, rec); if (c.subUrl) c.subUrl = retargetUrl(c.subUrl, rec); if (c.snapUrl) c.snapUrl = retargetUrl(c.snapUrl, web); });
  }
  saveDb();
  db.cameras.filter(c => c.recorderId === rec.id).forEach(c => restartCamera(c.id));
  if (rec.siteId !== was) reconcile();
  audit(`Recorder updated: ${rec.name}${rec.siteId === was ? '' : `, moved to ${find(db.sites, rec.siteId).name} with ${moved.length} camera${moved.length === 1 ? '' : 's'}`}`); res.json(pubRecorder(rec));
});
api.delete('/recorders/:id', (req, res) => {
  const r = recOf(req, res); if (!r) return;
  const cams = db.cameras.filter(c => c.recorderId === r.id);
  if (req.query.cameras === 'delete') dropCameras(cams);
  else if (cams.length) return bad(res, `${cams.length} cameras use this recorder. Delete them too?`, 409);
  db.recorders = db.recorders.filter(x => x.id !== r.id); audit(`Recorder deleted: ${r.name}`); saveDb(); res.json({ ok: true });
});

const thumb = jpeg => 'data:image/jpeg;base64,' + jpeg.toString('base64');

// What the AI reads of a recorder channel when its RTSP stream gives no video (stream.js liveSources), in the same
// order: the stream as RTSP over HTTP on the web port, the HTTP live stream, the HTTP snapshot. c: { rtsp (the
// channel's RTSP URL), web (the web port), http, snap (URLs or null) }. One source each, or null when there is none.
const httpSources = c => [
  rtspOverHttp(c.rtsp, c.web) && { type: 'rtsp', url: rtspOverHttp(c.rtsp, c.web), transport: 'http', key: 'tunnel', name: 'RTSP over HTTP' },
  c.http && { type: 'http', url: c.http, key: 'http', name: 'HTTP live stream' },
  c.snap && { type: 'snapshot', url: c.snap, key: 'snapshot', name: 'HTTP snapshot' }
].filter(Boolean);
// A recorder channel as httpSources takes it. An ONVIF recorder's web port is its ONVIF port; its channel's RTSP
// and snapshot URLs come from the device (oc: the channel's onvif.probe entry or the stored one).
const httpChannel = (rec, ch, oc) => rec.brand === 'onvif'
  ? { rtsp: oc?.sub?.uri || oc?.sub, web: rec.onvifPort || 80, http: rec.httpTemplate ? recorderUrl({ ...rec, httpPort: rec.onvifPort || 80 }, ch, 'httpSub') : null, snap: oc?.snap || null }
  : { rtsp: recorderUrl(rec, ch, 'sub') || recorderUrl(rec, ch, 'main'), web: rec.httpPort || 80, http: recorderUrl(rec, ch, 'httpSub'), snap: recorderUrl(rec, ch, 'snapshot') };
// Check each of a channel's HTTP sources (httpSources) for the connection test: a step each, and out[key] = true for
// each that works. Returns the first picture, or null.
async function httpSteps(out, c, width = 640) {
  let first = null;
  for (const src of httpSources(c)) {
    const where = `${src.name} (port ${c.web})`;
    try {
      const { jpeg } = await grabOnce(src, { width, timeoutMs: 12000 });
      out.steps.push({ ok: true, msg: `${where}: works, so ${src.key === 'snapshot' ? 'AI can use "Recorder snapshots" (low bandwidth, for remote links), and reads them once a second while nothing else answers' : 'the AI follows this recorder live over HTTP when RTSP cannot be reached'}` });
      out[src.key] = true; first ||= jpeg;
    } catch (e) { out.steps.push({ ok: false, msg: `${where}: ${e.message} (${src.key === 'snapshot' ? 'needed for AI "Recorder snapshots", and when nothing else answers' : 'needed only when RTSP cannot be reached'})` }); }
  }
  return first;
}
// A channel's first HTTP source that gives a picture (the channel scan, when RTSP fails): { jpeg, key } or null.
async function httpPicture(c, width = 320) {
  for (const src of httpSources(c)) { try { return { jpeg: (await grabOnce(src, { width, timeoutMs: 10000 })).jpeg, key: src.key }; } catch { /* the next one */ } }
  return null;
}

// Test a recorder config (saved or unsaved). With autodetect the server finds the config itself from the address
// and the login (find-recorder.js): the answer's `found` holds the settings to save.
api.post('/recorders/test', async (req, res) => {
  const old = req.body.id ? recOf(req, res, req.body.id) : {}; // a saved recorder lends the test its stored password
  if (!old) return;
  const rec = normRecorder(req.body, old);
  if (!rec.host) return bad(res, 'Host is required');
  const moved = recSecretProblem(req.body, old, rec); if (moved) return bad(res, moved);
  const ch = Number(req.body.channel) || 1;
  const out = { host: rec.host, steps: [] };
  if (cloudIdProblem(rec.host, rec.brand)) { out.error = cloudIdProblem(rec.host, rec.brand); out.steps.push({ ok: false, msg: 'Host is a cloud ID, not an address' }); return res.json(out); }
  if (req.body.autodetect) {
    const f = await findRecorder(rec, { path: typedAddress(req.body.host).path });
    Object.assign(out, { steps: f.steps, ok: f.ok, found: f.found, stream: f.stream, error: f.error });
    if (f.jpeg) out.thumb = thumb(f.jpeg);
    if (f.found) {
      // What the AI reads when RTSP cannot be reached, with the settings found; its picture when RTSP gave none.
      const pic = await httpSteps(out, httpChannel({ ...rec, ...f.found }, 1, f.onvif?.channels[0]));
      if (pic && !out.thumb) out.thumb = thumb(pic);
      if (f.ok) delete out.error;
      else if (!out.tunnel && !out.http && !out.snapshot) { delete out.found; out.error ||= 'The recorder answers, but gave no video and no picture.'; }
    } else if (!f.steps.some(s => s.ok)) out.error += ' Check the address and that this server is on the same network (or VPN / port forward). For a recorder at another site, follow "Connecting from outside the store" on this form.';
    return res.json(out);
  }
  if (rec.brand === 'onvif') {
    try {
      const info = await onvif.probe({ host: rec.host, port: rec.onvifPort || 80, rtspPort: rec.rtspPort, username: rec.username, password: rec.password });
      out.steps.push({ ok: true, msg: `ONVIF: ${info.manufacturer} ${info.model}, ${info.channels.length} channels` });
      out.onvif = { ...info, channels: info.channels.map(c => ({ channel: c.channel, name: c.name, main: { width: c.main.width, height: c.main.height, codec: c.main.codec }, sub: { width: c.sub.width, height: c.sub.height }, snapshot: !!c.snap })) };
      if (info.channels.some(c => c.snap)) out.steps.push({ ok: true, msg: 'ONVIF snapshots available: AI can use "Recorder snapshots" (low bandwidth, for remote links)' });
      const c = info.channels[0];
      if (c) {
        try {
          const { jpeg, info: si } = await grabOnce({ type: 'rtsp', url: c.sub.uri, transport: rec.transport }, { width: 640, timeoutMs: 12000 });
          out.thumb = thumb(jpeg); out.stream = si; out.ok = true;
        } catch (e) {
          // RTSP gives no video: what the AI would read instead (stream.js liveSources).
          out.steps.push({ ok: false, msg: `RTSP: ${e.message}` }); out.error = e.message;
          const pic = await httpSteps(out, httpChannel(rec, 1, c));
          if (pic) out.thumb = thumb(pic);
        }
      }
    } catch (e) { out.steps.push({ ok: false, msg: e.message }); out.error = e.message; }
    return res.json(out);
  }
  const port = rec.rtspPort || 554;
  const reach = await tcpCheck(rec.host, port);
  out.steps.push({ ok: reach, msg: reach ? `Port ${port} on ${rec.host} is reachable` : `Cannot reach ${rec.host}:${port} from this server` });
  if (!reach) {
    // A remote recorder may forward only its web port: RTSP over HTTP, its HTTP live stream or its snapshots still give
    // the AI something to analyze (stream.js liveSources).
    const pic = await httpSteps(out, httpChannel(rec, ch)), live = out.tunnel || out.http, snap = !live && out.snapshot;
    if (pic) out.thumb = thumb(pic);
    out.error = `Cannot reach ${rec.host}:${port}. Check the IP, the RTSP port and that this server is on the same network (or VPN / port forward). For a recorder at another site, follow "Connecting from outside the store" on this form.`
      + (live ? ' Live video in the browser needs RTSP, but the AI can already follow this recorder live over HTTP: import its channels with AI frames from the sub or main stream.'
        : snap ? ' Live video needs RTSP, but the AI can already analyze this recorder over HTTP: import its channels with AI frames from the sub or main stream (it reads the recorder\'s HTTP snapshots once a second while RTSP cannot be reached), or from "Recorder snapshots" (one every 5 s).' : '');
    return res.json(out);
  }
  const url = recorderUrl(rec, ch, 'main'), label = BRANDS[rec.brand]?.label || rec.brand;
  if (!url) return bad(res, 'Pick a brand, or let the server find it');
  try {
    const { jpeg, info } = await grabOnce({ type: 'rtsp', url, transport: rec.transport }, { width: 640, timeoutMs: 15000 });
    out.ok = true; out.thumb = thumb(jpeg); out.stream = info; out.url = maskUrl(url);
    out.steps.push({ ok: true, msg: `${label}: video received${info ? ` (${info.codec} ${info.width}x${info.height})` : ''}` });
  } catch (e) { out.steps.push({ ok: false, msg: `${label}: ${e.message}` }); out.error = e.message; }
  // What the AI reads when RTSP cannot be reached (stream.js liveSources); its picture when RTSP gave none.
  const pic = await httpSteps(out, httpChannel(rec, ch));
  if (pic && !out.thumb) out.thumb = thumb(pic);
  res.json(out);
});

// Probe every channel of a saved recorder.
api.post('/recorders/:id/scan', async (req, res) => {
  const rec = recOf(req, res); if (!rec) return;
  const imported = new Set(db.cameras.filter(c => c.recorderId === rec.id).map(c => Number(c.channel)));
  if (rec.brand === 'onvif') {
    try {
      const info = await onvif.probe({ host: rec.host, port: rec.onvifPort || 80, rtspPort: rec.rtspPort, username: rec.username, password: rec.password });
      rec.onvifChannels = info.channels.map(c => ({ channel: c.channel, name: c.name, main: c.main.uri, sub: c.sub.uri, snap: c.snap }));
      rec.channels = info.channels.length; saveDb();
      const webOk = await tcpCheck(rec.host, rec.onvifPort || 80);
      const results = await mapLimit(info.channels, 4, async c => {
        try { const { jpeg, info: si } = await grabOnce({ type: 'rtsp', url: c.sub.uri, transport: rec.transport }, { width: 320, timeoutMs: 10000 }); return { channel: c.channel, name: c.name, ok: true, thumb: thumb(jpeg), stream: si, snapshot: !!c.snap, imported: imported.has(c.channel) }; }
        catch (e) {
          // RTSP gives no video: the channel's HTTP sources (stream.js liveSources), when the web port answers at all.
          const pic = webOk && await httpPicture(httpChannel(rec, c.channel, c));
          if (pic) return { channel: c.channel, name: c.name, ok: true, thumb: thumb(pic.jpeg), error: e.message, [pic.key === 'snapshot' ? 'snapshotOnly' : 'httpOnly']: true, snapshot: !!c.snap, imported: imported.has(c.channel) };
          return { channel: c.channel, name: c.name, ok: false, error: e.message, imported: imported.has(c.channel) };
        }
      });
      return res.json({ channels: results });
    } catch (e) { return bad(res, e.message); }
  }
  const list = Array.from({ length: rec.channels }, (_, i) => i + 1);
  // Hikvision/ANNKE hybrid DVRs and older NVRs number IP cameras after the analog inputs (D1 = N+1) or from 33.
  // Those extra channels are probed too and listed only when they have video.
  const extra = rec.brand === 'hikvision' && rec.kind === 'dvr'
    ? [...new Set([...Array.from({ length: 8 }, (_, i) => rec.channels + 1 + i), ...Array.from({ length: 8 }, (_, i) => 33 + i)])].filter(ch => ch > rec.channels)
    : [];
  // A channel whose RTSP stream fails (remote recorder with only its web port forwarded) is tried by RTSP over HTTP,
  // its HTTP live stream and its HTTP snapshot, when the web port answers at all: the AI reads them while RTSP cannot
  // be reached (stream.js liveSources).
  const webOk = await tcpCheck(rec.host, rec.httpPort || 80);
  const results = await mapLimit([...list, ...extra], 4, async ch => {
    try {
      const { jpeg, info } = await grabOnce({ type: 'rtsp', url: recorderUrl(rec, ch, 'sub') || recorderUrl(rec, ch, 'main'), transport: rec.transport }, { width: 320, timeoutMs: 10000 });
      return { channel: ch, ok: true, thumb: thumb(jpeg), stream: info, imported: imported.has(ch) };
    } catch (e) {
      const pic = webOk && await httpPicture(httpChannel(rec, ch));
      if (pic) return { channel: ch, ok: true, [pic.key === 'snapshot' ? 'snapshotOnly' : 'httpOnly']: true, thumb: thumb(pic.jpeg), error: e.message, imported: imported.has(ch) };
      return { channel: ch, ok: false, error: e.message, imported: imported.has(ch) };
    }
  });
  res.json({ channels: results.filter(r => r.ok || r.channel <= rec.channels) });
});

// Create cameras from recorder channels. body.ai.stream: where their AI frames come from (they are analyzed once an
// alert rule has them ticked: db.js camRules); 'snapshot' falls back to the sub stream for a channel without a snapshot URL.
api.post('/recorders/:id/import', (req, res) => {
  const rec = recOf(req, res); if (!rec) return;
  const ai = pick(req.body.ai || {}, ['stream']);
  const made = [];
  for (const c of Array.isArray(req.body.channels) ? req.body.channels : []) {
    const ch = Math.round(Number(c?.channel)); if (!(ch >= 1 && ch <= 1024)) continue;
    if (db.cameras.some(x => x.recorderId === rec.id && Number(x.channel) === ch)) continue;
    // Its name and area go through the camera's own save (applyCamera): text, whatever the request sent.
    const cam = applyCamera(newCamera({ siteId: rec.siteId, sourceType: 'recorder', recorderId: rec.id, channel: ch, ai }), { name: text(c.name) || `${rec.name} CH${ch}`, area: text(c.area) || 'Inside' });
    if (rec.brand === 'onvif') {
      const oc = rec.onvifChannels?.find(x => x.channel === ch);
      if (!oc) continue;
      Object.assign(cam, { sourceType: 'rtsp', url: oc.main, subUrl: oc.sub, snapUrl: oc.snap || '', transport: rec.transport || 'tcp' });
    }
    if (!['sub', 'main', 'snapshot'].includes(cam.ai.stream) || (cam.ai.stream === 'snapshot' && !snapshotUrl(cam))) cam.ai.stream = 'sub';
    db.cameras.push(cam); made.push(pubCamera(cam, req.auth));
  }
  audit(`Imported ${made.length} cameras from ${rec.name}`); reconcile(); res.json(made);
});

// ---------- ONVIF ----------
api.post('/onvif/discover', async (req, res) => res.json(await onvif.discover(Number(req.body?.timeoutMs) || 3500)));

// ---------- cameras ----------
const CAM_FIELDS = ['name', 'siteId', 'area', 'sourceType', 'recorderId', 'channel', 'url', 'subUrl', 'snapUrl', 'httpUrl', 'transport', 'enabled', 'notes'];
const CAM_TEXT = ['name', 'area', 'sourceType', 'url', 'subUrl', 'snapUrl', 'httpUrl', 'transport', 'notes'];
function newCamera(b) {
  return { id: uid('c_'), enabled: true, area: 'Inside', createdAt: Date.now(), ...b,
    ai: { intervalSec: siteSettings(b.siteId).analysis.defaultIntervalSec, stream: 'sub', context: '', ...(b.ai || {}) } };
}
function applyCamera(cam, body) {
  const old = { url: cam.url, subUrl: cam.subUrl, snapUrl: cam.snapUrl, httpUrl: cam.httpUrl };
  Object.assign(cam, pick(body, CAM_FIELDS));
  // Its words are text and its channel a number, whatever a request sends (the pages write them into their HTML).
  for (const k of CAM_TEXT) if (cam[k] != null) cam[k] = String(cam[k]);
  if (cam.channel != null && cam.channel !== '') cam.channel = clamp(cam.channel, 1, 1024);
  for (const k of ['url', 'subUrl', 'snapUrl', 'httpUrl']) cam[k] = unmaskUrl(cam[k], old[k]);
  if (body.ai) cam.ai = { ...cam.ai, ...pick(body.ai, ['intervalSec', 'stream', 'context']) };
  // The staff area (people.js: where only staff stand), polygons as a rule's zones are (zones.js cleanZones).
  if (body.ai?.staffZones !== undefined) cam.ai.staffZones = cleanZones({ [cam.id]: body.ai.staffZones }, () => true)[cam.id] || [];
  // The camera's own detection settings (db.js camDetect): sent whole by the camera form, kept when not sent.
  if (body.ai?.detect !== undefined) cam.ai.detect = cleanDetect(body.ai.detect);
  cam.ai.intervalSec = Math.max(5, Number(cam.ai.intervalSec) || 20);
  if (!['sub', 'main', 'snapshot'].includes(cam.ai.stream)) cam.ai.stream = 'sub';
  return cam;
}
// The AI's frame source must exist: "Recorder snapshots" needs an HTTP snapshot URL (stream.js snapshotUrl).
const aiSourceProblem = cam => (cam.ai.stream === 'snapshot' && !snapshotUrl(cam)
  ? 'AI is set to "Recorder snapshots" but this camera has no snapshot URL: pick the sub or main stream, or set a snapshot URL.' : '');
// A URL that still has "***" where its password goes: the stored password is put back only into a URL of the host
// it was saved for (brands.js unmaskUrl), so a URL that names another host needs its password typed.
const MASKED = /:\*\*\*@|password=\*\*\*/i;
const keptPassword = cam => ([cam.url, cam.subUrl, cam.snapUrl, cam.httpUrl].some(u => MASKED.test(u || ''))
  ? 'A camera URL has *** where its password goes: type the password. A saved password is kept only for the address it was saved for.' : '');
// A camera's addresses are what their fields say: an RTSP stream (rtsp://, rtsps://), an HTTP stream or picture
// (http://, https://). ffmpeg and the relay read many other kinds of address (a file, a command to run), and none of
// them is a camera.
const RTSP_URL = /^rtsps?:\/\//i, HTTP_URL = /^https?:\/\//i;
function urlProblem(cam) {
  const wrong = (k, re) => !!cam[k] && !re.test(cam[k]);
  if (cam.sourceType === 'rtsp' && (wrong('url', RTSP_URL) || wrong('subUrl', RTSP_URL))) return 'An RTSP camera\'s stream URL starts with rtsp:// (or rtsps://).';
  if ((cam.sourceType === 'mjpeg' || cam.sourceType === 'snapshot') && wrong('url', HTTP_URL)) return 'This camera\'s URL starts with http:// or https://.';
  if (wrong('snapUrl', HTTP_URL) || wrong('httpUrl', HTTP_URL)) return 'A snapshot or HTTP stream URL starts with http:// or https://.';
  return '';
}
// A file on the server as a camera is an administrator's to set: the server reads its path, so whoever sets it sees
// any video or picture file the server can read. A camera that already is one keeps its path under anyone's edit.
// old: the saved camera, when there is one.
const fileProblem = (req, cam, old) => (cam.sourceType === 'file' && !req.auth.admin && !(old?.sourceType === 'file' && old.url === cam.url)
  ? 'Only an administrator can make a file on the server a camera\'s source.' : '');
const addressProblem = (req, cam, old) => fileProblem(req, cam, old) || keptPassword(cam) || urlProblem(cam);
const camProblem = (req, cam, old) => addressProblem(req, cam, old) || aiSourceProblem(cam);
// Makes a record equal to another one, keeping the object itself (other modules hold on to camera records).
const replaceWith = (obj, src) => { for (const k of Object.keys(obj)) delete obj[k]; Object.assign(obj, src); };
const CAM_SOURCE = c => JSON.stringify([c.sourceType, c.url, c.subUrl, c.snapUrl, c.httpUrl, c.recorderId, c.channel, c.transport, c.ai?.stream, c.ai?.detect?.frameWidth, c.enabled]);
api.get('/cameras', (req, res) => res.json(db.cameras.filter(c => sc(req).cam(c.id)).map(c => pubCamera(c, req.auth))));
api.post('/cameras', (req, res) => {
  const cam = applyCamera(newCamera({ siteId: req.body.siteId || siteId(req) || db.sites[0]?.id }), req.body);
  if (!find(db.sites, cam.siteId)) return bad(res, 'Add a site first (Settings > Sites)');
  if (!wholeSite(req, res, cam.siteId)) return;
  const rp = recorderProblem(req, cam); if (rp) return bad(res, rp.msg, rp.code);
  if (!cam.name || !cam.sourceType) return bad(res, 'Name and source are required');
  try { sourceFor(cam, 'main'); } catch (e) { return bad(res, e.message); }
  if (camProblem(req, cam)) return bad(res, camProblem(req, cam));
  db.cameras.push(cam); audit(`Camera added: ${cam.name}`); reconcile(); res.json(pubCamera(cam, req.auth));
});
api.put('/cameras/:id', (req, res) => {
  const cam = camOf(req, res); if (!cam) return;
  const next = applyCamera(structuredClone(cam), req.body);
  if (camProblem(req, next, cam)) return bad(res, camProblem(req, next, cam));
  const rp = (next.recorderId !== cam.recorderId || next.siteId !== cam.siteId) && recorderProblem(req, next); if (rp) return bad(res, rp.msg, rp.code);
  const before = CAM_SOURCE(cam);
  const moved = next.siteId !== cam.siteId, old = structuredClone(cam), links = moved && structuredClone({ rules: db.rules, siteSettings: db.siteSettings });
  if (moved) { if (!find(db.sites, next.siteId) || !sc(req).site(next.siteId)) return bad(res, 'Not found', 404); unlinkCameras([cam.id]); } // its old site's rules (their agents' sub-agents) and faces forget it
  replaceWith(cam, next);
  if (!commit(res, () => { replaceWith(cam, old); if (links) Object.assign(db, links); })) return;
  if (before !== CAM_SOURCE(cam)) restartCamera(cam.id);
  reconcile(); res.json({ ...pubCamera(cam, req.auth), applied: applyReport(cam.siteId) });
});
// Rules and their zones (unless rules is false: the rules' agents lose those sub-agents), face recognition and the POS
// registers (of every site) forget these cameras. The caller saves.
function unlinkCameras(camIds, rules = true) {
  const ids = new Set(camIds), keep = id => !ids.has(id);
  if (rules) db.rules.forEach(r => { r.cameraIds = (r.cameraIds || []).filter(keep); for (const id of ids) delete r.zones?.[id]; if (r.zoneNums) r.zoneNums = r.zoneNums.filter(keep); });
  for (const s of Object.values(db.siteSettings)) {
    s.faces.cameraIds = (s.faces.cameraIds || []).filter(keep);
    s.analysis.plateCameras = (s.analysis.plateCameras || []).filter(keep);
    s.pos.registers = (s.pos?.registers || []).filter(r => keep(r.camId));
  }
}
// Removes cameras: their pipelines stop, and everything that named them forgets them (their person check's record
// too: analyzer.js trustOf). The caller saves.
function dropCameras(cams) {
  const ids = new Set(cams.map(c => c.id));
  cams.forEach(c => restartCamera(c.id)); db.cameras = db.cameras.filter(c => !ids.has(c.id));
  unlinkCameras(ids);
  for (const id of ids) delete db.checks[id];
  reconcile();
}
api.delete('/cameras/:id', (req, res) => {
  const cam = camOf(req, res); if (!cam) return;
  dropCameras([cam]); audit(`Camera deleted: ${cam.name}`); saveDb(); res.json({ ok: true });
});
api.post('/cameras/test', async (req, res) => {
  const old = req.body.id ? find(db.cameras, req.body.id) : null;
  if (old && !sc(req).cam(old.id)) return bad(res, 'Not found', 404);
  const cam = applyCamera(newCamera(old ? structuredClone(old) : {}), req.body);
  if (cam.recorderId !== old?.recorderId && recorderProblem(req, cam)?.code === 404) return bad(res, 'Not found', 404); // a test saves nothing: only a recorder the user may not see is refused
  const wrong = addressProblem(req, cam, old);
  if (wrong) return res.json({ ok: false, error: wrong, snapshot: null });
  // With AI frames from "Recorder snapshots" the snapshot is checked too (over a remote link it may be all that works).
  let snapshot = null;
  if (cam.ai.stream === 'snapshot') {
    try { snapshot = { ok: true, thumb: thumb((await grabOnce(sourceFor(cam, 'snapshot'), { width: 640, timeoutMs: 10000 })).jpeg) }; }
    catch (e) { snapshot = { ok: false, error: e.message }; }
  }
  try {
    const { jpeg, info } = await grabOnce(sourceFor(cam, 'main'), { width: 640, timeoutMs: 15000 });
    res.json({ ok: true, thumb: thumb(jpeg), stream: info, snapshot });
  } catch (e) {
    // RTSP failed: the AI would read the camera over HTTP instead (stream.js liveSources: RTSP over HTTP, the HTTP live
    // stream), so those are tried; the snapshot has its own check above.
    let http = null;
    let alts = [];
    try { if (cam.ai.stream !== 'snapshot') alts = liveSources(cam, cam.ai.stream === 'main' ? 'main' : 'sub').slice(1).filter(x => x.type !== 'snapshot'); } catch { /* no source at all: the error above says so */ }
    for (const src of alts) {
      try { http = { ok: true, via: src.via, thumb: thumb((await grabOnce(src, { width: 640, timeoutMs: 12000 })).jpeg) }; break; }
      catch (he) { http = { ok: false, error: [http?.error, `${src.via}: ${he.message}`].filter(Boolean).join(' · ') }; }
    }
    res.json({ ok: false, error: e.message, snapshot, http });
  }
});
// ?w: width; ?ai=1 (the zone editor): the picture the AI sees, where a frame up to a minute old will do (the AI's
// keyframe-only pipeline may hand one out only every few seconds), else a quick grab from the AI's stream.
api.get('/cameras/:id/snapshot', async (req, res) => {
  const cam = camOf(req, res); if (!cam) return;
  const ai = req.query.ai === '1';
  try { const jpeg = await latestFrame(cam, { width: Number(req.query.w) || 1280, ...(ai && { maxAgeMs: 60000, stream: 'ai', held: heldNow(cam.id) }) }); res.type('image/jpeg').send(jpeg); }
  catch (e) { bad(res, e.message, 502); }
});
api.post('/cameras/:id/analyze', async (req, res) => {
  const cam = camOf(req, res); if (!cam) return;
  // failed: the sub-agents whose call failed (their rules have no verdict in this look), by rule.
  try { const r = await analyzeNow(cam); res.json({ ...r, failed: (r.failed || []).map(x => ({ ruleId: x.rule?.id || null, name: x.rule?.name || '', error: x.error.message })) }); }
  catch (e) { bad(res, e.message, 502); }
});

// ---------- rules ----------
const RULE_FIELDS = ['name', 'group', 'description', 'prompt', 'severity', 'enabled', 'cameraIds', 'cooldownSec', 'minConfidence', 'schedule', 'zones', 'zoneNums'];
function applyRule(r, b) {
  Object.assign(r, pick(b, RULE_FIELDS));
  for (const k of ['name', 'prompt']) if (typeof r[k] !== 'string') r[k] = String(r[k] ?? '');
  const own = id => find(db.cameras, id)?.siteId === r.siteId; // a rule watches cameras of its own site only
  r.zones = cleanZones(r.zones, id => own(id) && find(db.cameras, id));
  // The cameras whose zones are numbered 1, 2, 3 (the rule form's "Number the zones"): only cameras with zones.
  r.zoneNums = [...new Set(Array.isArray(r.zoneNums) ? r.zoneNums : [])].filter(id => r.zones[id]);
  if (!SEVERITIES.includes(r.severity)) r.severity = 'warning';
  r.cooldownSec = Math.max(0, Number(r.cooldownSec) || 0); r.minConfidence = Math.min(1, Math.max(0, Number(r.minConfidence) || 0.6));
  r.cameraIds = (Array.isArray(r.cameraIds) ? r.cameraIds : []).filter(own);
  return r;
}
// What a rule cannot be saved without ('' = nothing missing): asked when it is added and at every change.
const ruleProblem = r => (r.name.trim() && r.prompt.trim() ? '' : 'Name and what to watch for are required');
// Read what the rule's text asks for (analyzer.js readRuleText) in the background, so saving never waits on the
// model (a slow or reasoning model can take a minute). Until it answers the rule is marked pending and the whole text
// is the condition; the result (or the failure, so the form can say why) reaches the browser as a 'rule' event.
// A reading of text that changed meanwhile, or of a deleted rule, is dropped.
function readRule(r) {
  const text = r.prompt;
  r.actions = { text, pending: true };
  readRuleText(text, r.siteId, localCheck(r)).catch(e => ({ text, error: e.message })).then(actions => {
    const cur = find(db.rules, r.id); if (!cur || cur.prompt !== text) return;
    cur.actions = actions; shareRules(); saveDb(); broadcast('rule', ruleOut(cur));
  });
}
// The other sites' rules follow the main site's (db.js syncRules): at the start, and whenever a rule is added, saved
// or read. A rule that follows one is sent with the main site's name (follows): the rule form then says so, and shows
// its words and settings as the main site's.
const shareRules = () => { if (syncRules()) { saveDb(); reconcile(); } };
const ruleOut = r => followsMain(r) ? { ...r, follows: mainSiteName() } : r;
if (syncRules()) saveDb();
// Enabled rules whose reading an older version made are read again, once: shortly after the start, and when a site's
// AI keys are saved (a site that had no key at the start has its old readings until then).
const rereadStale = () => db.rules.filter(r => r.enabled && staleReading(r) && hasKey(r.siteId)).forEach(readRule);
setTimeout(rereadStale, 8000).unref();
api.get('/rules', (req, res) => res.json(db.rules.filter(r => r.siteId === siteId(req)).map(ruleOut)));
api.post('/rules', (req, res) => {
  const site = needSite(req, res); if (!site) return;
  const r = applyRule({ id: uid('r_'), siteId: site.id, group: 'Custom', severity: 'warning', enabled: true, cameraIds: [], cooldownSec: 180, minConfidence: 0.65, schedule: { mode: 'always', start: '22:00', end: '06:00' } }, req.body);
  if (ruleProblem(r)) return bad(res, ruleProblem(r));
  db.rules.push(r); readRule(r); shareRules(); reconcile(); audit(`Rule added: ${r.name}`); res.json(r);
});
api.put('/rules/:id', (req, res) => {
  const r = find(db.rules, req.params.id); if (!r || !sc(req).site(r.siteId)) return bad(res, 'Not found', 404);
  // Checked on a copy: a change that is refused leaves the rule as it was. A rule that follows the main site's takes
  // only what is its site's own (its cameras, zones and switch): the rest is saved on the main site's rule.
  const next = applyRule(structuredClone(r), followsMain(r) ? pick(req.body || {}, RULE_OWN) : req.body);
  if (ruleProblem(next)) return bad(res, ruleProblem(next));
  replaceWith(r, next);
  // Saved from the form: read the text again when it changed or has no good reading. A plain on/off calls the AI
  // only to replace a reading from an older version (analyzer.js staleReading).
  if (('prompt' in req.body && (r.actions?.text !== r.prompt || r.actions?.error || r.actions?.pending)) || (r.enabled && staleReading(r))) readRule(r);
  shareRules(); reconcile(); audit(`Rule ${r.enabled ? 'saved' : 'disabled'}: ${r.name}`); res.json(ruleOut(r));
});
api.delete('/rules/:id', (req, res) => {
  const r = find(db.rules, req.params.id); if (!r || !sc(req).site(r.siteId)) return bad(res, 'Not found', 404);
  db.rules = db.rules.filter(x => x !== r); reconcile(); audit(`Rule deleted: ${r.name}`); res.json({ ok: true });
});

// ---------- alerts ----------
// The values the pages know. A stored status, verdict or type is shown and filtered on as it is, so nothing else is kept.
const ALERT_STATUS = ['open', 'resolved'], ALERT_VERDICTS = ['safe', 'suspicious'], CASE_STATUS = ['open', 'closed'], CASE_TYPES = ['report', 'investigation', 'suspect'];
// The first field of a form that has a value outside its list, as an error message ('' when all are fine).
const notOneOf = (body, lists) => Object.entries(lists).filter(([k, list]) => body?.[k] !== undefined && body[k] !== null && body[k] !== '' && !list.includes(body[k])).map(([k, list]) => `The ${k} is one of: ${list.join(', ')}.`)[0] || '';
api.get('/alerts', (req, res) => {
  // status=open: the Alerts page; status=resolved with since (a time in ms): Playback's period; kept=1: the alerts
  // kept as evidence (alerts.js heldAlerts), of any age (Playback's "Kept as evidence"); ruleId=check: the checks
  // (analyzer.js checkDue), plate / face: those watchlists' alerts. Newest first.
  // id: that one alert (a link to an alert the list on screen does not hold).
  const list = alertsFor(req, req.query);
  res.json({ total: list.length, items: alertsOut(list.slice(0, lim(req.query.limit, 200))) });
});
// The alerts a list's filters (q) name, among those the user may see.
function alertsFor(req, q) {
  const { siteId: site, status, severity, ruleId, camId, since, id } = q, held = q.kept === '1' && heldAlerts();
  return db.alerts.filter(a => sc(req).rec(a) && (!id || a.id === id) && (!site || a.siteId === site) && (!status || status === 'all' || a.status === status)
    && (!severity || severity === 'all' || a.severity === severity) && (!ruleId || ruleId === 'all' || a.ruleId === ruleId || (['plate', 'face'].includes(ruleId) && a.kind === ruleId) || (ruleId === 'check' && a.check))
    && (!camId || camId === 'all' || a.camId === camId) && (!since || a.time >= Number(since)) && (!held || held.has(a.id)));
}
// A person's action on an alert, by the signed-in user (alerts.js acted).
const acted = (req, a, msg, answer = true) => actedBy(a, msg, req.auth.user.username, answer);
// An alert changed: saved, told to every open console (with the cases that hold it) and answered.
const alertDone = (res, a) => { saveDb(); const out = alertOut(a); broadcast('alert-update', out); res.json(out); };
// ack: true = "On it", false = no longer; verdict: 'safe' or 'suspicious' (alerts.js setAck, setVerdict: the same
// from Telegram's buttons). keep: true (with why) keeps it as evidence by hand; false releases it, which needs
// alerts.delete (a released alert goes after ALERT_DAYS like any other).
api.put('/alerts/:id', (req, res) => {
  const a = alertOf(req, res); if (!a) return;
  const b = req.body, wrong = notOneOf(b, { verdict: ALERT_VERDICTS, status: ALERT_STATUS }); if (wrong) return bad(res, wrong);
  if (b.keep === false && a.keep && !req.auth.can('alerts.delete')) return denied(res);
  const who = req.auth.user.username, t = Date.now();
  if (typeof b.ack === 'boolean') setAck(a, b.ack, who);
  if (b.verdict) setVerdict(a, b.verdict, who);
  if (b.status) { a.status = b.status; if (a.status === 'open') a.verdict = null; /* reopened: unmarked, back in Alerts */ acted(req, a, `Status set to ${a.status}`); }
  if (b.keep === true) {
    const why = text(b.why).slice(0, 200);
    a.keep = { by: who, t, why }; acted(req, a, `Kept as evidence${why ? `: ${why}` : ''}`); audit(`Alert kept as evidence: ${a.title}`);
  }
  if (b.keep === false && a.keep) { delete a.keep; acted(req, a, 'Released from evidence'); audit(`Alert released from evidence: ${a.title}`); }
  alertDone(res, a);
});
api.post('/alerts/:id/comments', (req, res) => {
  const a = alertOf(req, res); if (!a) return;
  const said = text(req.body.text); if (!said) return bad(res, 'Empty comment');
  a.comments.push({ t: Date.now(), text: said, user: req.auth.user.username }); acted(req, a, 'Comment added'); alertDone(res, a);
});
// The site's open alerts, or of them the ones the Alerts page's filters list (severity, ruleId, camId: as in GET /alerts).
api.post('/alerts/resolve-all', (req, res) => {
  const { severity, ruleId, camId } = req.body || {};
  const done = alertsFor(req, { severity, ruleId, camId, status: 'open' }).filter(a => a.siteId === siteId(req));
  for (const a of done) { a.status = 'resolved'; acted(req, a, 'Bulk resolved', false); }
  audit(`Resolved ${done.length} alerts`);
  for (const a of alertsOut(done)) broadcast('alert-update', a); // every open console moves them to Playback, as after a single Resolve
  res.json({ resolved: done.length });
});
// The alerts ticked in the list (ids), marked Not suspicious or Suspicious together: each as its own verdict button
// does (alerts.js setVerdict), with one audit line for the batch. An alert the user may not see is passed over.
api.post('/alerts/mark', (req, res) => {
  const b = req.body, wrong = notOneOf(b, { verdict: ALERT_VERDICTS }); if (wrong || !b.verdict) return bad(res, wrong || 'Pick Not suspicious or Suspicious.');
  const done = alertsById(req, b.ids);
  for (const a of done) setVerdict(a, b.verdict, req.auth.user.username, false);
  if (done.length) audit(`${done.length} alert${done.length === 1 ? '' : 's'} marked ${b.verdict}`);
  for (const a of alertsOut(done)) broadcast('alert-update', a);
  res.json({ marked: done.length });
});
// Deleting alerts takes them out of the cases that held them, kept as evidence or not.
function dropAlerts(list) {
  const gone = new Set(list.map(a => a.id));
  db.alerts = db.alerts.filter(a => !gone.has(a.id));
  for (const c of db.cases) if (c.alertIds.some(id => gone.has(id))) c.alertIds = c.alertIds.filter(id => !gone.has(id));
}
api.delete('/alerts/:id', (req, res) => {
  const a = alertOf(req, res); if (!a) return;
  dropAlerts([a]);
  audit(`Alert deleted: ${a.title}${a.keep ? ' (it was kept as evidence)' : ''}`); res.json({ ok: true });
});
// The alerts ticked in the list (ids), deleted together.
api.post('/alerts/delete', (req, res) => {
  const done = alertsById(req, req.body.ids), kept = done.filter(a => a.keep).length;
  dropAlerts(done);
  if (done.length) audit(`${done.length} alert${done.length === 1 ? '' : 's'} deleted${kept ? ` (${kept} kept as evidence)` : ''}`);
  res.json({ deleted: done.length });
});

// AI-written incident report -> case. One report per alert: users who ask for it at the same moment get the same
// case from one AI call (shared.js once); a report that holds the alert already is that report.
api.post('/alerts/:id/report', async (req, res) => {
  const a = alertOf(req, res); if (!a) return;
  res.json(caseOut(req, await once(`report:${a.id}`, () => writeReport(a, req.auth.user.username))));
});
async function writeReport(a, who) {
  const existing = db.cases.find(c => c.type === 'report' && c.alertIds.includes(a.id)); if (existing) return existing;
  const cam = find(db.cameras, a.camId), site = find(db.sites, a.siteId);
  let notes = `${a.title} at ${cam?.name || 'camera'} (${site?.name || ''}) on ${fmtFull(a.time)}.\n${a.summary}`;
  if (hasKey(a.siteId)) {
    try {
      const file = a.frame && storedPath(a.siteId, 'images', a.frame), img = file && fs.existsSync(file) ? [fs.readFileSync(file)] : [];
      const r = await chat({ siteId: a.siteId, messages: [{ role: 'user', content: `Write a short, factual security incident report (plain text, sections: Summary, Timeline, Description of persons/vehicles, Recommended actions) for this alert. Only describe what is visible.\nAlert: ${a.title}\nCamera: ${cam?.name}\nSite: ${site?.name}\nTime: ${fmtFull(a.time)}\nAI finding: ${a.summary}\nOperator comments: ${a.comments.map(c => c.text).join(' | ') || 'none'}` }], images: img, maxTokens: 700, temperature: 0.2 });
      notes = r.text.trim() || notes;
    } catch (e) { notes += `\n\n(AI report failed: ${e.message})`; }
  }
  const c = { id: uid('k_'), type: 'report', title: `${a.title} · ${cam?.name || ''}`, notes, alertIds: [a.id], siteId: a.siteId, status: 'open', created: Date.now(), by: who };
  db.cases.unshift(c); a.log.push({ t: Date.now(), msg: 'Report created', user: who }); audit(`Report created: ${c.title}`);
  broadcast('alert-update', alertOut(a)); // the alert is in a case now (kept as evidence)
  return c;
}

// ---------- observations, search ----------
const obsView = o => ({ id: o.id, t: o.t, camId: o.camId, siteId: o.siteId, frame: o.frame, description: o.description, people: o.people, vehicles: o.vehicles, objects: o.objects, tags: o.tags, rules: o.rules || [] });
api.get('/observations', (req, res) => {
  const { camId, siteId: site, from = 0, to = Date.now() + 1 } = req.query;
  const items = observations.items.filter(o => sc(req).rec(o) && (!camId || o.camId === camId) && (!site || o.siteId === site) && o.t >= +from && o.t <= +to).slice(0, lim(req.query.limit, 500)).map(obsView);
  res.json(items);
});

const STOP = new Set('a an the in on at of with and or for to is are was were who that this person people show me find any some wearing'.split(' '));
const SYN = { grey: 'gray', man: 'person', woman: 'person', guy: 'person', customer: 'person', suv: 'car', sedan: 'car', vehicle: 'car', hoodie: 'hoodie', coat: 'jacket', hat: 'cap', bag: 'backpack' };
// words: a text's words as they are compared (a record's); toks: a search's, its filler words left out. "man" asks
// for a person, so a record counts as one by its 'person' object too, not only by an AI description that says man.
const split = s => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean), same = w => SYN[w] || w.replace(/s$/, '');
const words = s => split(s).map(same), toks = s => split(s).filter(w => !STOP.has(w)).map(same);
api.post('/search', async (req, res) => {
  const { camId, from = 0, to = Date.now() + 1, ai = false } = req.body, q = text(req.body.q), site = siteId(req);
  const want = [...new Set(toks(q))];
  const pool = observations.items.filter(o => o.siteId === site && sc(req).rec(o) && (!camId || camId === 'all' || o.camId === camId) && o.t >= +from && o.t <= +to);
  let scored = pool.map(o => {
    // A local record (analyzer.js localRecord) has no AI description: its fixed sentence is not what was seen, so
    // only its objects are searched (or "no", "look" and "server" would find every one of them).
    const hay = new Set(words(`${o.local ? '' : o.description} ${o.tags.join(' ')} ${o.objects.map(x => x.label + ' ' + x.attributes).join(' ')}`));
    const hit = want.filter(w => hay.has(w)).length;
    return { o, score: want.length ? hit / want.length : 0 };
  }).filter(x => x.score >= 0.5).sort((a, b) => b.score - a.score || b.o.t - a.o.t).slice(0, 60);
  let aiUsed = false, aiError = '';
  if (ai && req.auth.can('ai.view') && hasKey(site) && q) {
    const cands = (scored.length ? scored.map(x => x.o) : pool.slice(0, 80)).slice(0, 80);
    if (cands.length) {
      try {
        // The same search over the same frames (another user, a repeated search) is ranked once and kept a minute.
        const m = await once('search:' + digest(site, q.toLowerCase(), cands.map(o => o.id)), async () => {
          const r = await chat({ siteId: site, json: true, maxTokens: 600, temperature: 0,
            messages: [{ role: 'user', content: `A security operator searches recorded camera frames for: "${q}".\nHere are frame descriptions (id: text). Return JSON {"matches":[{"id":"...","score":0-1}]} listing only frames that truly match, best first.\n` + cands.map(o => `${o.id}: ${o.description} [${o.tags.join(', ')}] ${o.objects.map(x => x.label + ' ' + x.attributes).join('; ')}`).join('\n') }] });
          return parseJson(r.text).matches || [];
        }, 60e3);
        const ranked = m.map(x => ({ o: cands.find(c => c.id === x.id), score: Number(x.score) || 0.5 })).filter(x => x.o);
        // Keep the keyword matches when the model finds nothing better.
        if (ranked.length || !scored.length) { scored = ranked; aiUsed = true; } else aiError = 'AI found no stronger matches; showing keyword matches';
      } catch (e) { aiError = e.message; }
    }
  }
  res.json({ total: scored.length, aiUsed, aiError, items: scored.map(x => ({ ...obsView(x.o), score: x.score })) });
});

// ---------- Ask AI (assistant) ----------
api.post('/ask', async (req, res) => {
  const { camId } = req.body, question = text(req.body.question), history = Array.isArray(req.body.history) ? req.body.history : [], site = siteId(req);
  if (!question) return bad(res, 'Ask a question');
  const cam = camId && db.cameras.find(c => c.id === camId && c.siteId === site && sc(req).cam(c.id));
  if (camId && !cam) return bad(res, 'Not found', 404);
  const since = Date.now() - 6 * 3600e3;
  const scope = observations.items.filter(o => o.t >= since && sc(req).rec(o) && (cam ? o.camId === cam.id : o.siteId === site)).slice(0, 60);
  const camName = id => find(db.cameras, id)?.name || id;
  const alerts = req.auth.can('alerts.view') ? db.alerts.filter(a => sc(req).rec(a) && (cam ? a.camId === cam.id : a.siteId === site)).slice(0, 15) : [];
  const ctx = `Current time: ${fmtFull()}.\nCameras: ${db.cameras.filter(c => c.siteId === site && sc(req).cam(c.id)).map(c => `${c.name} (${c.area}${aiWatched(c) ? ', AI on: in an alert rule' : ''})`).join(', ')}.\nRecent AI observations (newest first):\n${scope.map(o => `- ${fmtT(o.t)} ${camName(o.camId)}: ${o.description} (people ${o.people}, vehicles ${o.vehicles})`).join('\n') || 'none'}\nRecent alerts:\n${alerts.map(a => `- ${fmtFull(a.time)} ${a.severity} ${a.title} at ${camName(a.camId)} [${a.status}]: ${a.summary}`).join('\n') || 'none'}`;
  let images = [];
  if (cam) { try { images = [await latestFrame(cam, { width: 1024 })]; } catch (e) { return bad(res, `Could not get a frame from ${cam.name}: ${e.message}`, 502); } }
  try {
    const r = await chat({
      siteId: site, maxTokens: 700, temperature: 0.2, images,
      messages: [
        { role: 'system', content: `You are the assistant of a video surveillance console. Answer the operator briefly and concretely using the context${cam ? ' and the attached live frame from camera "' + cam.name + '"' : ''}. If the context does not contain the answer, say so.\n\n${ctx}` },
        ...history.slice(-8).map(m => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content ?? '').slice(0, 2000) })),
        { role: 'user', content: question }
      ]
    });
    res.json({ answer: r.text, model: r.model });
  } catch (e) { bad(res, e.message, 502); }
});

// ---------- faces (faces.js) ----------
// The people of the selected site; a person of another site is not found.
// Someone without the whole site sees the people their cameras saw, with those sightings only, and changes nobody.
const seesPerson = (req, p) => sc(req).site(p.siteId) || p.sightings.some(x => sc(req).rec(x));
// also: only these sightings besides (the Faces page's period).
const personOut = (req, p, full = false, also = null) => {
  const may = sc(req).site(p.siteId) ? null : x => sc(req).rec(x);
  return personView(p, full, may && also ? x => may(x) && also(x) : may || also);
};
const sitePerson = (req, write = false) => { const p = findPerson(req.params.id); return p?.siteId === siteId(req) && (write ? sc(req).site(p.siteId) : seesPerson(req, p)) ? p : null; };
// Every person the filters match, most recently seen first, a page at a time (?page, ?limit: 300 to a page unless
// asked, as the Faces page does), and the groups the site's people are in (lists: offered on a person's page).
// ?from, ?to (ms, either or both): only the people with a sighting in that period, each with the last of those
// (their card shows it) and in its order; people added from a photo and never seen are then left out.
api.get('/faces', (req, res) => {
  const { filter = 'all', q = '' } = req.query, s = String(q).trim().toLowerCase(), site = siteId(req);
  const from = Number(req.query.from) || 0, to = Number(req.query.to) || Infinity, period = from > 0 || to < Infinity;
  const inPeriod = period ? x => x.t <= to && (x.last || x.t) >= from : null;
  const mine = faceDb.people.filter(p => p.siteId === site && seesPerson(req, p));
  const list = mine.filter(p => (filter === 'watch' ? p.watch : filter === 'named' ? !!p.name : filter === 'unknown' ? !p.name && !p.watch : filter === 'unclear' ? !!p.unclear : true)
    && (!s || [displayName(p), p.list, p.note].some(x => String(x || '').toLowerCase().includes(s))))
    .map(p => personOut(req, p, false, inPeriod)).filter(v => !period || v.last)
    .sort((a, b) => (b.last?.t || b.lastSeen || b.createdAt) - (a.last?.t || a.lastSeen || a.createdAt));
  const page = paged(list, req.query, 300, 5000);
  res.json({ status: facesStatus(site), lists: [...new Set(mine.map(p => p.list).filter(Boolean))], ...page });
});
// The people seen around an alert (faces.js facesAround), each with the sighting nearest its moment.
api.get('/alerts/:id/faces', (req, res) => {
  const a = alertOf(req, res); if (!a) return;
  res.json({ items: facesAround(a).filter(x => sc(req).rec(x.sighting)).map(x => ({ ...personOut(req, x.person), at: { t: x.sighting.t, last: x.sighting.last, camId: x.sighting.camId, thumb: x.sighting.thumb } })) });
});
api.get('/faces/:id', (req, res) => { const p = sitePerson(req); p ? res.json(personOut(req, p, true)) : bad(res, 'Not found', 404); });
// The people who look most like this one (possible duplicates, to merge), with how alike (sim, 0-1).
api.get('/faces/:id/similar', (req, res) => {
  const p = sitePerson(req); if (!p) return bad(res, 'Not found', 404);
  res.json({ items: similarPeople(p, 12).filter(x => seesPerson(req, x.person)).slice(0, 8).map(x => ({ ...personOut(req, x.person), sim: Math.round(x.sim * 100) / 100 })) });
});
api.put('/faces/:id', (req, res) => {
  const p = sitePerson(req, true); if (!p) return bad(res, 'Not found', 404);
  const was = p.watch; updatePerson(p, req.body);
  if (was !== p.watch) audit(`${displayName(p)} ${p.watch ? 'added to' : 'removed from'} the face watchlist`);
  res.json(personView(p, true));
});
api.delete('/faces/:id', (req, res) => {
  const p = sitePerson(req, true); if (!p) return bad(res, 'Not found', 404);
  removePerson(p); audit(`Face deleted: ${displayName(p)}`); res.json({ ok: true });
});
api.delete('/faces/:id/sightings/:t', (req, res) => {
  const p = sitePerson(req, true); if (!p) return bad(res, 'Not found', 404);
  removeSighting(p, Number(req.params.t)) ? res.json(personView(p, true)) : bad(res, 'Not found', 404);
});
// Body: { into: person id } or { intoNum: their number (Person #N) }.
api.post('/faces/:id/merge', (req, res) => {
  const src = sitePerson(req, true), dst = findPerson(req.body.into) || (src && faceDb.people.find(p => p.siteId === src.siteId && p.num === Number(req.body.intoNum)));
  if (!src || !dst || src === dst || dst.siteId !== src.siteId) return bad(res, 'Pick another person to merge with');
  const label = displayName(src); mergePeople(src, dst); audit(`Face ${label} merged into ${displayName(dst)}`); res.json(personView(dst, true));
});
// Body: { image: JPEG as base64 or data URL, name, list, note, severity } adds a watchlist person, or
// { image, personId } adds another reference photo to someone.
api.post('/faces/enroll', async (req, res) => {
  const b = req.body || {}, person = b.personId ? findPerson(b.personId) : null, site = needSite(req, res); if (!site) return;
  if (b.personId && person?.siteId !== site.id) return bad(res, 'Not found', 404);
  const jpeg = Buffer.from(String(b.image || '').replace(/^data:image\/\w+;base64,/, ''), 'base64');
  if (jpeg.length < 100 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return bad(res, 'Upload a photo (JPEG, PNG or WebP).');
  try { res.json(personView(await enroll(jpeg, b, person, site.id), true)); } catch (e) { bad(res, e.message, 422); }
});

// ---------- cases & plates ----------
// A case belongs to its site and holds alerts (alertIds: its evidence; each one is kept as long as the case holds it,
// alerts.js heldAlerts). Someone without the whole site sees the cases that hold an alert of their cameras, with
// only those alerts in them.
const seesCase = (req, c) => sc(req).site(c.siteId) || c.alertIds.some(id => sc(req).rec(find(db.alerts, id)));
const caseOf = (req, res) => { const c = find(db.cases, req.params.id); if (c && seesCase(req, c)) return c; bad(res, 'Not found', 404); return null; };
// A case as the pages get it: alerts, the ones the user may see (oldest first, what the evidence strip shows).
const CASE_ALERT = ['id', 'title', 'time', 'camId', 'frame', 'severity', 'verdict', 'status', 'kind'];
function caseOut(req, c) {
  const alerts = c.alertIds.map(id => find(db.alerts, id)).filter(a => a && sc(req).rec(a)).sort((x, y) => x.time - y.time);
  return { ...c, alertIds: alerts.map(a => a.id), alerts: alerts.map(a => pick(a, CASE_ALERT)) };
}
// The alerts of a request (ids) that may go into a case of the site: ones of that site the user may see.
const caseAlerts = (req, ids, site) => alertsById(req, ids).filter(a => a.siteId === site);
// Alerts that joined or left a case: in their activity (joining one answers an alert: acted), and every console
// shows the change.
function noteCase(req, c, list, msg, answer) { for (const a of list) { acted(req, a, `${msg} ${c.title}`, answer); broadcast('alert-update', alertOut(a)); } }
api.get('/cases', (req, res) => res.json(db.cases.filter(c => c.siteId === siteId(req) && seesCase(req, c)).map(c => caseOut(req, c))));
// alertIds: the alerts the case starts with (alertId: one, as before).
api.post('/cases', (req, res) => {
  const site = needSite(req, res); if (!site) return;
  const wrong = notOneOf(req.body, { type: CASE_TYPES }); if (wrong) return bad(res, wrong);
  const c = { id: uid('k_'), status: 'open', created: Date.now(), by: req.auth.user.username, ...pick(req.body, ['type', 'title', 'notes']), siteId: site.id };
  c.type ||= 'report'; c.title = text(c.title);
  if (!c.title) return bad(res, 'Title is required');
  const list = caseAlerts(req, [...(Array.isArray(req.body.alertIds) ? req.body.alertIds : []), ...(req.body.alertId ? [req.body.alertId] : [])], site.id);
  c.alertIds = list.map(a => a.id);
  if (!seesCase(req, c)) return denied(res);
  db.cases.unshift(c); noteCase(req, c, list, 'Added to case', true); audit(`Case created: ${c.title}`); res.json(caseOut(req, c));
});
// addAlerts / removeAlerts: alert ids to put into the case or take out of it (an alert the user may not see stays
// as it is).
api.put('/cases/:id', (req, res) => {
  const c = caseOf(req, res); if (!c) return;
  const wrong = notOneOf(req.body, { type: CASE_TYPES, status: CASE_STATUS }); if (wrong) return bad(res, wrong);
  const f = pick(req.body, ['title', 'notes', 'status', 'type']);
  for (const k of ['status', 'type']) if (!f[k]) delete f[k]; // an empty value keeps what the case has
  if ('title' in f && !(f.title = text(f.title))) return bad(res, 'Title is required');
  Object.assign(c, f);
  const added = caseAlerts(req, req.body.addAlerts, c.siteId).filter(a => !c.alertIds.includes(a.id));
  const removed = caseAlerts(req, req.body.removeAlerts, c.siteId).filter(a => c.alertIds.includes(a.id));
  c.alertIds = [...c.alertIds.filter(id => !removed.some(a => a.id === id)), ...added.map(a => a.id)];
  noteCase(req, c, added, 'Added to case', true); noteCase(req, c, removed, 'Taken out of case', false);
  audit(`Case updated: ${c.title}${added.length ? `, ${added.length} alerts added` : ''}${removed.length ? `, ${removed.length} alerts taken out` : ''}`); res.json(caseOut(req, c));
});
// A deleted case no longer keeps its alerts: those not kept otherwise go after ALERT_DAYS again.
api.delete('/cases/:id', (req, res) => {
  const c = caseOf(req, res); if (!c) return;
  db.cases = db.cases.filter(x => x !== c);
  for (const a of c.alertIds.map(id => find(db.alerts, id)).filter(Boolean)) broadcast('alert-update', alertOut(a));
  audit(`Case deleted: ${c.title}`); res.json({ ok: true });
});
api.get('/plates', (req, res) => res.json(db.plates.filter(p => p.siteId === siteId(req))));
api.post('/plates', (req, res) => {
  const site = needSite(req, res); if (!site) return;
  const plate = text(req.body.plate).toUpperCase(), norm = normPlate(plate); if (!plate) return bad(res, 'Plate is required');
  // A plate is matched by its letters and digits, 4 or more of them (analyzer.js plateWatch): a shorter one would
  // sit in the list and never raise an alert.
  if (norm.length < 4) return bad(res, 'A plate needs at least 4 letters or digits to be recognized.');
  if (db.plates.some(x => x.siteId === site.id && normPlate(x.plate) === norm)) return bad(res, `${plate} is already on the watchlist.`);
  const p = { id: uid('p_'), siteId: site.id, plate, note: text(req.body.note), t: Date.now() };
  db.plates.unshift(p); audit(`Plate added to watchlist: ${plate}`); res.json(p);
});
api.delete('/plates/:id', (req, res) => {
  const p = find(db.plates, req.params.id); if (!p || !sc(req).site(p.siteId)) return bad(res, 'Not found', 404);
  db.plates = db.plates.filter(x => x !== p); audit(`Plate removed from watchlist: ${p.plate}`); res.json({ ok: true });
});

// ---------- vehicles (plates the server's plate reader read) ----------
// The plates seen are the plate log's (vehicles.json, analyzer.js logPlates): one entry per visit of a plate to a
// camera (count, first and last sighting, the newest picture; shot: the newest picture the plate was read on and
// where the plate is in it), kept PLATE_DAYS (config.js) after its last sighting, apart from the AI's observations.
// Plates are read only on the cameras ticked on the Vehicles page (the site's analysis.plateCameras), while the
// site's plate reading is on (analyzer.js readsPlates): the list says which of the user's cameras those are
// right now (reading), so the page can name them. A plate read on a camera before it stopped reading plates stays
// listed until its entry goes.
function plateVisits(req) {
  const { siteId: site, camId, from = 0, to = Date.now() + 1 } = req.query;
  return vehicleLog.visits.filter(v => v.siteId === site && sc(req).rec(v) && (!camId || camId === 'all' || v.camId === camId) && v.lastSeen >= +from && v.firstSeen <= +to)
    .sort((a, b) => b.lastSeen - a.lastSeen); // newest first
}
// The plates the filters match, newest first, one page of them (shared.js paged), with the cameras reading now.
// ?latest=n: only the n most recently seen of them are paged (the Vehicles page's table); matched: how many match.
api.get('/vehicles', (req, res) => {
  const q = normPlate(req.query.q), by = new Map();
  for (const s of plateVisits(req)) {
    if (q && !s.plate.includes(q)) continue;
    const v = by.get(s.plate);
    if (v) { v.count += s.count; v.firstSeen = Math.min(v.firstSeen, s.firstSeen); v.cams.add(s.camId); v.shot ||= s.shot; continue; } // shot: the newest visit's that has one
    by.set(s.plate, { plate: s.plate, count: s.count, lastSeen: s.lastSeen, firstSeen: s.firstSeen, camId: s.camId, frame: s.frame, label: s.label, attributes: s.attributes, box: s.box, shot: s.shot, cams: new Set([s.camId]) });
  }
  const items = [...by.values()].map(v => ({ ...v, cams: [...v.cams], watch: plateWatch(v.plate, siteId(req)) || null }));
  const reading = db.cameras.filter(c => c.siteId === siteId(req) && sc(req).cam(c.id) && c.enabled !== false && readsPlates(c)).map(c => c.id);
  const latest = clamp(req.query.latest || items.length, 1, Math.max(1, items.length));
  res.json({ ...paged(items.slice(0, latest), req.query, 50, 500), matched: items.length, reading }); // a page at a time (?page, ?limit)
});
// One plate's visits within the filters, all of them, newest first (t: the last sighting of the visit); total: how
// many times it was seen.
api.get('/vehicles/:plate', (req, res) => {
  const items = plateVisits(req).filter(s => s.plate === req.params.plate).map(({ lastSeen, siteId: _, ...v }) => ({ ...v, t: lastSeen }));
  res.json({ plate: req.params.plate, watch: plateWatch(req.params.plate, siteId(req)) || null, total: items.reduce((n, v) => n + v.count, 0), items });
});

// ---------- analytics ----------
// Analytics covers the cameras face recognition watches (faces.js watchesFaces), of those only the ones the user
// may see: `cameras` in the answer. It is a report over what is already stored (the AI's looks, the alerts, the AI
// usage counters) and never makes an AI call or reads a camera. One answer is worked out per site, period and set
// of cameras and kept for ANALYTICS_KEEP_MS (shared.js once): the Dashboard, the Analytics page and every user
// with the same cameras share it, so opening a page does not go through every stored look again.
const ANALYTICS_KEEP_MS = 30e3;
api.get('/analytics', async (req, res) => {
  const days = Math.min(90, Number(req.query.days) || 7), site = siteId(req);
  const first = addDays(dayOf(), 1 - days); // the period's first day (New York days, public/js/time.js); it ends with today
  const cameras = db.cameras.filter(c => c.siteId === site && watchesFaces(c) && sc(req).cam(c.id)).map(c => c.id);
  const a = await once('analytics:' + digest(site, days, first, cameras), () => analytics(site, days, first, new Set(cameras)), ANALYTICS_KEEP_MS);
  // The per-camera table (each camera's counts, AI calls and cost) and the site's AI totals are the administrators'.
  res.json({ ...a, perCam: req.auth.admin ? a.perCam : null, cameras, usage: siteTotals(req, site) });
});
// One pass over the stored looks and one over the alerts, each record of another camera dropped before any work.
function analytics(site, days, first, ids) {
  const from = dayStart(first), dayList = Array.from({ length: days }, (_, i) => addDays(first, i));
  const daily = Object.fromEntries(dayList.map(d => [d, { people: 0, vehicles: 0, frames: 0, alerts: 0, peak: 0 }]));
  const hourly = Array.from({ length: 24 }, () => ({ people: 0, frames: 0 }));
  const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ people: 0, frames: 0 })));
  const perCam = {}, camRow = id => perCam[id] || (perCam[id] = { frames: 0, people: 0, vehicles: 0, alerts: 0, peak: 0 });
  const byRule = {}, totals = { frames: 0, alerts: 0, suspicious: 0 };
  if (!ids.size) return { days: dayList, daily, hourly, heat, perCam, byRule, totals };
  for (const o of observations.items) {
    if (o.t < from || !ids.has(o.camId) || o.siteId !== site) continue;
    const c = clock(o.t), d = daily[c.date], h = c.hour;
    if (d) { d.people += o.people; d.vehicles += o.vehicles; d.frames++; d.peak = Math.max(d.peak, o.people); }
    hourly[h].people += o.people; hourly[h].frames++;
    const hc = heat[(c.weekday + 6) % 7][h]; hc.people += o.people; hc.frames++;
    const pc = camRow(o.camId);
    pc.frames++; pc.people += o.people; pc.vehicles += o.vehicles; pc.peak = Math.max(pc.peak, o.people);
    totals.frames++;
  }
  for (const a of db.alerts) {
    if (a.time < from || !ids.has(a.camId) || a.siteId !== site) continue;
    const d = daily[dayOf(a.time)];
    if (d) d.alerts++;
    byRule[a.title] = (byRule[a.title] || 0) + 1;
    camRow(a.camId).alerts++;
    totals.alerts++; if (a.verdict === 'suspicious') totals.suspicious++;
  }
  // AI calls made for each of these cameras in the period (openrouter.js track: byDay[day].cams, the same New York days).
  for (const [d, day] of Object.entries(siteUsage(site).byDay)) if (d >= first) for (const [id, c] of Object.entries(day.cams || {})) {
    if (!ids.has(id)) continue;
    const pc = camRow(id); pc.calls = (pc.calls || 0) + c.calls; pc.tokens = (pc.tokens || 0) + c.tokens; pc.cost = (pc.cost || 0) + c.cost;
  }
  return { days: dayList, daily, hourly, heat, perCam, byRule, totals };
}

// ---------- reports ----------
// The Reports page (reports.js): the alerts of the user's cameras (someone with the whole site: every alert of the
// site) of the last `days` New York days. One answer per site, period, set of cameras and settings revision (a
// change of the shifts or the POS settings is in the next answer) is kept REPORT_KEEP_MS (shared.js once). Its AI
// cost rows are the administrators'.
const REPORT_KEEP_MS = 30e3;
api.get('/reports', async (req, res) => {
  const site = siteId(req), days = Math.min(ALERT_DAYS, Math.max(1, Math.round(Number(req.query.days)) || 7));
  if (!find(db.sites, site)) return bad(res, 'Pick a site first (the site button in the sidebar).');
  const cams = sc(req).site(site) ? null : db.cameras.filter(c => c.siteId === site && sc(req).cam(c.id)).map(c => c.id);
  const r = await once('reports:' + digest(site, days, dayOf(), cams || '*', siteSettings(site).rev || 0), () => buildReport(site, days, cams && new Set(cams)), REPORT_KEEP_MS);
  res.json({ ...r, ai: req.auth.admin ? r.ai : null });
});

// ---------- settings ----------
// Each site has its own settings (db.js siteSettings); GET and PUT act on the selected site. How people sign in is
// the server's (Settings → Security, admin.js). Each part of a site's settings has its own permission.
// The rows of a settings list (POS registers, shifts) with their ids: the one sent when it is a short text no other
// row has, else a new one (the page matches the stored rows to its own by id: core.js storedDiff).
const rowIds = list => { const seen = new Set(); return list.map(r => { let id = text(r.id).slice(0, 24); if (!/^[\w-]+$/.test(id) || seen.has(id)) id = uid('g_'); seen.add(id); return { ...r, id }; }); };
const SECTION_PERM = { openrouter: 'ai.configure', providers: 'ai.configure', analysis: 'ai.configure', agents: 'ai.configure', faces: 'watchlist.configure', clips: 'recordings.configure', notifications: 'notifications.configure', pos: 'ai.configure', reports: 'alerts.configure' };
api.get('/settings', (req, res) => res.json(pubSettings(siteId(req), req.auth)));
// Saves the sections that are sent, in this order: check, store in memory, write db.json (commit: a failed write
// puts everything back and answers with the error), and only then apply (streams, agents, face engine, workers).
// rev: the revision of the settings the page was filled from; a save made from older ones is refused (409), so a
// page that was open while the settings changed elsewhere cannot put its old values back.
// The answer is the settings as stored (the page compares them with what it sent) plus applied: the cameras in
// an alert rule that run with them now, and why the others do not (analyzer.js applyReport).
api.put('/settings', (req, res) => {
  const b = req.body || {}, site = find(db.sites, siteId(req)), sections = Object.keys(b).filter(k => k !== 'rev');
  if (sections.some(k => !SECTION_PERM[k] || !req.auth.can(SECTION_PERM[k]))) return denied(res);
  // A section is a set of fields. Anything else (a text, a number, a list) is refused here, before a field is stored.
  const odd = sections.find(k => !b[k] || typeof b[k] !== 'object' || Array.isArray(b[k]));
  if (odd) return bad(res, `Not saved: "${odd}" must be a set of fields.`);
  if (!site && sections.length) return bad(res, 'Pick a site first (the site button in the sidebar).');
  const s = site && siteSettings(site.id);
  if (sections.length && b.rev != null && Number(b.rev) !== (s.rev || 0))
    return bad(res, 'Not saved: these settings were changed somewhere else (another tab or device) after this page loaded them. The page now shows the current settings: make your change again and save.', 409);
  const old = s && structuredClone(s), undo = () => { if (site) db.siteSettings[site.id] = old; };
  const problems = [], after = []; // after: what a stored change needs done to take effect, run once it is on disk
  let posToken = ''; // a POS token this save made: in the answer, the one time it is shown whole
  if (sections.length) {
    const cams = db.cameras.filter(c => c.siteId === site.id), ownCam = id => cams.some(c => c.id === id);
    if (b.openrouter) {
      const o = pick(b.openrouter, ['model', 'maxTokens', 'temperature', 'jsonMode', 'thinking', 'thinkingTokens', 'referer']);
      if (typeof b.openrouter.apiKey === 'string' && !isMasked(b.openrouter.apiKey)) o.apiKey = b.openrouter.apiKey.trim();
      if ('model' in o && !String(o.model || '').trim()) delete o.model; // the default vision model is never empty: every agent set to Default uses it
      Object.assign(s.openrouter, o);
      for (const k of ['model', 'referer']) s.openrouter[k] = String(s.openrouter[k] ?? '').trim();
      s.openrouter.maxTokens = Math.min(200000, Math.max(100, Math.round(Number(s.openrouter.maxTokens)) || old.openrouter.maxTokens));
      s.openrouter.temperature = Math.min(2, Math.max(0, Number(s.openrouter.temperature) || 0));
      s.openrouter.thinking = !!s.openrouter.thinking; s.openrouter.jsonMode = !!s.openrouter.jsonMode;
      s.openrouter.thinkingTokens = Math.min(4096, Math.max(128, Math.round(Number(s.openrouter.thinkingTokens)) || old.openrouter.thinkingTokens));
    }
    // Direct providers: a masked key (********1234) means "keep the saved one".
    if (b.providers) for (const p of Object.keys(PROVIDERS)) {
      const v = b.providers[p], t = s.providers[p]; if (!v || !t) continue;

      const typed = typeof v.apiKey === 'string' && !isMasked(v.apiKey);
      if (typed) t.apiKey = v.apiKey.trim();
      if (p === 'openai') {
        const base = text(v.baseUrl).replace(/\/$/, '') || DEFAULTS.providers.openai.baseUrl;
        // The saved key stays with the server it was saved for (shared.js sameHost).
        if (!typed && t.apiKey && !sameHost(t.baseUrl || DEFAULTS.providers.openai.baseUrl, base)) problems.push(`${PROVIDERS.openai.label}: the base URL changed, so enter its API key again (or clear the key field for a server that needs none).`);
        t.baseUrl = base; t.label = text(v.label).slice(0, 40);
      }
    }
    if (b.openrouter || b.providers) after.push(() => resetModels(site.id), rereadStale);
    // Monitoring. Every camera reads it at its next frame (db.js camDetect); only the frame width is built into a
    // running AI stream, so the streams of the cameras whose width changed are restarted (not those with their own).
    if (b.analysis) {
      const widths = new Map(cams.map(c => [c.id, camDetect(c).frameCap]));
      const { motionGateV, motionOnlyV, plateCamerasV, frameWidthV, heartbeatSec, frameWidth, ...input } = b.analysis; // the upgrade marks are the server's
      // The frame width: blank or 0 = automatic (each camera's own picture width), else a number within its limits.
      if (frameWidth !== undefined) input.frameWidth = Number(frameWidth) > 0 ? frameWidth : undefined;
      mergeSection(s.analysis, DEFAULTS.analysis, input, SETTING_LIMITS.analysis);
      if (frameWidth !== undefined && !(Number(frameWidth) > 0)) s.analysis.frameWidth = 0;
      for (const k of ['defaultIntervalSec', 'frameWidth', 'retentionDays', 'maxObservations']) s.analysis[k] = Math.round(s.analysis[k]);
      if (heartbeatSec !== undefined && heartbeatSec !== '') s.analysis.heartbeatSec = cleanHeartbeat(heartbeatSec); // 0 = no heartbeat
      if (!SENSITIVITIES.includes(s.analysis.motionSensitivity)) s.analysis.motionSensitivity = old.analysis.motionSensitivity;
      if (!LOOK_MODES.includes(s.analysis.lookMode)) s.analysis.lookMode = old.analysis.lookMode;
      s.analysis.shadowModel = s.analysis.shadowModel.trim().slice(0, 200);
      s.analysis.plateCameras = [...new Set(s.analysis.plateCameras)].filter(ownCam); // the Vehicles page's ticks: cameras of this site only
      if ('plateCameras' in input) after.push(() => audit(`${site.name}: license plates are read on ${s.analysis.plateCameras.length} camera${s.analysis.plateCameras.length === 1 ? '' : 's'}`));
      after.push(() => restartProfile('ai', cams.filter(c => camDetect(c).frameCap !== widths.get(c.id)).map(c => c.id)));
    }
    // AI agents: one per enabled alert rule of the site, made from the rules (analyzer.js). Saved is only the model each
    // asks, by rule id: '' (Default, the default vision model) is kept as no entry, and the entries of rules no longer
    // in the site go.
    if (b.agents?.models && typeof b.agents.models === 'object' && !Array.isArray(b.agents.models)) {
      const mine = new Set(db.rules.filter(r => r.siteId === site.id).map(r => r.id)), models = {};
      for (const [id, m] of Object.entries({ ...s.agents.models, ...b.agents.models })) { const v = String(m || '').trim().slice(0, 200); if (mine.has(id) && v) models[id] = v; }
      s.agents.models = models;
    }
    if (b.faces) {
      const stream = () => JSON.stringify([s.faces.stream, s.faces.fps, s.faces.frameWidth]), before = stream();
      mergeSection(s.faces, DEFAULTS.faces, b.faces, SETTING_LIMITS.faces);
      if (!['main', 'sub'].includes(s.faces.stream)) s.faces.stream = old.faces.stream;
      s.faces.cameraIds = s.faces.cameraIds.filter(ownCam);
      for (const k of ['frameWidth', 'workers', 'minFacePx', 'alertCooldownSec', 'sightingGapSec']) s.faces[k] = Math.round(s.faces[k]);
      after.push(() => {
        if ('enabled' in b.faces) audit(`${site.name}: face recognition ${s.faces.enabled ? 'on' : 'off'}`);
        // The face settings are one set for every site (db.js shareFaces): the others take what was saved here.
        const others = shareFaces(site.id);
        if (others.length) { saveDb(); audit(`${site.name}: face settings saved, the same now in ${others.map(x => x.name).join(', ')}`); }
        if (stream() !== before) restartProfile('face', db.cameras.map(c => c.id));
        restartFaces();
      });
    }
    if (b.clips) {
      mergeSection(s.clips, DEFAULTS.clips, b.clips, SETTING_LIMITS.clips);
      for (const k of ['clipSeconds', 'extendedSeconds', 'preSeconds', 'retentionDays']) s.clips[k] = Math.round(s.clips[k]);
      s.clips.preSeconds = Math.min(s.clips.preSeconds, s.clips.clipSeconds - CLIP_AFTER_SEC); // the clip must reach past the alert's frame
      if (!['sub', 'main'].includes(s.clips.stream)) s.clips.stream = old.clips.stream;
      if ('enabled' in b.clips) after.push(() => audit(`${site.name}: alert video clips ${s.clips.enabled ? 'on' : 'off'}`));
    }
    if (b.notifications) {
      const n = pick(b.notifications, ['browser', 'minSeverity', 'webhookUrl', 'telegramChatId']);
      if (typeof b.notifications.telegramToken === 'string' && b.notifications.telegramToken !== '********') n.telegramToken = b.notifications.telegramToken.trim();
      if ('browser' in n) n.browser = !!n.browser;
      if ('minSeverity' in n && !SEVERITIES.includes(n.minSeverity)) problems.push(`Send alerts at or above: pick one of ${SEVERITIES.join(', ')}.`);
      for (const k of ['webhookUrl', 'telegramChatId']) if (k in n) n[k] = String(n[k] ?? '').trim();
      if (n.webhookUrl && !/^https?:\/\/\S+$/i.test(n.webhookUrl)) problems.push('Webhook URL: it must start with http:// or https://.');
      Object.assign(s.notifications, n);
    }
    // The POS feed (pos.js). newToken: a new token (the old one stops working), answered whole this once (posToken);
    // turning the feed on makes the first one. registers: [{ name, camId }], cameras of this site only.
    if (b.pos) {
      const p = b.pos;
      if ('enabled' in p) s.pos.enabled = !!p.enabled;
      if (Array.isArray(p.registers)) s.pos.registers = rowIds(p.registers.map(r => ({ id: r?.id, name: text(r?.name).slice(0, 40), camId: String(r?.camId || '') })).filter(r => r.name && ownCam(r.camId)).slice(0, 50));
      if (Array.isArray(p.exceptions)) s.pos.exceptions = [...new Set(p.exceptions.map(String))].filter(k => POS_KEYS.includes(k));
      if (p.windowSec !== undefined && p.windowSec !== '') s.pos.windowSec = Math.min(900, Math.max(30, Math.round(Number(p.windowSec)) || old.pos.windowSec));
      if (p.newToken || (s.pos.enabled && !s.pos.token)) { s.pos.token = newPosToken(); posToken = s.pos.token; after.push(() => audit(`${site.name}: new POS token made`)); }
      if (s.pos.enabled !== old.pos.enabled) after.push(() => audit(`${site.name}: POS feed ${s.pos.enabled ? 'on' : 'off'}`));
    }
    // Reports: the store's shifts (1 to 6, each a name and a start 'HH:MM', New York time), kept in the order of the day.
    if (Array.isArray(b.reports?.shifts)) {
      const list = rowIds(b.reports.shifts.map(x => ({ id: x?.id, name: text(x?.name).slice(0, 30), start: text(x?.start) })));
      if (!list.length || list.length > 6 || list.some(x => !x.name || !/^([01]\d|2[0-3]):[0-5]\d$/.test(x.start))) problems.push('Shifts: give 1 to 6 shifts, each with a name and a start time.');
      else if (new Set(list.map(x => x.start)).size < list.length) problems.push('Shifts: two shifts start at the same time.');
      else s.reports.shifts = list.sort((x, y) => x.start.localeCompare(y.start));
    }
    s.rev = (s.rev || 0) + 1;
    after.push(() => audit(`${site.name}: settings updated`));
  }
  if (problems.length) { undo(); return bad(res, 'Not saved. ' + problems.join(' ')); }
  if (!commit(res, undo)) return;
  for (const fn of after) fn();
  reconcile();
  res.json({ ...pubSettings(site?.id || '', req.auth), applied: site ? applyReport(site.id) : null, ...(posToken && { posToken }) });
});
// Check a provider's key (and base URL) from the form before saving: lists its models with it. vision: how many
// see pictures as its list says, null when its list does not say (the picture check asks them once saved).
const seeing = list => list.some(m => m.vision != null) ? list.filter(m => m.vision).length : null;
api.post('/ai/providers/:p/test', async (req, res) => {
  if (!ALL_PROVIDERS[req.params.p]) return bad(res, 'Unknown provider', 404);
  if (req.params.p === 'openrouter') {
    const typed = text(req.body.apiKey), key = typed && !isMasked(typed) ? typed : undefined;
    try { const list = await openRouterModels(siteId(req), key); return res.json({ ok: true, models: list.length, vision: seeing(list) }); }
    catch (e) { return res.json({ ok: false, error: e.message }); }
  }
  const over = { apiKey: req.body.apiKey, baseUrl: req.body.baseUrl }, has = !!providerConfig(siteId(req), req.params.p, over).apiKey;
  // A saved key (sent back masked) is used only for the address it was saved for (providers.js providerConfig).
  if (!has && isMasked(req.body.apiKey)) return res.json({ ok: false, error: 'The base URL changed: enter the API key again to test it.' });
  if (!has && req.params.p !== 'openai') return res.json({ ok: false, error: 'Enter the API key first.' });
  try { const list = await providerModels(siteId(req), req.params.p, over); res.json({ ok: true, models: list.length, vision: seeing(list), sample: list.slice(0, 5).map(m => m.id) }); }
  catch (e) { res.json({ ok: false, error: e.message }); }
});
// The looks compared with the site's compare model (analyzer.js shadowReport), for Settings → AI models.
api.get('/ai/shadow', (req, res) => { const site = needSite(req, res); if (site) res.json(shadowReport(site.id)); });
api.get('/openrouter/models', async (req, res) => { try { res.json(await listModels(siteId(req), req.query.refresh === '1')); } catch (e) { bad(res, e.message, 502); } });
// The picture check of one provider's models whose list does not say whether they see pictures, a few a call
// (openrouter.js checkPictures): since, from the run's first answer, keeps a failed model from being asked twice in a run.
api.post('/openrouter/models/check', async (req, res) => {
  const p = text(req.body.provider);
  if (!PROVIDERS[p]) return bad(res, 'Unknown provider', 404);
  try { res.json(await checkPictures(siteId(req), p, Number(req.body.since) || 0)); } catch (e) { bad(res, e.message, 502); }
});
api.post('/openrouter/test', async (req, res) => {
  const typed = text(req.body.apiKey), key = typed && !isMasked(typed) ? typed : undefined, site = siteId(req);
  try {
    // A model of a direct provider (providers.js) needs no OpenRouter key: only the model's own reply is tested.
    const direct = splitModel(req.body.model || siteSettings(site).openrouter.model).provider !== 'openrouter';
    const info = direct ? null : await testKey(site, key);
    const r = await chat({ siteId: site, key, model: req.body.model || undefined, maxTokens: 20, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] });
    res.json({ ok: true, key: info && { label: info.label, usage: info.usage, limit: info.limit, freeTier: info.is_free_tier }, reply: r.text, model: r.model });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});
// AI usage of the site, for Settings → AI models: what OpenRouter reports for the saved key, read live with it
// (key; keyError when OpenRouter refused or could not be reached), and the site's own calls per day, camera and
// model as the providers' replies counted them (rows, 60 days; allTime: since the site's counters began). Only
// reported numbers: nothing is estimated or filled in. Like every AI usage figure, the administrators' only (siteTotals).
api.get('/ai/usage', async (req, res) => {
  const site = needSite(req, res); if (!site) return;
  if (!siteTotals(req, site.id)) return denied(res);
  let key = null, keyError = '';
  try { key = await keyInfo(site.id); } catch (e) { keyError = e.message; }
  const { calls, errors, promptTokens, completionTokens, cost } = siteUsage(site.id);
  res.json({ at: Date.now(), key, keyError, rows: usageRows(site.id), allTime: { calls, errors, promptTokens, completionTokens, cost } });
});
api.post('/notifications/test', async (req, res) => {
  const { notifyAlert } = await import('./events.js');
  const site = needSite(req, res); if (!site) return;
  const fake = { id: 'test', siteId: site.id, time: Date.now(), severity: 'critical', title: 'Test alert', summary: 'This is a test notification from DFS Camera Monitoring.' };
  // To every channel that is set up, whatever the minimum severity; results: [{ channel, ok, error }] (none set up: []).
  const results = await notifyAlert(fake, { name: 'Test camera' }, site, null, { webhook: true, telegram: true });
  broadcast('alert-test', fake); res.json({ ok: true, results });
});
api.get('/rules/active/:camId', (req, res) => { const cam = sc(req).cam(req.params.camId) && find(db.cameras, req.params.camId); res.json(cam ? rulesFor(cam).map(r => r.name) : []); });

// ---------- local storage (server/storage.js) ----------
api.get('/storage', async (req, res) => res.json(await storageStatus(db.sites)));
api.get('/storage/browse', async (req, res) => { try { res.json(await browse(String(req.query.path || ''))); } catch (e) { bad(res, e.message); } });
api.post('/storage/check', async (req, res) => res.json(await checkTarget(req.body.dir)));
// Body: { dir, mode: '' | 'use' | 'replace', keepOld }. The move runs in the background; GET /storage follows it.
api.post('/storage/move', async (req, res) => {
  const b = req.body || {};
  try {
    const job = await moveStorage({ dir: b.dir, mode: String(b.mode || ''), keepOld: b.keepOld !== false }, flushAll);
    audit(job.restart ? `Storage folder set to ${job.to} (used after the next restart)` : `Storage moving to ${job.to}`);
    res.json(await storageStatus(db.sites));
  } catch (e) { bad(res, e.message); }
});

// ---------- stored frames (/frames) and alert video clips (/clips) ----------
// A site's stored pictures (kind 'images') or clips ('videos'), served from that site's own folder, wherever the
// storage folder is now (it follows a storage move, storage.js). File names are never reused, so they are cached for
// 7 days (by the signed-in browser only). Range requests let the browser seek in a clip.
// A file's first folder is its camera (or faces/<person>): the user must be allowed to see that camera or person,
// and the camera's or person's site says whose folder it is in. No path reaches another site's folder: a file is
// looked for in the one folder of the site its camera or person belongs to.
function storedFiles(kind, perms) {
  const r = express.Router(), serving = new Map(); // folder -> express.static of it
  // The site of a camera that still has a record: the camera itself, or what it left (a deleted camera's alerts,
  // observations and plate log keep their pictures).
  const camSite = id => (find(db.cameras, id) || db.alerts.find(x => x.camId === id) || observations.items.find(x => x.camId === id) || vehicleLog.visits.find(x => x.camId === id))?.siteId;
  r.use(requireAuth);
  r.use((req, res, next) => {
    // The folder checked here must be the folder served: express.static resolves ".." after this check, so a path
    // with a "." or ".." part, or a part that hides a separator (%2F, a backslash), is refused.
    let parts = null; try { parts = req.path.split('/').map(decodeURIComponent); } catch { /* a malformed escape */ }
    if (!parts || parts.some(p => p === '.' || p === '..' || /[\\/\0]/.test(p))) return bad(res, 'Not found', 404);
    const [, top = '', sub = ''] = parts;
    const a = req.auth, s = a.scope, person = top === 'faces' && faceDb.people.find(p => p.id === sub);
    const ok = (!perms || a.can(...perms)) && (top === 'faces' ? person && a.can('watchlist.view', 'alerts.view') && seesPerson(req, person)
      : s.all || s.cam(top) || db.alerts.some(x => x.camId === top && s.rec(x))); // a deleted camera's alerts keep their pictures
    const siteId = ok && (top === 'faces' ? person.siteId : camSite(top));
    if (!siteId) return bad(res, 'Not found', 404);
    req.storedIn = siteDir(siteId, kind);
    next();
  });
  r.use((req, res, next) => {
    const dir = req.storedIn;
    // The 7-day header goes on a file that is served, never on the "not found" of one that is missing for a moment
    // (the storage disk away, a move in progress): a browser would keep that answer for the 7 days too.
    if (!serving.has(dir)) { if (serving.size > 200) serving.clear(); serving.set(dir, express.static(dir, { cacheControl: false, index: false, setHeaders: res => res.set('Cache-Control', 'private, max-age=604800, immutable') })); }
    serving.get(dir)(req, res, next);
  });
  return r;
}
export const frames = storedFiles('images');
export const clips = storedFiles('videos', ['recordings.view']);
