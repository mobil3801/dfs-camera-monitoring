// Shared helpers, app state, API client, actions registry, modal/toast/popover. Every page imports from here.
// Dates and times: New York time, from the one module the server uses too (fmt, fmtT, fmtD, dayOf, dayStart, ...).
import { fmt, fmtHM, fmtDayLong, dayOf, addDays, DAY_RANGES, dayRange } from './time.js';
import { between, handBox } from './boxes.js';
export * from './time.js';
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// A count with its noun: "1 look", "3 looks" (many: the plural when it is not the noun with an s).
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
// How long ago. secs: in seconds while that is under a minute and a half (a live tile's AI tag), not "just now".
export const ago = (ms, secs = false) => { const s = Math.round((Date.now() - ms) / 1000); if (secs && s < 90) return Math.max(0, s) + ' s ago'; if (s < 45) return 'just now'; const m = Math.round(s / 60); if (m < 60) return m + ' min ago'; const h = Math.round(m / 60); return h < 36 ? h + ' h ago' : Math.round(h / 24) + ' d ago'; };
export const cap = s => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
// A form field's help line, under its input (t: HTML).
// A long explanation, the one way a page folds it: its first line, cut with "…", and a Read more button that shows
// all of it (and Read less). t is HTML; a text that changes later is set on its first span (.more > span).
export const more = t => `<span class="more"><span>${t}</span><button type="button" data-act="more" aria-expanded="false">Read more</button></span>`;
// A page's sections as a list of cards (Settings, the Admin Panel): items are [href, title, description, icon].
export const hubList = items => `<div class="setlist">${items.map(([h, t, d, i]) => `<a href="${h}"><i>${ic(i)}</i><span><b>${t}</b><small>${d}</small></span></a>`).join('')}</div>`;
// The way back from one of those sections to its list.
export const backLink = (href, label) => `<a href="${href}" class="btn sm ghost" style="margin-bottom:10px">${ic('prev', 'sm')} ${label}</a>`;
// A field's help line under it; fold: as a folded explanation (more).
export const hint = (t, fold) => `<small>${fold ? more(t) : t}</small>`;
export const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const P = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  live: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  playback: '<path d="M7 4.5v15l12-7.5z"/>',
  alerts: '<path d="M6 8a6 6 0 0112 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10 21a2 2 0 004 0"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  cases: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 012-2h2a2 2 0 012 2v2"/>',
  watchlist: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0113 0"/><path d="M16 4.5a3.5 3.5 0 010 7M21.5 20a6.5 6.5 0 00-4-6"/>',
  vehicles: '<path d="M5 16l1.5-5a2 2 0 011.9-1.4h7.2a2 2 0 011.9 1.4L19 16"/><rect x="3" y="16" width="18" height="4" rx="1"/>',
  analytics: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  rules: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  cameras: '<path d="M3 8h4l2-3h6l2 3h4v11H3z"/><circle cx="12" cy="13" r="3.5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/>',
  recorder: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="7" cy="12" r="1.2"/><path d="M11 12h8"/>',
  ai: '<path d="M12 3l1.8 4.6L18 9l-4.2 1.4L12 15l-1.8-4.6L6 9l4.2-1.4z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  site: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0119 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  bell: '<path d="M6 8a6 6 0 0112 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10 21a2 2 0 004 0"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
  palette: '<circle cx="12" cy="12" r="9"/><circle cx="8" cy="10" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="16" cy="10" r="1"/><path d="M12 21a3 3 0 010-6h2"/>',
  log: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5"/><path d="M5 20h14"/>',
  refresh: '<path d="M21 12a9 9 0 11-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  zap: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0116 0"/>',
  fire: '<path d="M12 3c1 4 5 5 5 10a5 5 0 01-10 0c0-3 2-4 2-6 2 1 3 3 3 5 1-2 1-5 0-9z"/>',
  file: '<path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4"/>',
  send: '<path d="M4 12l16-8-6 16-2-7z"/>',
  grid1: '<rect x="4" y="4" width="16" height="16" rx="2"/>',
  grid4: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  grid9: '<path d="M4 4h16v16H4zM9.3 4v16M14.6 4v16M4 9.3h16M4 14.6h16"/>',
  grid16: '<path d="M4 4h16v16H4zM8 4v16M12 4v16M16 4v16M4 8h16M4 12h16M4 16h16"/>',
  prev: '<path d="M15 6l-6 6 6 6"/>', next: '<path d="M9 6l6 6-6 6"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 014.5 5H9l2 2.5h8.5A1.5 1.5 0 0121 9v9.5a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 18.5z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3M14 9l2 2"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
  cash: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M6 10v4M18 10v4"/>'
};
export const ic = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[n] || ''}</svg>`;
// A number tile of a row of them (<div class="kpis">): its label, value and the line under it. icon: an ic() name
// (size: its class); href: the tile is a link; bad: the value is a problem (shown red).
// An amount of US dollars: cents from $1 up, four decimals under it (one AI call costs a fraction of a cent).
export const money = n => { const v = Number(n) || 0; return '$' + v.toFixed(Math.abs(v) >= 1 ? 2 : 4); };
export const kpi = (label, value, sub = '', { icon = '', size = 'sm', href = '', bad = false } = {}) => {
  const tag = href ? 'a' : 'div';
  return `<${tag} class="kpi"${href ? ` href="${href}"` : ''}><div><small>${label}</small><b${bad ? ' style="color:var(--crit)"' : ''}>${value}</b><span>${sub}</span></div>${icon ? `<i>${ic(icon, size)}</i>` : ''}</${tag}>`;
};

// The words for the server's detector's state (server/detector.js detectorStatus: Settings → AI models, Admin Panel → System).
export const DETECTOR_STATES = { off: 'off', downloading: 'downloading its model', starting: 'starting', ready: 'running', tuning: 'being tuned to this processor', error: 'not running' };

// ---------- state ----------
// site: the selected site. rules, settings, ai and counts are that site's (reload() fetches them again on a switch).
// The selected site is this tab's own, kept in the tab's session storage: a reload of the page shows the same site,
// whatever site another tab or window of this browser shows. The browser's local storage holds the site picked last
// on this device (pickedSite), which only a new tab starts with: were it the tabs' one shared value, a tab that
// shows another site would write its own over it, and a reload here would open that site instead.
const SITE_KEY = 'dfs.site';
const stored = (store, set) => { try { return set === undefined ? window[store].getItem(SITE_KEY) || '' : window[store].setItem(SITE_KEY, set); } catch { return ''; } }; // no storage: the server picks the site
export const S = { sites: [], cameras: [], recorders: [], rules: [], ruleGroups: [], brands: {}, settings: {}, ai: {}, counts: {}, site: stored('sessionStorage') || stored('localStorage') };
// The site was picked by hand (app.js setSite): new tabs of this browser start with it too.
export const pickedSite = () => stored('localStorage', S.site);
export const siteOf = id => S.sites.find(s => s.id === id);
export const camOf = id => S.cameras.find(c => c.id === id);
// Test-pattern cameras (source 'demo') are for trying the app: every camera view and picker leaves them out while
// a real camera is on (the DVR / NVR & Cameras page still lists them, to edit or delete them).
export const shownCams = (cams = S.cameras) => S.cameras.some(c => c.sourceType !== 'demo' && c.enabled !== false) ? cams.filter(c => c.sourceType !== 'demo') : cams;
// Seconds between two AI looks at a camera, as the server works it out (analyzer.js camIntervalSec). a: the site's
// monitoring settings, or the unsaved ones of the settings form.
// Motion sensitivity choices (server/motion.js SENSITIVITY), for the Monitoring card and a camera's own setting.
export const SENSITIVITY_OPTS = [['low', 'Low'], ['normal', 'Normal'], ['high', 'High']];
export const aiInterval = (c, a = S.settings.analysis) => (a?.cameraIntervals && c.ai?.intervalSec) || +a?.defaultIntervalSec || 20;
// Is the camera monitored on motion (not continuously), as the server works it out (db.js camDetect)?
export const aiOnMotion = (c, a = S.settings.analysis) => c.ai?.detect?.mode ? c.ai.detect.mode === 'motion' : !!a?.motionGate;
export const camsOfSite = (site = S.site) => shownCams(S.cameras.filter(c => c.siteId === site));
// The alert rules a camera is in (server: db.js camRules): the enabled rules of the selected site that have it
// ticked. Only such a camera is analyzed by the AI; there is no other AI switch.
export const camRules = c => S.rules.filter(r => r.enabled && r.cameraIds?.includes(c.id));
export const aiWatched = c => c.enabled !== false && camRules(c).length > 0;
export const pref = (k, v) => { const key = 'dfs.' + k; if (v === undefined) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } } localStorage.setItem(key, JSON.stringify(v)); };

// ---------- who is signed in, and what they may use ----------
// S.me: the signed-in user (server: accounts.js meView), with every permission their roles give ("module.action",
// server/permissions.js). The server checks each request itself; here the same permissions only decide what is
// shown. can(): any one of the listed permissions.
export const can = (...perms) => perms.some(p => S.me?.perms.includes(p));
// The site's license plate reading switch and the cameras ticked for it (the Vehicles page; server:
// analysis.plateReading and analysis.plateCameras, analyzer.js readsPlates).
export const platesOn = () => S.settings?.analysis?.plateReading !== false;
export const plateCams = () => (S.settings?.analysis?.plateCameras || []).filter(id => camOf(id));
const CAM_SETUP = ['cameras.create', 'cameras.edit'];
// The permission each page needs (any one; null = every signed-in user). The sidebar, the dashboard's shortcuts
// and the router read it.
export const PAGE_PERMS = {
  dashboard: null, live: ['live.view'], playback: ['recordings.view'], alerts: ['alerts.view'], search: ['events.view'], cases: ['cases.view'],
  watchlist: ['watchlist.view'], faces: ['watchlist.view'], vehicles: ['events.view'], analytics: ['analytics.view'], reports: ['alerts.view'], rules: ['ai.view'],
  devices: ['cameras.view'], settings: null, admin: ['users.view', 'roles.view', 'security.view', 'servers.view']
};
export const canPage = k => !PAGE_PERMS[k] || can(...PAGE_PERMS[k]);
// The permission behind each control, by the name the pages give it: a button or link (data-act), a form
// (data-form: its save button), a switch or field that saves on change (data-chg). A control that is not listed
// is for everyone. Someone without the permission does not get the control: buttons are hidden, switches disabled.
const CONTROL_PERMS = {
  act: {
    'al-verdict': ['alerts.edit'], 'al-resolve': ['alerts.edit'], 'al-reopen': ['alerts.edit'], 'resolve-all': ['alerts.edit'], 'al-del': ['alerts.delete'], 'al-batch-verdict': ['alerts.edit'], 'al-batch-del': ['alerts.delete'],
    'al-ack': ['alerts.edit'], 'al-keep': ['alerts.edit'], 'al-release': ['alerts.delete'], 'al-case': ['cases.create', 'cases.edit'], 'case-unlink': ['cases.edit'],
    'al-report': ['cases.create'], 'case-from-alert': ['cases.create'], 'case-new': ['cases.create'], 'case-edit': ['cases.edit'], 'case-close': ['cases.edit'], 'case-del': ['cases.delete'],
    'rec-new': ['cameras.create'], 'rec-edit': ['cameras.edit'], 'rec-test': CAM_SETUP, 'rec-auto': CAM_SETUP, 'rec-scan': CAM_SETUP, 'rec-del': ['cameras.delete'],
    'cam-new': ['cameras.create'], 'cam-demo': ['cameras.create'], 'cam-edit': ['cameras.edit'], 'cam-test': CAM_SETUP, 'cam-del': ['cameras.delete'],
    'onvif-scan': ['cameras.create'], 'onvif-add': ['cameras.create'],
    'face-add': ['watchlist.create'], 'face-del': ['watchlist.delete'], 'face-sight-del': ['watchlist.delete'], 'face-merge': ['watchlist.edit'], 'face-group': ['watchlist.edit'], 'face-settings': ['watchlist.configure'],
    'veh-watch': ['watchlist.create'], 'veh-unwatch': ['watchlist.delete'],
    'rule-new': ['ai.create'], 'rule-del': ['ai.delete'], 'cam-analyze': ['ai.edit'], 'ask-open': ['ai.view'], 'ask-cam': ['ai.view'],
    'or-test': ['ai.configure'], 'pv-test': ['ai.configure'], 'models-load': ['ai.configure'], 'notif-test': ['notifications.configure'], 'pos-token': ['ai.configure'], 'pos-reg-add': ['ai.configure'], 'shift-add': ['alerts.configure'],
    'site-move': ['settings.configure'], 'site-del': ['settings.delete'], 'storage-browse': ['settings.configure'], 'storage-use': ['settings.configure'], 'storage-replace': ['settings.configure'],
    'cam-snap': ['live.view'], bell: ['alerts.view'], 'search-open': ['events.view'],
    'user-new': ['users.create'], 'user-edit': ['users.edit'], 'user-suspend': ['users.edit'], 'user-reactivate': ['users.edit'], 'user-reset': ['users.manage'], 'user-end': ['users.manage'], 'user-del': ['users.delete'],
    'role-new': ['roles.create'], 'role-copy': ['roles.create'], 'role-edit': ['roles.edit'], 'role-del': ['roles.delete'], 'mail-test': ['security.configure']
  },
  form: {
    'al-comment': ['alerts.edit'], 'al-case': ['cases.create', 'cases.edit'], case: ['cases.create', 'cases.edit'], rec: CAM_SETUP, 'rec-import': ['cameras.create'], cam: CAM_SETUP,
    face: ['watchlist.edit'], 'face-enroll': ['watchlist.create'], 'face-settings': ['watchlist.configure'], rule: ['ai.create', 'ai.edit'],
    'set-ai': ['ai.configure'], 'set-notif': ['notifications.configure'], 'set-clips': ['recordings.configure'], 'set-pos': ['ai.configure'], 'veh-cams': ['ai.configure'], 'set-shifts': ['alerts.configure'], site: ['settings.create', 'settings.edit'], 'site-move': ['settings.configure'],
    'storage-move': ['settings.configure'], 'set-auth': ['security.configure'], user: ['users.create', 'users.edit'], 'user-reset': ['users.manage'], role: ['roles.create', 'roles.edit'],
    'role-perms': ['roles.edit'], 'role-del': ['roles.delete']
  },
  chg: { 'rule-toggle': ['ai.edit'], 'face-photo': ['watchlist.create'], 'faces-on': ['watchlist.configure'], 'veh-plates': ['ai.configure'] }
};
const allowed = (kind, name) => !CONTROL_PERMS[kind][name] || can(...CONTROL_PERMS[kind][name]);
// Applied to everything a page draws, as it is drawn.
function applyPerms(root) {
  if (!S.me) return;
  const each = (sel, fn) => { if (root.matches?.(sel)) fn(root); root.querySelectorAll?.(sel).forEach(fn); };
  each('[data-act]', el => { if (!allowed('act', el.dataset.act)) el.hidden = true; });
  each('form[data-form]', f => { if (!allowed('form', f.dataset.form)) f.querySelectorAll('button[type=submit],button:not([type])').forEach(b => { b.hidden = true; }); });
  each('[data-chg]', el => { if (!allowed('chg', el.dataset.chg)) el.disabled = true; });
}
new MutationObserver(list => { for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1) applyPerms(n); }).observe(document.documentElement, { childList: true, subtree: true });

// ---------- API ----------
// Every call carries the selected site (?siteId=): each site is independent, and the server answers and acts for that
// site only (settings, rules, watchlists, cases, search, AI). A path that names a siteId itself keeps its own.
const withSite = path => /[?&]siteId=/.test(path) ? path : `${path}${path.includes('?') ? '&' : '?'}siteId=${encodeURIComponent(S.site)}`;
// TAB: this tab's own name, sent with every call. The server puts it on the 'config' event a change of this tab
// causes, so the tab that made a change does not load it again (app.js syncConfig).
export const TAB = Math.random().toString(36).slice(2) + Date.now().toString(36);
// writing(): is a call that changes something on the server on its way? An update of the page waits for it (app.js working).
let writes = 0;
export const writing = () => writes > 0;
export async function api(path, opts = {}) {
  const method = opts.method || (opts.body ? 'POST' : 'GET');
  if (method === 'GET') return call(path, opts, method);
  writes++;
  try { return await call(path, opts, method); } finally { writes--; }
}
async function call(path, opts, method) {
  const o = { method, cache: 'no-store', headers: { 'X-Client': TAB } };
  if (opts.body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(opts.body); }
  // A network failure (server stopped or restarting) gives the browser's bare "Failed to fetch": say what it means.
  const res = await fetch('/api' + (/^\/(admin|me|auth|session|login|logout)\b/.test(path) ? path : withSite(path)), o).catch(() => { throw new Error('Cannot reach the DFS server. Make sure it is running on this address, then try again.'); });
  if (res.status === 401 && !/^\/(login|auth)\b/.test(path)) { window.dispatchEvent(new Event('dfs:login')); throw new Error('Login required'); }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  // A 404 without the API's own error text means the server is older than this page (its code changed on disk).
  const msg = data?.error || (res.status === 404 ? 'The server is running an older version of the app than this page. Restart the app, then reload this page.' : `HTTP ${res.status}`);
  if (!res.ok) { const e = new Error(msg); e.status = res.status; e.data = data; throw e; }
  return data;
}
// Tell the server about trouble in this browser (a script error, live video that stalled or fell back): the Admin
// Panel's System tab shows it and the server log keeps it (server/metrics.js). At most 10 a page load, a text once.
const reported = new Set();
export function report(kind, msg) {
  msg = String(msg || '').slice(0, 300);
  if (!msg || !S.me || reported.has(msg) || reported.size >= 10) return;
  reported.add(msg);
  fetch('/api/client-report', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, msg, page: location.hash.split('/')[0] }) }).catch(() => { /* offline */ });
}
export async function reload() {
  const b = await api('/bootstrap');
  Object.assign(S, b);
  applyPerms(document.documentElement); // the permissions may have changed since the page was drawn
  S.site = b.siteId; // the server's pick when the stored site no longer exists
  stored('sessionStorage', S.site);
  return S;
}

// ---------- saving settings ----------
// The one way a section of the selected site's settings is saved (PUT /settings; server/api.js). The server stores
// it, writes its database and applies it before it answers, and refuses a save made from settings that changed
// somewhere else since this page loaded them (rev): the page then shows the current ones. Resolves to
// { notes, applied }: notes: every value the server stored differently from what was sent (storedDiff); applied:
// the cameras in alert rules that run with the settings now and why the others do not (server/analyzer.js applyReport).
export async function saveSettings(body) {
  let got;
  try { got = await api('/settings', { method: 'PUT', body: { ...body, rev: S.settings.rev } }); }
  catch (e) {
    if (e.status === 409) { closeModal(); await reload(); window.dispatchEvent(new Event('hashchange')); }
    throw e;
  }
  await reload();
  window.dispatchEvent(new Event('dfs:saved')); // the form's values are the stored ones again (app.js editing)
  return { notes: storedDiff(body, got), applied: got.applied, got };
}
// What the server stored differently from what a save sent: [{ path, key, sent, stored }] (stored undefined: the
// server does not know that setting). Keys and other secrets come back masked and are left out; records in a list
// (the POS registers, the Reports shifts) are matched by id; a field left empty that the server has no value for is the same.
const SECRET = /apiKey|token|password/i;
export function storedDiff(sent, got, path = '') {
  const out = [];
  for (const [k, v] of Object.entries(sent || {})) {
    const g = got?.[k], p = path ? `${path}.${k}` : k;
    if (SECRET.test(k) || v === undefined) continue;
    if (Array.isArray(v)) {
      if (v.some(x => x && typeof x === 'object')) v.forEach(x => out.push(...storedDiff(x, (g || []).find(y => y.id === x.id), `${p}.${x.id}`)));
      else if (String([...v].sort()) !== String([...(g || [])].sort())) out.push({ path: p, key: k, sent: v, stored: g });
    } else if (v && typeof v === 'object') out.push(...storedDiff(v, g, p));
    else if (!(v === '' && g == null) && !(typeof g === 'number' ? Number(v) === g : typeof g === 'boolean' ? !!v === g : String(v ?? '').trim() === String(g ?? ''))) out.push({ path: p, key: k, sent: v, stored: g });
  }
  return out;
}
// A note's field as the form names it: its data-label (a field in a table, with no label of its own: the AI agents'
// models, "<rule name>: model"), else the text its label starts with (a row's field: "<row name>: <key>"), else the
// setting's path. The field is named
// like the setting, or "<parent>_<key>" (a field of a row of a settings table: "<row id>_<key>"; an agent's model:
// "models_<rule id>"), or "d_<key>" (a camera's detection settings).
function labelOf(form, n) {
  const parts = n.path.split('.'), names = [`${parts.at(-2)}_${n.key}`, `d_${n.key}`, n.key];
  for (const name of names) {
    const el = form?.elements[name], one = el instanceof RadioNodeList ? el[0] : el, label = one?.closest?.('label'), first = label?.firstChild;
    if (one?.dataset?.label) return one.dataset.label;
    const text = (first?.nodeType === 3 ? first.textContent : '').split(/[:(]/)[0].trim();
    if (text) return text;
    if (el && name !== n.key) return `${form.elements[`${parts.at(-2)}_name`]?.value || parts.at(-2)}: ${n.key}`; // a row of a settings table (POS registers, shifts) has no labels
  }
  return n.path;
}
const shown = v => Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : v === '' ? 'empty' : String(v);
// The message after a save: what was saved (and applied), then every value the server stored differently, by the
// name of its field in the form. Call it while the form is still on the page.
export function savedToast(what, notes = [], form = null, applied = '') {
  const lines = notes.map(n => `${labelOf(form, n)}: ${n.stored === undefined ? 'not applied, the running server does not know this setting (restart the app so it runs this version).' : `saved as ${shown(n.stored)}, not ${shown(n.sent)}.`}`);
  toast([what, applied, ...lines].filter(Boolean).join(' '), notes.some(n => n.stored === undefined) ? 'error' : 'plain', lines.length || applied ? 12000 : 5000);
}
// applyReport (server/analyzer.js) in words.
export const appliedText = a => !a ? '' : `${a.running} camera${a.running === 1 ? '' : 's'} in alert rules ${a.running === 1 ? 'runs' : 'run'} with these settings now.` + (a.idle.length ? ` Not analyzed: ${a.idle.map(c => `${c.name} (${c.reason})`).join('; ')}.` : '');

// ---------- actions (event delegation) ----------
const acts = {}, chgs = {}, forms = {};
export const onAct = (name, fn) => { acts[name] = fn; };
export const onChange = (name, fn) => { chgs[name] = fn; };
export const onForm = (name, fn) => { forms[name] = fn; };
// A handler that fails (the server refused, or cannot be reached) says so on the page: a click that did nothing and
// said nothing looks as if it had worked. Handlers that say their own failure (busy, a try of their own) never get
// here; the session's end has its own screen (app.js dfs:login). A fault of the page itself is reported (report).
const failed = err => { const m = err?.message || String(err); if (/Login required/.test(m)) return; toast(m, 'error'); if (!/Cannot reach the DFS server/.test(m)) report('error', m); };
const run = (fn, t, e) => { try { fn(t, e)?.catch?.(failed); } catch (err) { failed(err); } };
document.addEventListener('click', e => { const t = e.target.closest('[data-act]'); if (t && acts[t.dataset.act] && allowed('act', t.dataset.act)) { e.preventDefault(); run(acts[t.dataset.act], t, e); } });
document.addEventListener('change', e => { const t = e.target.closest('[data-chg]'); if (t && chgs[t.dataset.chg]) run(chgs[t.dataset.chg], t, e); });
onAct('more', t => { const open = t.parentElement.classList.toggle('open'); t.textContent = open ? 'Read less' : 'Read more'; t.setAttribute('aria-expanded', open); });

// A day field, the one way a page asks for a day. <input type="date"> holds the day (YYYY-MM-DD, a New York day) and
// submits it with its form, but the browser writes it in the device's own order (mm/dd/yyyy, dd/mm/yyyy...); the
// field shows it the way the site writes days instead ('Fri, Dec 18, 2026', fmtDayLong) over the input, whose own
// text is hidden (.datef in app.css). A click anywhere on it opens the calendar; typing into it still works.
// attrs: the input's other attributes (name, min, max, data-...); empty: the text while no day is picked.
export const dateField = (label, attrs, value = '', empty = 'Any day') =>
  `<label class="f">${label}<span class="datef"><input type="date" ${attrs} value="${esc(value)}" data-empty="${esc(empty)}"><span aria-hidden="true">${esc(value ? fmtDayLong(value) : empty)}</span></span></label>`;
const showDate = i => { i.nextElementSibling.textContent = i.value ? fmtDayLong(i.value) : i.dataset.empty; };
for (const ev of ['input', 'change']) document.addEventListener(ev, e => { if (e.target.matches?.('.datef > input')) { showDate(e.target); markQuick(e.target); } });
// The quick ranges of a From / To filter, the one way a page offers them: Today, Yesterday, This week, Last week,
// This month (time.js DAY_RANGES). It goes into the same .formgrid as the filter's two day fields: a click fills
// them (kept within the days the fields allow, their min and max) and tells the page as a change of To does, so the
// page needs no code of its own for it. The range the fields show is the one marked, also after a day is picked by hand.
// from, to: the days the fields start with; min, max: the fields' own.
const rangeIn = (k, min, max) => dayRange(k).map(d => (min && d < min ? min : max && d > max ? max : d));
// The range two days are, the first of them when two are the same days (on a Monday, Today and This week).
const quickOn = (from, to, min, max) => DAY_RANGES.find(([k]) => { const r = rangeIn(k, min, max); return r[0] === from && r[1] === to; })?.[0];
export const quickDays = (from, to, min = '', max = '') => `<div class="wide"><div class="seg quickdays" role="group" aria-label="Quick date ranges">${DAY_RANGES.map(([k, l]) => `<button type="button" class="${k === quickOn(from, to, min, max) ? 'on' : ''}" data-act="quick-days" data-v="${k}">${l}</button>`).join('')}</div></div>`;
const quickFields = el => [...(el.closest('.formgrid')?.querySelectorAll('.datef > input') || [])].slice(0, 2);
function markQuick(el) {
  const [f, t] = quickFields(el); if (!t) return;
  const on = quickOn(f.value, t.value, f.min, t.max);
  for (const b of f.closest('.formgrid').querySelectorAll('[data-act="quick-days"]')) b.classList.toggle('on', b.dataset.v === on);
}
onAct('quick-days', b => {
  const [f, t] = quickFields(b); if (!t) return;
  [f.value, t.value] = rangeIn(b.dataset.v, f.min, t.max);
  f.dispatchEvent(new Event('input', { bubbles: true })); t.dispatchEvent(new Event('change', { bubbles: true }));
});
document.addEventListener('click', e => { const i = e.target.closest?.('.datef > input'); if (i) try { i.showPicker(); } catch { /* open already, or the browser has no picker to show */ } });
document.addEventListener('submit', async e => {
  const f = e.target.closest('form[data-form]'); if (!f || !forms[f.dataset.form]) return;
  e.preventDefault();
  const btn = f.querySelector('button[type=submit],button:not([type])'); const label = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spin"></span>' + (btn.textContent || ''); }
  try { await forms[f.dataset.form](new FormData(f), f, e.submitter); }
  catch (err) { toast(err.message, 'error'); }
  finally { if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = label; } }
});

// Wrap an async button action with a spinner and error toast.
// Copy text and say so on the button that asked for it.
export const copyText = (btn, text) => navigator.clipboard.writeText(text).then(() => { btn.textContent = 'Copied'; }, () => { btn.textContent = 'Copy blocked'; });

export async function busy(btn, fn) {
  const label = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin"></span> ' + btn.textContent;
  try { return await fn(); } catch (e) { toast(e.message, 'error'); } finally { if (btn.isConnected) { btn.disabled = false; btn.innerHTML = label; } }
}

// A paged list's pager, the one way a page shows one (the server's side: shared.js paged; r is its answer): how many
// there are, and Previous / Page n of m / Next when there is more than one page. Its buttons carry the data-act act,
// the page they go to (data-p) and key (data-k: which of the page's lists).
export const pager = (r, act, what, key = '') => `<div class="row pager"><span class="muted small">${r.total} ${what}</span><span class="sp"></span>${r.pages > 1 ? `<button class="btn sm" data-act="${act}" data-k="${key}" data-p="${r.page - 1}" ${r.page <= 1 ? 'disabled' : ''}>${ic('prev', 'sm')} Previous</button><span class="small">Page ${r.page} of ${r.pages}</span><button class="btn sm" data-act="${act}" data-k="${key}" data-p="${r.page + 1}" ${r.page >= r.pages ? 'disabled' : ''}>Next ${ic('next', 'sm')}</button>` : ''}</div>`;

// ---------- overlays ----------
export function modal(title, body, { wide = false } = {}) {
  $('#modalroot').innerHTML = `<div class="modalbg"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="hd"><h3>${esc(title)}</h3><button class="iconbtn sm" data-act="modal-x" aria-label="Close">${ic('x', 'sm')}</button></div><div class="mbody">${body}</div></div></div>`;
  window.dispatchEvent(new Event('dfs:dom'));
  return $('#modalroot .mbody');
}
export const closeModal = () => { $('#modalroot').innerHTML = ''; window.dispatchEvent(new Event('dfs:dom')); };

// A question before something is done, the one way a page asks one: a dialog of the page itself, over whatever is
// open (a dialog of modal() stays under it), in place of the browser's own confirm() and prompt() boxes, which
// cannot be styled, stop the whole page and look different in every browser. Both resolve when the dialog closes.
//   confirmBox(text, opts): true for its button, false for Cancel, Escape, a click beside it or leaving the page.
//   promptBox(text, opts): the text typed (may be empty), or null when it was cancelled.
// text: the question, then what it means ("Delete camera X? Its alerts stay."): a short question is the dialog's
// title. opts: ok (the button's words), danger (a red button: something is deleted or cannot be undone), title;
// for promptBox also label, value, placeholder and maxlength of its field.
let asked = null; // the open question: () => cancels it
function ask(text, { title = 'Please confirm', ok = 'OK', danger = false } = {}, field = null) {
  asked?.();
  const cut = text.indexOf('? '), q = cut < 0 ? text : text.slice(0, cut + 1), short = q.length <= 70 && (cut >= 0 || text.endsWith('?'));
  const head = short ? q : title, body = short ? text.slice(q.length).trim() : text;
  const root = $('#askroot'), before = document.activeElement;
  root.innerHTML = `<div class="askbg"><form class="modal ask" role="alertdialog" aria-modal="true" aria-labelledby="askhead"${body ? ' aria-describedby="askbody"' : ''} novalidate>
    <h3 id="askhead">${esc(head)}</h3>${body ? `<p id="askbody">${esc(body)}</p>` : ''}
    ${field ? `<label class="f">${esc(field.label || '')}<input name="v" value="${esc(field.value || '')}" placeholder="${esc(field.placeholder || '')}" maxlength="${field.maxlength || 300}" autocomplete="off"></label>` : ''}
    <div class="askbtns"><button type="button" class="btn" data-no>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}">${esc(ok)}</button></div></form></div>`;
  const form = root.querySelector('form');
  return new Promise(resolve => {
    const done = v => { if (asked !== cancel) return; asked = null; root.innerHTML = ''; if (before?.isConnected) before.focus?.(); resolve(v); };
    const cancel = () => done(field ? null : false);
    asked = cancel;
    form.addEventListener('submit', e => { e.preventDefault(); done(field ? form.elements.v.value.trim() : true); });
    form.querySelector('[data-no]').addEventListener('click', cancel);
    root.firstElementChild.addEventListener('click', e => { if (e.target === e.currentTarget) cancel(); });
    // The Tab key stays inside the dialog.
    form.addEventListener('keydown', e => {
      if (e.key !== 'Tab') return;
      const els = [...form.querySelectorAll('input,button')], i = els.indexOf(document.activeElement), to = els[(i + (e.shiftKey ? -1 : 1) + els.length) % els.length];
      e.preventDefault(); to.focus();
    });
    // The field when there is one; else Cancel for a red button (Enter must not delete by accident), its own button otherwise.
    (form.elements.v || (danger ? form.querySelector('[data-no]') : form.querySelector('button:not([data-no])'))).focus();
  });
}
export const confirmBox = (text, opts) => ask(text, opts);
export const promptBox = (text, opts = {}) => ask(text, opts, opts);
// Another page (a link, the back button) leaves the question unanswered.
window.addEventListener('hashchange', () => asked?.());
// Is a dialog open: one of modal() or a question?
export const overlayOpen = () => !!$('#modalroot').firstChild || !!asked;

// A form field that is not filled in as it must be (required, a number out of range, no email address): the reason
// is said by the page, in a note under the first such field, in place of the browser's own bubble. The words are the
// browser's (validationMessage, in its language); the field gets the cursor. The note goes when the field changes,
// loses the cursor or moves (scrolling), and with Escape.
let tip = null, tipPass = false;
const dropTip = () => { tip?.remove(); tip = null; };
document.addEventListener('invalid', e => {
  e.preventDefault(); // no bubble of the browser's own
  if (tipPass) return; // one check of a form names every wrong field: the first one speaks
  tipPass = true; setTimeout(() => { tipPass = false; });
  dropTip();
  const el = e.target; el.focus();
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return toast(el.validationMessage, 'error'); // a field that is not on screen
  tip = document.createElement('div'); tip.className = 'fieldtip'; tip.setAttribute('role', 'alert'); tip.textContent = el.validationMessage;
  document.body.appendChild(tip);
  const below = r.bottom + 6 + tip.offsetHeight <= innerHeight;
  Object.assign(tip.style, { left: Math.max(10, Math.min(r.left, innerWidth - tip.offsetWidth - 10)) + 'px', top: (below ? r.bottom + 6 : Math.max(10, r.top - tip.offsetHeight - 6)) + 'px' });
  for (const ev of ['input', 'change', 'blur']) el.addEventListener(ev, dropTip, { once: true });
}, true);
for (const ev of ['scroll', 'resize']) window.addEventListener(ev, dropTip, true);
// Saves a file the page made or fetched (a snapshot, a report's CSV) under a name, as a download.
export function saveFile(blob, name) {
  const a = document.createElement('a'), url = URL.createObjectURL(blob);
  a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 60e3);
}
// Why the site's AI is off, as a sentence for the pages; '' while it is set up. No provider is the default: a site
// needs a provider's key and a default vision model of a provider with a key (server: openrouter.js aiMissing, S.ai.missing).
export const aiOff = () => S.ai.hasKey ? '' : `AI is not set up for this site: ${esc(S.ai.missing || 'no AI provider has an API key')}.`;
// When most AI looks of the site fail (server: analyzer.js aiTrouble, S.ai.trouble): the note on the pages that show
// alerts (Dashboard, Alerts), redrawn with each status (app.js dfs:status). Empty while all is well.
export function aiTroubleNote() {
  const t = S.ai?.trouble;
  return `<div data-ai-trouble>${t ? `<div class="note err" style="margin-bottom:14px"><b>The AI is failing:</b> ${t.failed} of its last ${t.looks} looks failed (since ${fmtHM(t.since)}), so the alert rules are not being judged on those frames and alerts may be missed. Last error: ${esc(t.lastError)}. ${can('ai.configure') ? 'Check the AI key and model in <a href="#settings/ai">Settings → AI models</a>.' : 'Tell an administrator.'}</div>` : ''}</div>`;
}
window.addEventListener('dfs:status', () => { const html = aiTroubleNote(); document.querySelectorAll('[data-ai-trouble]').forEach(el => { el.outerHTML = html; }); });
onAct('modal-x', closeModal);
// The backdrop is not a [data-act]: the action dispatcher cancels the click's default action, and as an
// ancestor of every modal control it would undo each checkbox, switch, label and time-picker click inside it.
document.addEventListener('click', e => { if (e.target.classList?.contains('modalbg')) closeModal(); });

export function toast(text, kind = 'plain', ms = 5000) {
  const el = document.createElement('div');
  el.className = 'toast plain' + (kind === 'error' ? ' critical' : '');
  if (kind === 'error') el.style.borderLeftColor = 'var(--crit)';
  el.innerHTML = `<div>${esc(text)}</div>`;
  $('#toasts').appendChild(el); setTimeout(() => el.remove(), ms);
}

export function popover(anchor, html) {
  const r = anchor.getBoundingClientRect();
  const root = $('#poproot');
  root.innerHTML = `<div class="pop" style="--top:${Math.round(r.bottom + 6)}px;top:var(--top);${r.left > innerWidth / 2 ? `right:${Math.round(innerWidth - r.right)}px` : `left:${Math.round(r.left)}px`}">${html}</div>`;
  setTimeout(() => document.addEventListener('click', function off(e) { if (!e.target.closest('.pop') || e.target.closest('.pop [data-act]')) { root.innerHTML = ''; document.removeEventListener('click', off, true); } }, true));
  return root.firstElementChild;
}
// Escape closes what is on top: a question alone when one is open (the dialog under it stays), else the rest.
document.addEventListener('keydown', e => { if (e.key !== 'Escape') return; dropTip(); if (asked) return asked(); closeModal(); $('#poproot').innerHTML = ''; document.body.classList.remove('nav-open'); });

// ---------- small shared renderers ----------
export const sevPill = s => `<span class="pill ${s}">${cap(s)}</span>`;
// Stored files: a path in the images (/frames) or videos (/clips) folder of the record's site -> its URL (the
// server finds that folder from the path's camera or person). It names the selected site like every API call
// (withSite): the files of a site that runs on its own server are there.
const storedUrl = (base, f) => f ? withSite(base + f.split('/').map(encodeURIComponent).join('/')) : '';
export const frameUrl = f => storedUrl('/frames/', f);
export const clipUrl = f => storedUrl('/clips/', f);

// An alert's video clip (server/clips.js): player, recording, or why there is none (the alert list of Alerts and Playback);
// clipMarks(root, clip, full) then draws the marks of the video shown inside root as it plays. poster: the alert's
// frame, shown as the player's thumbnail until it plays (the page then needs no separate snapshot); caption: the
// camera and time; full: play the extended video (clip.extended) instead of the alert clip. The button under the
// player (data-act="clip-full", handled by the page) switches between the two.
const clipPart = (c, full) => (full && c?.extended) || c;
export function clipView(c, poster = '', caption = '', full = false) {
  if (!c) return '';
  const v = clipPart(c, full), ext = v !== c;
  if (c.status === 'saved') return `<div class="vid"><video class="clip" src="${clipUrl(v.file)}" ${poster ? `poster="${frameUrl(poster)}"` : ''} controls preload="auto" playsinline></video>${v.marks?.length ? '<canvas class="ov clipov"></canvas>' : ''}${caption ? `<span class="cap" style="top:8px;bottom:auto">${esc(caption)}</span>` : ''}</div>
    <div class="row muted small" style="margin-top:6px">${ext ? 'Extended video' : 'Alert clip'} · ${v.seconds} s${c.extended ? `<button class="btn sm" data-act="clip-full" title="${ext ? 'Back to the short clip of the incident' : 'The full incident: more video before and after the alert'}">${ic('playback', 'sm')} ${ext ? `Alert clip (${c.seconds} s)` : `Extended video (${c.extended.seconds} s)`}</button>` : ''}<span class="sp"></span><a href="${clipUrl(v.file)}" download>${ic('download', 'sm')} Download</a></div>`;
  if (c.status === 'recording') return '<div class="note info" style="margin-top:10px"><span class="spin"></span> Recording the video clip…</div>';
  return `<div class="muted small" style="margin-top:8px">No video clip${c.error ? `: ${esc(c.error)}` : ''}</div>`;
}
// The marks of the video shown as it plays (its marks: [{ s, objects }]): at each moment the last snapshot at or before it, for
// at most MARK_HOLD_S (a mark the tracker lost is not left hanging), each tracked mark with its trail (withTrails).
// A mark that is in the next snapshot too (markKey; GLIDE_GAP_S later at most) is drawn on its way there, so it moves
// with what it marks instead of jumping from one snapshot's place to the next (owner, 2026-12-21: marks "should
// accurately and smoothly moves with movements").
const MARK_HOLD_S = 2, GLIDE_GAP_S = 1.5;
// A mark moved by (dx, dy) of the picture: its box, its pose and the hand that holds it.
export const markMoved = (o, dx, dy) => !o.box || !(dx || dy) ? o : { ...o, box: [o.box[0] + dx, o.box[1] + dy, o.box[2], o.box[3]], ...(o.kp && { kp: o.kp.map(p => p && [p[0] + dx, p[1] + dy, p[2]]) }), ...(o.at && { at: [o.at[0] + dx, o.at[1] + dy] }) };
// What makes a mark the same mark in a later snapshot: the id the server follows it under, else (a person, an item in
// a hand) its words. '' for a mark that is nobody's twice (the AI's own).
export const markKey = o => o.key || o.id || ((o.item || o.person) && o.label) || '';
// Mark a, a part k (0-1) of its way to where b (the same mark, later or earlier) has it: its box, its pose and the
// hand that holds it move; its words stay a's. With a trail, the trail ends where the mark is drawn.
export function markBetween(a, b, k) {
  if (!a.box || !b?.box) return a;
  const k1 = Math.min(1, Math.max(0, k)), lerp = (p, q) => p + (q - p) * k1, box = between(a.box, b.box, k1);
  return { ...a, box,
    ...(a.kp && b.kp?.length === a.kp.length && { kp: a.kp.map((p, i) => p && b.kp[i] ? [lerp(p[0], b.kp[i][0]), lerp(p[1], b.kp[i][1]), p[2]] : p) }),
    ...(a.at && b.at && { at: [lerp(a.at[0], b.at[0]), lerp(a.at[1], b.at[1])] }),
    ...(a.trail && { trail: [...a.trail, [box[0] + box[2] / 2, box[1] + box[3] / 2]] }) };
}
export function clipMarks(root, c, full = false) {
  const v = root?.querySelector('video.clip'), cv = root?.querySelector('canvas.clipov'), marks = clipPart(c, full)?.marks || [];
  if (!v || !cv || !marks.length) return;
  let raf = 0;
  const paint = () => {
    const t = v.currentTime; let m = null, next = null;
    for (const x of marks) { if (x.s > t + 0.05) { next = x; break; } m = x; }
    let now = m && t - m.s <= MARK_HOLD_S ? withTrails(m.objects, marks, t + 0.05) : [];
    if (now.length && next && next.s - m.s <= GLIDE_GAP_S && t > m.s) {
      const k = (t - m.s) / (next.s - m.s), later = new Map(next.objects.map(o => [markKey(o), o]));
      now = now.map(o => { const key = markKey(o); return key && later.get(key) ? markBetween(o, later.get(key), k) : o; });
    }
    drawBoxes(cv, now, v.videoWidth || 16, v.videoHeight || 9);
  };
  const loop = () => { paint(); raf = v.paused || v.ended || !v.isConnected ? 0 : requestAnimationFrame(loop); };
  v.addEventListener('play', () => { if (!raf) loop(); });
  ['loadeddata', 'seeked', 'pause', 'timeupdate'].forEach(e => v.addEventListener(e, paint));
}
// An alert kept as evidence (server: alerts.js heldAlerts): marked Keep, or held by a case.
export const keptAlert = a => !!a.keep || !!a.cases?.length;
export function alertItem(a, sel = false) {
  const cam = camOf(a.camId);
  return `<button class="aitem ${a.severity} ${sel ? 'on' : ''}" data-act="alert-open" data-id="${a.id}">
    <span class="th">${a.frame ? `<img src="${frameUrl(a.frame)}" alt="" loading="lazy">` : ''}<em>${esc(a.title)}</em></span>
    <span>${sevPill(a.severity)}${a.check ? ' <span class="pill accent" title="The server\'s own detectors did not bear it out: sent quietly, to check">To check</span>' : ''}${a.status === 'resolved' ? ' <span class="pill ok">Resolved</span>' : ''}${a.review ? ' <span class="pill">Needs review</span>' : ''}${a.ack && a.status === 'open' ? ` <span class="pill accent" title="${esc(a.ack.by)} is handling it">On it · ${esc(a.ack.by)}</span>` : ''}${keptAlert(a) ? ' <span class="pill" title="Kept as evidence: it stays past the usual days, with its snapshot and video">Kept</span>' : ''}<b>${esc(a.title)}</b><small>${esc(cam?.name || 'Deleted camera')}${a.verdict ? (a.verdict === 'safe' ? ' · not suspicious' : ' · suspicious') : ''}${a.clip?.status === 'saved' ? ' · video' : a.clip?.status === 'failed' ? ' · <span title="' + esc(a.clip.error || '') + '">no video</span>' : ''}</small></span>
    <time>${Date.now() - a.time < 864e5 ? ago(a.time) : fmt(a.time)}</time></button>`;
}
// Checkboxes for a "which ones" choice, in a fieldset: items [value, label, html after the label]; empty: said
// when there are none.
export const checkList = (name, items, selected = [], legend = '', empty = '') =>
  `<fieldset><legend>${esc(legend)}</legend><div class="formgrid">${items.map(([v, label, after = '']) => `<label class="ck"><input type="checkbox" name="${name}" value="${esc(v)}" ${selected.includes(v) ? 'checked' : ''}>${esc(label)}${after}</label>`).join('') || (empty ? `<span class="muted">${esc(empty)}</span>` : '')}</div></fieldset>`;
// Camera checkboxes for "which cameras" choices among the selected site's cameras (none checked = every camera). hint(cam) adds a note after a name.
export const camChecks = (name, selected = [], legend = 'Cameras (none checked = every camera)', hint = () => '') =>
  checkList(name, camsOfSite().map(c => [c.id, c.name, hint(c)]), selected, legend, 'No cameras yet.');
// A page's camera filter, kept while the page is away: 'all' again when it names a camera of another site (the site
// was switched: its list has no such camera, and the request would still ask for it).
export const siteCam = id => (id === 'all' || camsOfSite().some(c => c.id === id) ? id : 'all');
// A page's From and To days (st.from, st.to): the last 7 days, and so again on a new day (a console stays open for
// days: its "To" would stay the day the page was loaded, and leave out everything since).
export const lastDays = st => { const today = dayOf(); if (st.day !== today) Object.assign(st, { from: addDays(today, -6), to: today, day: today }); return st; };
export const camOptions = (sel, cams = camsOfSite(), empty = '') => (empty ? `<option value="">${esc(empty)}</option>` : '') + cams.map(c => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('');

// AI marks on camera pictures: only objects the AI tied to an alert rule that is on for that camera (the rule's
// schedule was already applied when the frame was analyzed). A rule turned off removes its marks at once.
const ruleOn = (ruleId, camId) => { const r = S.rules.find(x => x.id === ruleId); return !!r?.enabled && !!r.cameraIds?.includes(camId); };
export const ruleMarks = (objects, camId) => (objects || []).filter(o => o.rules?.some(id => ruleOn(id, camId)));
// An alert's marks: for a rule alert, the objects tied to its rule (older alerts without links: all of them).
export const alertMarks = a => { const own = a.kind === 'rule' || !a.kind ? (a.objects || []).filter(o => o.rules?.includes(a.ruleId)) : []; return own.length ? own : a.objects || []; };

// A mark's label names a person (the AI's own words, such as "man at the counter"): drawn in the people color.
export const PERSON_LABEL = /person|man|woman/;
// The lines of a pose (server/people.js peopleMarks kp: nose, shoulders, elbows, wrists, hips, knees, ankles, left
// then right, as detector-worker.js POSE_POINTS): arms, shoulders, torso, hips, legs.
const BONES = [[1, 2], [1, 3], [3, 5], [2, 4], [4, 6], [1, 7], [2, 8], [7, 8], [7, 9], [9, 11], [8, 10], [10, 12]];
// The trail of each mark the server follows between AI looks (server/track.js: cash, each with its id): the middles
// of its box in the marks of history ([{ s, objects }] in time order, s in seconds) of the last TRAIL_S seconds up to
// s, oldest first, for drawBoxes. The live tiles (public/js/video.js, history: the server's recent track events) and
// the alert clips (clipMarks, history: the clip's marks) draw it the same way. An item in a hand that stayed where its
// box is has none: a scribble inside the box says nothing. Other marks are as they are.
export const TRAIL_S = 3;
export function withTrails(objects, history, s) {
  const ids = new Set((objects || []).filter(o => o.id).map(o => o.id));
  if (!ids.size) return objects;
  const pts = new Map();
  for (const m of history) {
    if (m.s > s) break;
    if (m.s < s - TRAIL_S) continue;
    for (const o of m.objects) if (o.id && ids.has(o.id) && o.box) { const p = pts.get(o.id) || pts.set(o.id, []).get(o.id); p.push([o.box[0] + o.box[2] / 2, o.box[1] + o.box[3] / 2]); }
  }
  const left = o => pts.get(o.id).some(([x, y]) => x < o.box[0] || x > o.box[0] + o.box[2] || y < o.box[1] || y > o.box[1] + o.box[3]);
  return objects.map(o => pts.get(o.id)?.length > 1 && (!o.item || left(o)) ? { ...o, trail: pts.get(o.id) } : o);
}
// Draw AI boxes from an observation on a canvas laid over a video/image element. A mark with dash (a person the
// server's tracker follows, an item out of sight, cash out of sight in a hand or gone) is drawn with a dashed line;
// one with person, in the people color whatever its label (staff: in the employees' color); one with thing (a vehicle
// or a bag the server's detector found: server/look-marks.js thingMarks), in the vehicles' color; one with item (an item in a person's hand:
// server/people.js itemMarks) or held (cash in a hand: server/track.js), red with a thicker line; one with kp, with
// its pose (the points the pose model sees well: visibility of at least a half). A mark the server follows (an id)
// has a cross at its middle and, with a trail (withTrails), the line of where it went; one with at, a ring where the
// hand that holds it is; one with note, that after its label ("cash · A right hand", "cash · into register").
// The cash watch's marks (server/cash-watch.js): a hand (hand) has its box (boxes.js handBox: the palm's, a little
// larger), a dot at its middle, its trail and over it its number and, once scored, what it holds when the server's
// picture model can name it ("hand 3 · lottery ticket": holds) or how much it looks like it holds cash ("hand 3 62%"), blue, red once it does
// (hot; its label is then under the dot); the cash in a hand (cash), a green box with its trail; the state of the camera's cash (state, its words in
// note), a caption at the top of the picture in the state's color.
// The incident of an alert, in its clips (server/track.js marksBetween): the alert itself (state 'alert', its title
// in note), a red caption in a row of its own under the cash state's; the person it is about (alert), red with a
// thicker line and the rule's name after the label.
const HAND_COLOR = '#3b82f6', HOT_COLOR = '#ef4444', CASH_COLOR = '#22c55e', STAFF_COLOR = '#f472b6', THING_COLOR = '#fbbf24';
const STATE_COLORS = { alert: HOT_COLOR, inside: CASH_COLOR, view: CASH_COLOR, stored: CASH_COLOR, outside: '#fbbf24', lost: HOT_COLOR, idle: '#9ca3af' };
export function drawBoxes(canvas, objects, imgW = 16, imgH = 9) {
  const r = canvas.getBoundingClientRect(); const dpr = devicePixelRatio || 1;
  // The canvas is sized only when its place changed: a tile whose marks glide is drawn many times a second.
  const cw = Math.max(1, Math.round(r.width * dpr)), ch = Math.max(1, Math.round(r.height * dpr));
  if (canvas.width !== cw) canvas.width = cw;
  if (canvas.height !== ch) canvas.height = ch;
  const x = canvas.getContext('2d'); x.clearRect(0, 0, canvas.width, canvas.height);
  if (!objects?.length) return;
  // Account for object-fit: contain letterboxing.
  const s = Math.min(canvas.width / imgW, canvas.height / imgH), w = imgW * s, h = imgH * s, ox = (canvas.width - w) / 2, oy = (canvas.height - h) / 2;
  // Small marks that scale with the picture: 7 px labels on a grid tile, up to 10 px full screen; 1 px lines.
  const fs = Math.round(Math.min(10, Math.max(7, r.width / 60)) * dpr), pad = Math.round(2 * dpr);
  x.font = `600 ${fs}px Inter, sans-serif`; x.textBaseline = 'alphabetic';
  // A label: dark words on the mark's color, its left edge at lx (kept inside the picture), its top at ty.
  const tag = (lab, lx, ty, col) => {
    const tw = x.measureText(lab).width + pad * 2, th = fs + pad, left = Math.max(0, Math.min(lx, canvas.width - tw)), top = Math.max(0, ty);
    x.globalAlpha = 0.85; x.fillStyle = col; x.fillRect(left, top, tw, th); x.globalAlpha = 1;
    x.fillStyle = '#0b0d14'; x.fillText(lab, left + pad, top + fs - Math.round(dpr));
  };
  // Where a mark went: a line through its last places.
  const trail = (pts, col) => {
    x.strokeStyle = col; x.lineWidth = 2 * dpr; x.lineJoin = 'round'; x.beginPath();
    pts.forEach(([px, py], i) => i ? x.lineTo(ox + px * w, oy + py * h) : x.moveTo(ox + px * w, oy + py * h));
    x.stroke(); x.lineJoin = 'miter'; x.lineWidth = dpr;
  };
  for (const o of objects) {
    if (o.state) { const lab = o.state === 'alert' ? `Alert: ${o.note}` : `‹ ${o.note || o.state} ›`; tag(lab, ox + (w - x.measureText(lab).width) / 2 - pad, oy + Math.round(4 * dpr) + (o.state === 'alert' ? fs + pad * 2 : 0), STATE_COLORS[o.state] || STATE_COLORS.idle); continue; }
    if (!o.box) continue;
    if (o.hand) {
      // A hand: its box (boxes.js handBox: the palm's, a little larger, around the hand and no more), a dot at its
      // middle, where it went, and its label over the box (under it while it holds cash: the cash's label is over).
      const col = o.hot ? HOT_COLOR : HAND_COLOR, cx = ox + (o.box[0] + o.box[2] / 2) * w, cy = oy + (o.box[1] + o.box[3] / 2) * h, k = 2 * dpr;
      const hb = handBox(o.box), bw = hb[2] * w, bh = hb[3] * h, lab = o.holds ? `${o.label} · ${o.holds}` : o.pct === undefined ? o.label : `${o.label} ${o.pct}%`;
      if (o.trail) trail(o.trail, col);
      x.strokeStyle = col; x.lineWidth = 1.5 * dpr; x.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh); x.lineWidth = dpr;
      x.fillStyle = col; x.beginPath(); x.arc(cx, cy, k, 0, 2 * Math.PI); x.fill();
      tag(lab, cx - bw / 2, o.hot ? cy + bh / 2 + pad : cy - bh / 2 - fs - pad * 2, col);
      continue;
    }
    const [bx, by, bw, bh] = o.box; const col = o.cash ? CASH_COLOR : o.item || o.held || o.alert ? HOT_COLOR : o.staff ? STAFF_COLOR : o.person || PERSON_LABEL.test(o.label) ? '#8b84ff' : o.thing || /car|truck|vehicle|bus|motor|van/.test(o.label) ? THING_COLOR : /weapon|gun|knife|fire|smoke|face/.test(o.label) ? '#ef4444' : '#2dd4bf';
    const X = ox + bx * w, Y = oy + by * h;
    x.lineWidth = o.item || o.held || o.alert ? 2 * dpr : dpr;
    x.strokeStyle = col; x.setLineDash(o.dash ? [4 * dpr, 3 * dpr] : []); x.strokeRect(X, Y, bw * w, bh * h); x.setLineDash([]); x.lineWidth = dpr;
    if (o.kp) {
      x.beginPath();
      for (const [a, b] of BONES) { const p = o.kp[a], q = o.kp[b]; if (p?.[2] >= 0.5 && q?.[2] >= 0.5) { x.moveTo(ox + p[0] * w, oy + p[1] * h); x.lineTo(ox + q[0] * w, oy + q[1] * h); } }
      x.stroke();
    }
    if (o.trail) { // where it went: a line through its last places, a dot where the line begins
      trail(o.trail, col);
      x.fillStyle = col; x.beginPath(); x.arc(ox + o.trail[0][0] * w, oy + o.trail[0][1] * h, 2 * dpr, 0, 2 * Math.PI); x.fill();
    }
    if (o.id && !o.cash) { const cx = X + bw * w / 2, cy = Y + bh * h / 2, k = 3 * dpr; x.beginPath(); x.moveTo(cx - k, cy); x.lineTo(cx + k, cy); x.moveTo(cx, cy - k); x.lineTo(cx, cy + k); x.stroke(); }
    if (o.at) { x.lineWidth = 2 * dpr; x.beginPath(); x.arc(ox + o.at[0] * w, oy + o.at[1] * h, 5 * dpr, 0, 2 * Math.PI); x.stroke(); x.lineWidth = dpr; }
    // The label over the box's top left, kept inside the picture (a long one at its right edge moves left).
    tag(o.note ? `${o.label} · ${o.note}` : o.label, X, Y - fs - pad, col);
  }
}

// Inline SVG area chart.
export function areaChart(vals, labels, { h = 220 } = {}) {
  if (!vals.length) return '<div class="empty">No data yet.</div>';
  const W = 800, H = h, p = { l: 44, r: 16, t: 14, b: 26 };
  const max = Math.max(1, ...vals) * 1.15;
  const X = i => p.l + (W - p.l - p.r) * (vals.length === 1 ? 0.5 : i / (vals.length - 1)), Y = v => p.t + (H - p.t - p.b) * (1 - v / max);
  const line = vals.map((v, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1)).join('');
  const area = line + `L${X(vals.length - 1)} ${H - p.b}L${X(0)} ${H - p.b}Z`;
  const step = Math.ceil(vals.length / 8);
  const grid = [0, 1, 2, 3, 4].map(k => { const v = max * k / 4, y = Y(v); return `<line x1="${p.l}" x2="${W - p.r}" y1="${y}" y2="${y}" stroke="var(--line)"/><text x="${p.l - 6}" y="${y + 4}" text-anchor="end" fill="var(--muted)" font-size="11">${Math.round(v)}</text>`; }).join('');
  const xl = labels.map((l, i) => i % step === 0 ? `<text x="${X(i)}" y="${H - 6}" text-anchor="middle" fill="var(--muted)" font-size="11">${esc(l)}</text>` : '').join('');
  const li = vals.length - 1;
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto" role="img" aria-label="Chart">${grid}${xl}<defs><linearGradient id="ag" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".28"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".02"/></linearGradient></defs><path d="${area}" fill="url(#ag)"/><path d="${line}" fill="none" stroke="var(--accent)" stroke-width="2.4" stroke-linejoin="round"/><circle cx="${X(li)}" cy="${Y(vals[li])}" r="4.5" fill="var(--accent)"/><text x="${X(li) - 8}" y="${Y(vals[li]) - 10}" text-anchor="end" fill="var(--ink)" font-size="12" font-weight="600">${vals[li]}</text></svg>`;
}

// A stored picture shown zoomed in on one object (its box plus a margin: the plate in the picture it was read on, the
// vehicle in a frame). The browser enlarges the picture it loads anyway: no cut-out is stored and the server does
// nothing for it. zoomImg gives the markup: the whole picture until it has loaded, and when the object has no box. pad:
// the margin on each side, as a part of the box (a small box such as a plate's gets more).
// Every such picture is fitted when it loads, on any page (load events do not bubble: caught on their way down).
const ZOOM_PAD = 0.15;
export const zoomImg = (frame, box, width, pad = ZOOM_PAD) => `<span class="zoom"${width ? ` style="width:${width}px"` : ''}><img src="${frameUrl(frame)}" alt="" loading="lazy"${box ? ` data-box="${box.join(',')}" data-pad="${pad}"` : ''}></span>`;
function fitZoom(img) {
  const [x, y, w, h] = img.dataset.box.split(',').map(Number), pad = Number(img.dataset.pad), W = img.naturalWidth, H = img.naturalHeight;
  const hold = img.parentElement, A = hold.clientWidth / hold.clientHeight;
  if (!(w > 0 && h > 0 && W && H && A)) return;
  // The cut, in the picture's pixels: the box and its margin, grown to the holder's shape, kept inside the picture.
  let cw = w * (1 + 2 * pad) * W, ch = h * (1 + 2 * pad) * H;
  if (cw / ch < A) cw = ch * A; else ch = cw / A;
  const k = Math.min(1, W / cw, H / ch); cw *= k; ch *= k;
  const cx = Math.max(0, Math.min(W - cw, (x + w / 2) * W - cw / 2)), cy = Math.max(0, Math.min(H - ch, (y + h / 2) * H - ch / 2));
  Object.assign(img.style, { width: W / cw * 100 + '%', height: H / ch * 100 + '%', left: -cx / cw * 100 + '%', top: -cy / ch * 100 + '%' });
}
document.addEventListener('load', e => { if (e.target.matches?.('.zoom > img[data-box]')) fitZoom(e.target); }, true);
