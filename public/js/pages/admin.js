// Admin Panel: dashboard, users, roles, the permission matrix, the security and audit log (server/admin.js), the
// server's health, the site servers (server/servers.js) and the vision model server (server/modelserver.js).
// Each tab needs its own permission; the sign-in settings are Settings → Security (settings.js).
import { $, esc, ic, S, api, can, onAct, onChange, onForm, modal, closeModal, toast, fmt, fmtHM, ago, copyText, areaChart, pager, kpi, reload, hint } from '../core.js';
import { setTop, refresh } from '../app.js';

const TABS = [
  ['', 'Dashboard', ['security.view', 'users.view', 'roles.view'], 'dashboard'], ['users', 'Users', ['users.view'], 'watchlist'], ['roles', 'Roles', ['roles.view'], 'shield'],
  ['permissions', 'Permissions', ['roles.view'], 'key'], ['logs', 'Security & audit logs', ['security.view'], 'log'], ['system', 'System', ['security.view'], 'analytics'],
  ['servers', 'Site servers', ['servers.view'], 'site']
];
// What is on screen: filters and pages of the lists, kept while moving between tabs.
const A = { users: { q: '', status: '', role: '', page: 1 }, logs: { type: '', q: '', page: 1 } };
let meta = null; // GET /admin/roles: the roles and the permission catalog (server/permissions.js)
const loadMeta = async () => (meta = await api('/admin/roles'));
const roleOf = id => meta.roles.find(r => r.id === id);

export default {
  title: 'Admin Panel',
  async render(view, [tab = '', arg]) {
    const tabs = TABS.filter(t => can(...t[2]));
    if (!tabs.some(t => t[0] === tab)) tab = tabs[0][0];
    setTop({ title: 'Admin Panel', crumb: tabs.find(t => t[0] === tab)[1] });
    view.innerHTML = `<div class="admtabs" role="navigation" aria-label="Admin Panel sections">${tabs.map(([k, l, , i]) => `<a href="#admin${k ? '/' + k : ''}" class="${k === tab ? 'on' : ''}">${ic(i, 'sm')}<span>${l}</span></a>`).join('')}
      ${can('security.view') ? `<a href="#settings/security">${ic('lock', 'sm')}<span>Sign-in settings</span></a>` : ''}</div><div id="adm"></div>`;
    clearInterval(sysTimer);
    await ({ '': dashboard, users, roles, permissions, logs, system, servers })[tab]($('#adm'), arg);
    return () => clearInterval(sysTimer); // leaving the page stops the System tab's refresh (app.js render)
  }
};

// ---------- shared pieces ----------
const EVENTS = {
  login: ['Sign-in', 'ok'], logout: ['Sign-out', ''], 'login-failed': ['Failed sign-in', 'warning'], lockout: ['Account locked', 'critical'], user: ['User', 'info'], role: ['Roles & permissions', 'accent'],
  password: ['Password', 'info'], settings: ['Sign-in settings', 'info'], setup: ['Setup', 'accent'], 'setup-failed': ['Setup refused', 'critical'], recovery: ['Recovery', 'critical'], activity: ['Activity', '']
};
const LOG_GROUPS = [['', 'All events'], ['login,logout', 'Sign-ins and sign-outs'], ['login-failed,lockout,setup-failed', 'Failed sign-ins and lockouts'], ['user,password,setup,recovery', 'Users and passwords'], ['role', 'Roles and permissions'], ['activity,settings', 'Administrative activity']];
const eventPill = x => { const [l, c] = EVENTS[x.type] || EVENTS.activity; return `<span class="pill ${c}">${l}</span>`; };
const logRows = list => list.map(x => `<tr><td data-l="Time" class="mono small" title="${fmt(x.t)}">${Date.now() - x.t < 864e5 ? ago(x.t) : fmt(x.t)}</td><td data-l="Event">${eventPill(x)}</td><td data-l="User">${esc(x.user)}</td><td data-l="Details">${esc(x.msg)}</td><td data-l="Address" class="mono small">${esc(x.ip || '')}</td></tr>`).join('');
const logTable = (list, empty) => (list.length ? `<div class="tablewrap"><table class="rtable"><thead><tr><th>Time</th><th>Event</th><th>User</th><th>Details</th><th>Address</th></tr></thead><tbody>${logRows(list)}</tbody></table></div>` : `<div class="empty">${empty}</div>`);
onAct('adm-page', t => { A[t.dataset.k].page = Number(t.dataset.p); refresh(); });
// A link an administrator hands over when no email could go out (invitation, password reset).
function linkModal(title, mail, username) {
  modal(title, `<div class="stack"><div class="note">${esc(mail.error || 'The email could not be sent.')} ${mail.link ? `Give this link to <b>${esc(username)}</b> yourself. It works once.` : ''}</div>
    ${mail.link ? `<div class="row"><input readonly value="${esc(mail.link)}" class="mono" style="flex:1" aria-label="Link"><button class="btn" data-act="adm-copy" data-v="${esc(mail.link)}">Copy</button></div>` : ''}
    <div class="row"><span class="sp"></span><button class="btn primary" data-act="modal-x">Done</button></div></div>`);
}
onAct('adm-copy', t => copyText(t, t.dataset.v));

// ---------- dashboard ----------
async function dashboard(el) {
  const o = await api('/admin/overview'), u = o.users;
  el.innerHTML = `<div class="kpis">
    ${kpi('Total users', u.total, `${u.admins} administrator${u.admins === 1 ? '' : 's'}`, { icon: 'watchlist', size: '', href: '#admin/users' })}
    ${kpi('Active', u.active, `${o.sessions} open session${o.sessions === 1 ? '' : 's'}`, { icon: 'check', size: '', href: '#admin/users' })}
    ${kpi('Inactive', u.inactive, 'invited or never signed in', { icon: 'user', size: '', href: '#admin/users' })}
    ${kpi('Suspended', u.suspended, `${u.locked} locked by wrong passwords`, { icon: 'lock', size: '', href: '#admin/users' })}
    ${kpi('Roles', o.roles, 'sets of permissions', { icon: 'shield', size: '', href: '#admin/roles' })}
    ${o.failed24h === undefined ? '' : kpi('Failed sign-ins', o.failed24h, 'in the last 24 hours', { icon: 'alerts', size: '', href: '#admin/logs' })}</div>
    ${o.recentLogins ? `<div class="dgrid"><section class="card"><div class="hd"><h3>${ic('log', 'sm')} Security events</h3><span class="sp"></span><a class="btn sm" href="#admin/logs">All events</a></div>${logTable(o.securityEvents, 'No security events yet.')}</section>
      <section class="card"><div class="hd"><h3>${ic('user', 'sm')} Recent sign-ins</h3></div>${o.recentLogins.map(x => `<div class="row small" style="padding:7px 0;border-bottom:1px solid var(--line)"><b>${esc(x.user)}</b><span class="muted mono">${esc(x.ip || '')}</span><span class="sp"></span><span class="muted" title="${fmt(x.t)}">${ago(x.t)}</span></div>`).join('') || '<div class="empty">Nobody signed in yet.</div>'}</section></div>` : ''}`;
}

// ---------- system ----------
// The server's health as it measures it (server/metrics.js), drawn again every 10 s while the tab is open.
const SYS_CHARTS = [['cpu', 'CPU %'], ['mem', 'Memory %'], ['loop', 'Thread delay (ms)'], ['rx', 'Network in (Mbit/s)'], ['fps', 'Pictures a second']];
const USE = { ai: 'AI frames', rec: 'Alert clip video', sub: 'Grid and tracking (JPEG)', main: 'HD view (JPEG)', face: 'Face recognition' };
const gb = n => (n == null ? '—' : (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + ' GB');
const upTime = ms => { const m = Math.round(ms / 60e3); return m < 90 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };
const browserName = ua => `${/iPhone|iPad/.test(ua) ? 'iOS ' : /Android/.test(ua) ? 'Android ' : /Windows/.test(ua) ? 'Windows ' : /Mac OS/.test(ua) ? 'Mac ' : ''}${/Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'browser'}`;
let sysTimer = null, sysChart = 'cpu';
// of: a site server's id (#admin/system/<id>), whose numbers are shown with this same page; none = this console's.
async function system(el, of = '') {
  const far = can('servers.view') ? (await api('/admin/servers').catch(() => ({ servers: [] }))).servers.filter(x => x.health) : [];
  const pick = far.length ? `<div class="seg" style="margin-bottom:10px"><button class="${of ? '' : 'on'}" data-act="sys-server" data-v="">This console</button>${far.map(x => `<button class="${of === x.id ? 'on' : ''}" data-act="sys-server" data-v="${x.id}">${esc(x.name)}</button>`).join('')}</div>` : '';
  const draw = async () => {
    if (document.hidden || !el.isConnected) return;
    let s; try { s = await api('/admin/system' + (of ? `?server=${encodeURIComponent(of)}` : '')); } catch (e) { el.innerHTML = `${pick}<div class="card note err">${esc(e.message)}</div>`; return; }
    if (!el.isConnected) return;
    const n = s.now, h = s.host, d = h.disk, top = $('#view').scrollTop;
    const hist = s.history, step = Math.max(1, Math.ceil(hist.length / 120)), pts = hist.filter((_, i) => i % step === 0 || i === hist.length - 1);
    const waiting = s.pipelines.filter(p => p.status !== 'live'), by = {};
    for (const p of s.pipelines) { const g = by[p.profile] ||= { n: 0, live: 0 }; g.n++; if (p.status === 'live') g.live++; }
    el.innerHTML = `${pick}${s.warnings.map(w => `<div class="note err" style="margin-bottom:10px">${esc(w)}</div>`).join('') || '<div class="note info" style="margin-bottom:10px">All well: nothing on this server needs attention.</div>'}
      <div class="kpis">
        ${kpi('CPU', n.cpu + '%', `${h.cores} cores${n.load ? ` · load ${n.load}` : ''}`, { icon: 'zap', bad: n.cpu >= 90 })}
        ${kpi('Memory', n.mem + '%', `of ${gb(h.memTotal)} · app ${Math.round(n.rss / 1e6)} MB`, { icon: 'analytics', bad: n.mem >= 92 })}
        ${kpi('Storage disk', d.size ? gb(d.free) : '—', d.size ? `free of ${gb(d.size)}` : 'not readable', { icon: 'settings', bad: d.size && d.free / d.size < 0.08 })}
        ${kpi('Thread delay', n.loopMax + ' ms', 'worst of the last 10 s; under 50 is smooth', { icon: 'log', bad: n.loopMax >= 250 })}
        ${kpi('Video streams', `${n.live}/${n.pipelines}`, `delivering · ${n.restarts} reconnects since start`, { icon: 'live', bad: n.failing > 0 })}
        ${kpi('Network', n.rx == null ? '—' : n.rx + ' Mbit/s', n.rx == null ? 'measured on a Linux server only' : `in from the cameras · ${n.tx} out`, { icon: 'site' })}
        ${kpi('Browsers', n.browsers, `${n.video.jpegSockets || 0} with JPEG video · ${n.video.relayTiles || 0} smooth tiles`, { icon: 'watchlist' })}
        ${kpi('Running', upTime(Date.now() - h.startedAt), `v${esc(h.version)} · Node ${esc(h.node)}`, { icon: 'check' })}
      </div>
      <section class="card"><div class="hd"><h3>Last hour</h3><span class="sp"></span><div class="seg syscharts">${SYS_CHARTS.map(([k, l]) => `<button class="${sysChart === k ? 'on' : ''}" data-act="sys-chart" data-v="${k}">${l}</button>`).join('')}</div></div>
        ${areaChart(pts.map(x => x[sysChart] ?? 0), pts.map(x => fmtHM(x.t)), { h: 200 })}</section>
      <div class="dgrid" style="margin-top:14px">
        <section class="card"><div class="hd"><h3>${ic('live', 'sm')} Video streams</h3><span class="muted small">one ffmpeg per camera and use, shared by everyone</span></div>
          <div class="bars">${Object.entries(by).map(([k, v]) => `<div><span>${USE[k] || esc(k)}</span><span class="b" style="width:${v.live / Math.max(1, v.n) * 100}%"></span><span class="mono">${v.live}/${v.n}</span></div>`).join('') || '<div class="empty">No stream is running.</div>'}</div>
          ${waiting.length ? `<div class="tablewrap" style="margin-top:10px"><table class="rtable"><thead><tr><th>Camera</th><th>Use</th><th>State</th><th>Why</th></tr></thead><tbody>${waiting.map(p => `<tr><td data-l="Camera">${esc(p.name)}</td><td data-l="Use">${USE[p.profile] || esc(p.profile)}</td><td data-l="State"><span class="pill ${p.status === 'error' ? 'critical' : 'warning'}">${p.status === 'error' ? 'Not delivering' : 'Connecting'}</span></td><td data-l="Why">${esc(p.error || '')}</td></tr>`).join('')}</tbody></table></div>` : ''}
          <p class="muted small" style="margin:10px 0 0">Live relay (go2rtc): ${s.relay.installed ? (s.relay.ready ? 'running' : esc(s.relay.error || 'starting')) : 'not installed'}. AI engine: ${s.engine.workers} camera workers; ${s.engine.joined + s.engine.reused} duplicate requests answered without a new AI call.</p></section>
        <section class="card"><div class="hd"><h3>${ic('ai', 'sm')} AI today</h3></div>
          ${s.ai.map(a => `<div style="padding:8px 0;border-bottom:1px solid var(--line)"><div class="row"><b>${esc(a.name)}</b><span class="sp"></span><span class="pill ${a.enabled ? 'ok' : ''}">${a.enabled ? `${a.cameras} cameras` : 'Off'}</span></div>
            <div class="muted small">${a.calls.toLocaleString()} calls · ${a.errors} failed · $${a.cost.toFixed(2)}${a.avgMs ? ` · ${(a.avgMs / 1000).toFixed(1)} s a call` : ''} · ${a.inFlight} running now</div>
            ${a.lastError && Date.now() - a.lastErrorAt < 3600e3 ? `<div class="small" style="color:var(--crit);overflow-wrap:anywhere">${esc(a.lastError)} (${ago(a.lastErrorAt)})</div>` : ''}</div>`).join('') || '<div class="empty">No site.</div>'}</section>
      </div>
      <section class="card" style="margin-top:14px"><div class="hd"><h3>${ic('log', 'sm')} Reported by browsers</h3><span class="muted small">script errors and live video trouble on phones, tablets and PCs</span></div>
        ${s.reports.length ? `<div class="tablewrap"><table class="rtable"><thead><tr><th>Time</th><th>Kind</th><th>User</th><th>What</th><th>Browser</th></tr></thead><tbody>${s.reports.slice(0, 30).map(r => `<tr><td data-l="Time" class="mono small" title="${fmt(r.t)}">${ago(r.t)}</td><td data-l="Kind"><span class="pill ${r.kind === 'video' ? 'warning' : 'critical'}">${r.kind === 'video' ? 'Video' : 'Error'}</span></td><td data-l="User">${esc(r.user)}</td><td data-l="What">${esc(r.msg)} <span class="muted">${esc(r.page)}</span></td><td data-l="Browser" class="small muted">${esc(browserName(r.ua))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No browser has reported a problem since the server started.</div>'}</section>
      <p class="muted small" style="margin:10px 2px">${esc(h.name)} · ${esc(h.platform)} · ${esc(h.cpuModel)}. A summary of these numbers goes to the server log every 10 minutes.</p>`;
    $('#view').scrollTop = top;
  };
  await draw();
  if (el.isConnected) sysTimer = setInterval(draw, 10000); // not when the tab was left while the first numbers loaded
}
onAct('sys-chart', t => { sysChart = t.dataset.v; window.dispatchEvent(new Event('hashchange')); });
onAct('sys-server', t => { location.hash = '#admin/system' + (t.dataset.v ? '/' + t.dataset.v : ''); });

// ---------- site servers (server/servers.js; README "Site servers") ----------
// A server of its own for a site: this console installs the app on it over SSH with its own key, and the site's
// recorder links, detection, alerts and storage then live there. The list updates itself from the 'server' event.
const SRV_STATE = { new: ['Not installed', ''], installing: ['Installing', 'info'], updating: ['Updating', 'info'], installed: ['Installed', 'ok'], failed: ['Install failed', 'critical'], removing: ['Removing', 'warning'] };
const STEP_MARK = { waiting: '<span class="muted">○</span>', running: '<span class="spin"></span>', done: '<span style="color:var(--ok)">✓</span>', warning: '<span style="color:var(--warn)">!</span>', failed: '<span style="color:var(--crit)">✕</span>' };
let srv = null; // GET /admin/servers: { servers, publicKey, keyError, build, version }
let mdl = null; // GET /admin/servers/model: { server, status, parallel, command, commandError, defaultPort }
const srvOf = id => srv.servers.find(x => x.id === id);
const pasteLine = key => `mkdir -p ~/.ssh && echo '${key}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
function serverCard(s) {
  const [label, cls] = SRV_STATE[s.state] || [s.state, ''], h = s.health, n = h?.now, v = s.verdict, x = s.specs || {}, site = S.sites.find(k => k.id === s.siteId);
  const working = ['installing', 'updating', 'removing'].includes(s.state), down = !!h && !h.reachable && s.state === 'installed';
  const older = s.state === 'installed' && !down && s.build && !s.current;
  return `<section class="card stack" data-srv="${s.id}">
    <div class="hd" style="margin:0;flex-wrap:wrap"><h3>${ic('site', 'sm')} ${esc(s.name)}</h3><span class="mono small muted">${esc(s.address || s.host)}</span><span class="sp"></span>
      ${down ? '<span class="pill critical">Not answering</span>' : `<span class="pill ${cls}">${label}</span>`}${older ? '<span class="pill warning" title="It runs another build than this console. The console sends its own build once by itself; Update sends it again.">Older build</span>' : ''}</div>
    <div class="small">${site ? `Runs <b>${esc(site.name)}</b>.` : s.state === 'installed' ? 'No site yet: add one under <a href="#settings/sites">Settings → Sites</a> and pick this server.' : 'Check it, then install the app on it.'}
      <span class="muted" style="overflow-wrap:anywhere">SSH host key ${esc(s.fingerprint)}</span></div>
    ${n && !down ? `<div class="kpis">${kpi('CPU', n.cpu + '%', `${h.cores} cores`, { bad: n.cpu >= 90 })}${kpi('Memory', n.mem + '%', `of ${gb(h.memTotal)}`, { bad: n.mem >= 92 })}
      ${kpi('Storage disk', h.disk?.size ? gb(h.disk.free) : '—', h.disk?.size ? `free of ${gb(h.disk.size)}` : 'not readable', { bad: h.disk?.size && h.disk.free / h.disk.size < 0.08 })}
      ${kpi('Cameras', h.cameras, `${n.live}/${n.pipelines} video streams delivering`, { bad: n.failing > 0 })}</div>` : ''}
    ${down ? `<div class="note err">${esc(h.error || 'It does not answer.')}${h.t ? ` Last answer ${ago(h.t)}.` : ''} Its own detection, alerts and notifications go on if it is running.</div>` : ''}
    ${!down ? (h?.warnings || []).map(w => `<div class="note err">${esc(w)}</div>`).join('') : ''}
    ${s.error ? `<div class="note err" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(s.error)}</div>` : ''}
    ${v ? `<div class="small">${v.ok ? `<b>It fits:</b> about ${v.cameras} cameras (an estimate from this console's own load).` : '<b>The app cannot be installed on it yet.</b>'}
      ${esc(x.os || '')} · ${x.cores} cores · ${(x.memMb / 1024).toFixed(1)} GB memory · ${x.diskGb} GB free disk · ${x.docker ? `Docker ${esc(x.docker)}` : 'Docker will be installed'}${x.recorder === 1 ? ' · the recorder answers from it' : ''} <span class="muted">(checked ${ago(s.checkedAt)})</span></div>
      ${v.fails.map(w => `<div class="note err">${esc(w)}</div>`).join('')}${v.warnings.map(w => `<div class="note">${esc(w)}</div>`).join('')}` : ''}
    ${s.steps.length && (working || s.state === 'failed' || s.steps.some(k => k.state === 'warning' || k.state === 'failed')) ? `<div class="stack" style="gap:4px">${s.steps.map(k => `<div class="row small" style="align-items:flex-start;gap:8px"><span style="width:16px;text-align:center;flex:none">${STEP_MARK[k.state] || ''}</span><span style="min-width:0;overflow-wrap:anywhere">${esc(k.label)}${k.msg ? `<span class="muted mono" style="display:block;white-space:pre-wrap">${esc(k.msg)}</span>` : ''}</span></div>`).join('')}</div>` : ''}
    <div class="row" style="flex-wrap:wrap">${can('servers.create') ? `<button class="btn sm" data-act="srv-check" data-id="${s.id}"${working ? ' disabled' : ''}>Check</button>
      <button class="btn sm ${s.state === 'installed' ? '' : 'primary'}" data-act="srv-install" data-id="${s.id}"${working || (!v?.ok && s.state !== 'installed') ? ' disabled' : ''}${!v ? ' title="Check the server first"' : ''}>${s.state === 'installed' ? (older ? 'Update' : 'Install again') : 'Install'}</button>` : ''}
      ${s.state === 'installed' && can('security.view') ? `<a class="btn sm" href="#admin/system/${s.id}">${ic('analytics', 'sm')} System</a>` : ''}<span class="sp"></span>
      ${can('servers.delete') ? `<button class="iconbtn sm" data-act="srv-del" data-id="${s.id}" aria-label="Remove ${esc(s.name)}" title="Remove"${working ? ' disabled' : ''}>${ic('trash', 'sm')}</button>` : ''}</div></section>`;
}
const drawServers = () => { const box = $('#srvlist'); if (box) box.innerHTML = srv.servers.map(serverCard).join('') || '<div class="card empty">No site server yet. Every site runs on this console\'s server.</div>'; };
// The vision model server (README "Vision model server"): one machine with a graphics card that answers the looks
// of every site that picked its model. Its card: what is set up and how it answers, or how to set one up.
const MDL_STATE = { ready: ['Ready', 'ok'], missing: ['Model missing', 'warning'], unreachable: ['Not answering', 'critical'], off: ['Not set up', ''] };
function modelCard() {
  const m = mdl, s = m.server, st = m.status, [label, cls] = MDL_STATE[st.state] || [st.state, ''], webui = s?.through === 'openwebui';
  return `<section class="card stack"><div class="hd" style="margin:0;flex-wrap:wrap"><h3>${ic('ai', 'sm')} Vision model server</h3>${s ? `<span class="mono small muted" style="overflow-wrap:anywhere">${webui ? esc(s.url) : `${esc(s.host)}:${s.port}`}</span>` : ''}<span class="sp"></span><span class="pill ${cls}">${label}</span></div>
    <p class="muted small" style="margin:0">One machine with a graphics card runs the vision model (<span class="mono">${esc(st.model)}</span>) for every site, this console's and each site server's: no server runs a model beside the app. A site uses it once its model is picked under <a href="#settings/ai">Settings → AI models</a>; pictures go to that machine only, and a look costs nothing but its rent. No look is sent to it, and none waits for it, while its model is not running.</p>
    ${s ? `<div class="small">${st.state === 'ready' ? `It answers, with the model in place${!st.running ? `. <b>The model is not running${st.loading ? ': it is being loaded' : ''}</b>, and no look is sent to it until it runs` : st.gpu >= 99 ? ', running on its graphics card' : `, running: ${st.gpu}% of it on its graphics card, the rest on its processor`}; up to ${m.parallel} looks at a time.` : `<span class="err">${esc(st.error || 'It does not answer.')}</span>`}
      <span class="muted" style="overflow-wrap:anywhere">${webui ? `Through Open WebUI with the API key ${esc(s.key)}, since ${fmt(s.addedAt)}.${/^http:/i.test(s.url) ? ' <b>Its address is plain http</b>: the key and the pictures cross the internet unencrypted; an https address keeps them private.' : ''}` : `Its certificate ${esc(s.fingerprint)}, the only one accepted since ${fmt(s.addedAt)}.`}</span></div>` : ''}
    <details class="fold"${s ? '' : ' open'}><summary><span class="small"><b>${s ? 'Set it up again, or on a new machine' : 'How to set one up'}</b></span></summary><div class="stack" style="margin-top:8px">
      <ol class="small" style="margin:0;padding-left:18px"><li>Rent a machine with an NVIDIA graphics card (Ubuntu; 32 GB of graphics memory or more: Hostinger's GPU server with this model has it) and open its terminal.</li>
        <li>Paste this command there. It installs the model server (an Ollama already there is kept), downloads the model and lets in only this console and its site servers; it holds this console's certificate and no password.</li>
        <li>Make port ${m.defaultPort} of the machine reachable from the internet (at Hostinger: the GPU server's <b>exposed services</b>), then press <b>${s && !webui ? 'Change' : 'Add'}</b> with the public address and port it got.</li></ol>
      ${m.command ? `<div class="row"><input readonly value="${esc(m.command)}" class="mono" style="flex:1;min-width:0" aria-label="Command to paste in the machine's terminal"><button class="btn" data-act="adm-copy" data-v="${esc(m.command)}">Copy command</button></div>` : `<div class="note err">${esc(m.commandError || 'The command could not be made.')}</div>`}
      <p class="small" style="margin:0">Or, without the command, on a machine that has <b>Open WebUI</b> beside the model (Hostinger's GPU servers with a model come with it): press <b>Open WebUI</b> and give its address and an API key of one of its administrators.</p></div></details>
    <div class="row">${can('servers.create') ? `<button class="btn sm ${s ? '' : 'primary'}" data-act="mdl-add">${s && !webui ? 'Change' : `${ic('plus', 'sm')} Add`}</button><button class="btn sm" data-act="mdl-webui">${ic('key', 'sm')} Open WebUI</button>` : ''}<span class="sp"></span>
      ${s && can('servers.delete') ? `<button class="iconbtn sm" data-act="mdl-del" aria-label="Remove the vision model server" title="Remove">${ic('trash', 'sm')}</button>` : ''}</div></section>`;
}
const drawModel = () => { const box = $('#mdlcard'); if (box) box.innerHTML = modelCard(); };
onAct('mdl-add', () => modal('Vision model server', `<form data-form="mdl-add" class="stack">
  <div class="row"><label class="f" style="flex:2">Public address<input name="host" required maxlength="253" placeholder="203.0.113.10" class="mono" value="${esc(mdl.server?.host || '')}" autofocus></label><label class="f" style="flex:1">Port<input name="port" type="number" min="1" max="65535" value="${mdl.server?.port || mdl.defaultPort}"></label></div>
  <p class="muted small" style="margin:0">Run the setup command on the machine first. The console connects now, takes the certificate the machine shows and from then on talks only to the machine that shows it; it is saved only if it answers with the model. Every site server gets it by itself within a minute.</p>
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Connect</button></div></form>`));
// Open WebUI's API key (docs.openwebui.com/reference/api): an administrator's, as only they are shown which models
// are running. Left blank, the saved key stays (the same address only).
onAct('mdl-webui', () => { const was = mdl.server?.through === 'openwebui' ? mdl.server : null; modal('Vision model server through Open WebUI', `<form data-form="mdl-add" class="stack">
  <label class="f">Open WebUI's address<input name="url" required maxlength="300" placeholder="http://203.0.113.10:20000" class="mono" value="${esc(was?.url || '')}" autofocus>${hint('As your browser opens Open WebUI. At Hostinger: the public address of the GPU server\'s exposed service for Open WebUI.')}</label>
  <label class="f">API key<input name="apiKey" type="password" autocomplete="off" placeholder="${was ? esc(was.key) + ' (kept when left blank)' : 'sk-…'}"${was ? '' : ' required'}></label>
  <p class="muted small" style="margin:0">The key is made in Open WebUI itself (its own pages, not this website's), signed in as one of its administrators:</p>
  <ol class="muted small" style="margin:0;padding-left:18px"><li>In Open WebUI's <b>Settings → Authentication</b> (its admin section), turn <b>API Keys</b> on and save.</li>
    <li>In Open WebUI, from the profile icon (bottom left): its <b>Settings → Profile</b>, <b>API keys</b>, <b>Show</b> next to Secrets, <b>Create new secret key</b>. Copy the <span class="mono">sk-…</span> key into the field above. An account has one key: a new one replaces the old.</li>
    <li>If Open WebUI's <b>API Key Endpoint Restrictions</b> is on, add <span class="mono">/ollama</span> to its allowed endpoints: this console calls Ollama's own API through it, with thinking off.</li></ol>
  <p class="muted small" style="margin:0">The console checks now that Open WebUI takes the key and has the model; it is saved only then. The key stays on this server and its site servers; pages see its last 4 characters.</p>
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Connect</button></div></form>`); });
onForm('mdl-add', async fd => { mdl = { ...mdl, ...await api('/admin/servers/model', { body: Object.fromEntries(fd) }) }; closeModal(); toast('The vision model server answers. Pick its model under Settings → AI models.'); drawModel(); });
onAct('mdl-del', async () => {
  if (!confirm('Remove the vision model server from this console and its site servers? A site that picked its model gets no AI looks until another model is picked. The machine itself is left as it is.')) return;
  mdl = { ...mdl, ...await api('/admin/servers/model', { method: 'DELETE' }) }; toast('Vision model server removed'); drawModel();
});
async function servers(el) {
  [srv, mdl] = await Promise.all([api('/admin/servers'), api('/admin/servers/model')]);
  const key = srv.publicKey;
  el.innerHTML = `<div class="note info" style="margin-bottom:12px">A site can run on a server of its own: that server connects to the site's recorder and cameras, runs the detection and the alert rules, and stores the site's alerts, clips and settings, apart from every other site. You keep using this one console for all of them. Rent the server (Ubuntu or Debian, 4 CPU cores and 8 GB for about 10 cameras), give it this console's SSH key, then add, check and install it here.</div>
    <section class="card stack"><div class="hd" style="margin:0"><h3>${ic('key', 'sm')} This console's SSH key</h3></div>
      ${key ? `<p class="muted small" style="margin:0">The console signs in to a site server with this key and never with a password. Give it to the new server once: in Hostinger's hPanel under <b>VPS → Settings → SSH keys</b>, or by pasting the line below into the server's terminal as root.</p>
      <div class="row"><input readonly value="${esc(key)}" class="mono" style="flex:1;min-width:0" aria-label="Public SSH key"><button class="btn" data-act="adm-copy" data-v="${esc(key)}">Copy key</button></div>
      <div class="row"><input readonly value="${esc(pasteLine(key))}" class="mono" style="flex:1;min-width:0" aria-label="Line to paste in the server's terminal"><button class="btn" data-act="adm-copy" data-v="${esc(pasteLine(key))}">Copy line</button></div>` : `<div class="note err">${esc(srv.keyError || 'The key could not be made.')}</div>`}</section>
    <div class="toolbar" style="margin-top:14px"><span class="muted small">This console runs build ${esc(srv.build)} (v${esc(srv.version)}); a site server always gets the same build.</span><span class="sp"></span>${can('servers.create') ? `<button class="btn primary" data-act="srv-new">${ic('plus', 'sm')} Add server</button>` : ''}</div>
    <div class="stack" id="srvlist"></div>
    <div id="mdlcard" style="margin-top:14px"></div>`;
  drawServers(); drawModel();
}
// A server's install step, health or removal, as the console tells it (the 'server' event: app.js).
window.addEventListener('dfs:server', ({ detail: d }) => {
  if (!srv || !$('#srvlist')) return;
  const i = srv.servers.findIndex(x => x.id === d.id);
  if (d.gone) { if (i >= 0) srv.servers.splice(i, 1); } else if (i >= 0) srv.servers[i] = d; else srv.servers.push(d);
  const top = $('#view').scrollTop; drawServers(); $('#view').scrollTop = top;
});
onAct('srv-new', () => modal('Add a site server', `<form data-form="srv-new" class="stack">
  <label class="f">Name<input name="name" required maxlength="60" placeholder="For example: Rosedale store server" autofocus></label>
  <label class="f">IP address or host name<input name="host" required maxlength="253" placeholder="203.0.113.10" class="mono"></label>
  <div class="row"><label class="f" style="flex:1">SSH port<input name="sshPort" type="number" min="1" max="65535" value="22"></label><label class="f" style="flex:1">App port<input name="port" type="number" min="1" max="65535" value="8443"></label></div>
  <p class="muted small" style="margin:0">The server's SSH host key is read now and shown on its card; from then on the console talks only to the server that shows this key. The app port is the one the app will answer this console on (https).</p>
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Add server</button></div></form>`));
onForm('srv-new', async fd => { await api('/admin/servers', { body: Object.fromEntries(fd) }); closeModal(); toast('Server added. Check it next.'); refresh(); });
onAct('srv-check', t => modal(`Check ${srvOf(t.dataset.id).name}`, `<form data-form="srv-check" data-id="${t.dataset.id}" class="stack">
  <p class="muted small" style="margin:0">The console signs in over SSH and reads what the server offers: its system, processor, memory, disk, Docker, the app's port, its clock and its way out to the internet. Nothing is changed on it.</p>
  <div class="row"><label class="f" style="flex:2">Recorder address to test from it (optional)<input name="recorderHost" maxlength="253" placeholder="The store's public address" class="mono"></label><label class="f" style="flex:1">Port<input name="recorderPort" type="number" min="1" max="65535" value="554"></label></div>
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Check</button></div></form>`));
onForm('srv-check', async (fd, f) => { const s = await api(`/admin/servers/${f.dataset.id}/check`, { body: Object.fromEntries(fd) }); closeModal(); toast(s.verdict.ok ? 'The server fits.' : 'The server does not fit yet: see its card.', s.verdict.ok ? undefined : 'error'); });
onAct('srv-install', async t => {
  const s = srvOf(t.dataset.id);
  if (!confirm(s.state === 'installed' ? `Send this console's build to ${s.name} and build it there again? Its site is away for a few minutes; its data and settings stay.`
    : `Install the app on ${s.name}? The console installs Docker when it is missing, closes the server's firewall to everyone but this console (SSH too), builds and starts the app, and downloads the detector models. It takes a few minutes; the steps show on its card.`)) return;
  await api(`/admin/servers/${s.id}/install`, { body: {} });
});
onAct('srv-del', t => {
  const s = srvOf(t.dataset.id), site = S.sites.find(k => k.id === s.siteId);
  modal(`Remove ${s.name}`, `<form data-form="srv-del" data-id="${s.id}" class="stack">
    ${site ? `<div class="note err"><b>${esc(site.name)}</b> runs on this server. Delete the site first (Settings → Sites) to take the app off it; or remove the server from the list only, which takes the site off this console and leaves the server as it is.</div>` : ''}
    <label class="row"><input type="radio" name="how" value="keep"${site || s.state === 'new' ? ' disabled' : ' checked'}> Take the app off the server, keep what the site stored there</label>
    <label class="row"><input type="radio" name="how" value="data"${site || s.state === 'new' ? ' disabled' : ''}> Take the app off the server and delete what the site stored there</label>
    <label class="row"><input type="radio" name="how" value="forget"${site || s.state === 'new' ? ' checked' : ''}> Remove it from this list only (a server that no longer exists)</label>
    <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn danger">Remove</button></div></form>`);
});
onForm('srv-del', async (fd, f) => {
  const how = fd.get('how');
  await api(`/admin/servers/${f.dataset.id}${how === 'data' ? '?data=1' : how === 'forget' ? '?forget=1' : ''}`, { method: 'DELETE' });
  closeModal(); toast('Server removed'); await reload(); refresh();
});

// ---------- users ----------
const statusPill = u => (u.status === 'suspended' ? `<span class="pill critical" title="${esc(u.suspendReason)}">Suspended</span>` : u.status === 'invited' ? '<span class="pill info">Invited</span>'
  : u.locked ? '<span class="pill warning">Locked</span>' : u.lastLogin ? '<span class="pill ok">Active</span>' : '<span class="pill">Never signed in</span>') + (u.emailVerified ? '' : ' <span class="pill warning">Email not confirmed</span>');
const accessText = a => (a.all ? 'All cameras' : [a.siteIds.length && `${a.siteIds.length} site${a.siteIds.length === 1 ? '' : 's'}`, a.cameraIds.length && `${a.cameraIds.length} camera${a.cameraIds.length === 1 ? '' : 's'}`].filter(Boolean).join(' + ') || 'No cameras');
let userList = [];
async function users(el) {
  await loadMeta();
  const U = A.users, r = await api('/admin/users?' + new URLSearchParams({ ...U, limit: 20 }));
  U.page = r.page; userList = r.items;
  const opt = (v, l, sel) => `<option value="${v}" ${v === sel ? 'selected' : ''}>${esc(l)}</option>`;
  el.innerHTML = `<section class="card"><div class="toolbar" id="userfilter">
      <input type="search" name="q" value="${esc(U.q)}" placeholder="Search name, user name or email" data-chg="adm-users-f" aria-label="Search users" style="flex:1;min-width:180px">
      <select name="status" data-chg="adm-users-f" aria-label="Status">${[['', 'Any status'], ['active', 'Active'], ['inactive', 'Inactive'], ['suspended', 'Suspended'], ['invited', 'Invited'], ['locked', 'Locked'], ['unverified', 'Email not confirmed']].map(([v, l]) => opt(v, l, U.status)).join('')}</select>
      <select name="role" data-chg="adm-users-f" aria-label="Role">${opt('', 'Any role', U.role)}${meta.roles.map(x => opt(x.id, x.name, U.role)).join('')}</select>
      <button class="btn primary" data-act="user-new">${ic('plus', 'sm')} Add user</button></div>
    ${r.items.length ? `<div class="tablewrap"><table class="rtable"><thead><tr><th>User</th><th>Roles</th><th>Status</th><th>Cameras</th><th>Last sign-in</th><th></th></tr></thead><tbody>${r.items.map(u => `<tr>
      <td data-l="User"><div><b>${esc(u.name || u.username)}</b><br><span class="muted small">${esc(u.username)} · ${esc(u.email)}</span></div></td>
      <td data-l="Roles">${u.roleIds.map(id => `<span class="pill ${id === meta.adminRole ? 'accent' : ''}">${esc(roleOf(id)?.name || '?')}</span>`).join(' ') || '<span class="muted small">No role</span>'}</td>
      <td data-l="Status">${statusPill(u)}</td><td data-l="Cameras" class="small">${u.admin ? 'All cameras' : accessText(u.access)}</td>
      <td data-l="Last sign-in" class="small" title="${u.lastLogin ? fmt(u.lastLogin) + ' · ' + esc(u.lastIp) : ''}">${u.lastLogin ? ago(u.lastLogin) : 'Never'}</td>
      <td class="acts"><button class="btn sm" data-act="user-edit" data-id="${u.id}">${ic('edit', 'sm')} Edit</button>
        ${u.status === 'suspended' || u.locked ? `<button class="btn sm" data-act="user-reactivate" data-id="${u.id}">${u.status === 'suspended' ? 'Reactivate' : 'Unlock'}</button>` : `<button class="btn sm" data-act="user-suspend" data-id="${u.id}">Suspend</button>`}
        <button class="btn sm" data-act="user-reset" data-id="${u.id}">${ic('key', 'sm')} ${u.status === 'invited' ? 'Invite again' : 'Reset password'}</button>
        <button class="iconbtn sm" data-act="user-del" data-id="${u.id}" aria-label="Delete ${esc(u.username)}" title="Delete">${ic('trash', 'sm')}</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No users match these filters.</div>'}
    ${pager(r, 'adm-page', r.total === 1 ? 'user' : 'users', 'users')}</section>`;
}
onChange('adm-users-f', () => { const f = $('#userfilter'); Object.assign(A.users, { q: f.querySelector('[name=q]').value.trim(), status: f.querySelector('[name=status]').value, role: f.querySelector('[name=role]').value, page: 1 }); refresh(); });

// The user form: account, roles, and which cameras the user may see (whole sites or single cameras).
function userForm(u) {
  // A new user starts with all cameras when the one adding them has all cameras: nobody gives more than they see.
  const acc = u?.access || { all: !!S.me.allCameras, siteIds: [], cameraIds: [] };
  const roleBox = r => `<label class="ck" title="${esc(r.description || '')}"><input type="checkbox" name="role" value="${r.id}" ${(u ? u.roleIds.includes(r.id) : r.id === meta.defaultRoleId) ? 'checked' : ''} ${r.id === meta.adminRole && !S.me.admin ? 'disabled' : ''}> <span><b>${esc(r.name)}</b><br><small class="muted">${esc(r.description || `${r.permissions.length} permissions`)}</small></span></label>`;
  modal(u ? `Edit ${u.username}` : 'Add user', `<form data-form="user" data-id="${u?.id || ''}" class="stack">
    <div class="formgrid"><label class="f">Name<input name="name" value="${esc(u?.name || '')}" maxlength="80"></label>
      <label class="f">User name<input name="username" value="${esc(u?.username || '')}" required minlength="3" maxlength="32" pattern="[A-Za-z0-9._\\-]+" autocapitalize="none" spellcheck="false" autocomplete="off"></label>
      <label class="f">Email address<input type="email" name="email" value="${esc(u?.email || '')}" required maxlength="254" autocomplete="off"></label></div>
    <fieldset><legend>Roles (the user gets the permissions of all ticked roles)</legend><div class="formgrid">${meta.roles.map(roleBox).join('')}</div></fieldset>
    <fieldset><legend>Camera access</legend><div class="stack" style="gap:8px">
      <label class="ck"><input type="radio" name="all" value="1" data-chg="adm-access" ${acc.all ? 'checked' : ''}> All cameras of every site, also ones added later</label>
      <label class="ck"><input type="radio" name="all" value="" data-chg="adm-access" ${acc.all ? '' : 'checked'}> Only the sites and cameras ticked below. Recordings, alerts and events of other cameras stay hidden.</label>
      <div id="accsel" class="stack" style="gap:10px" ${acc.all ? 'hidden' : ''}>${S.sites.map(s => `<div><label class="ck"><input type="checkbox" name="site" value="${s.id}" ${acc.siteIds.includes(s.id) ? 'checked' : ''}> <b>${esc(s.name)}</b>: the whole site, also cameras added later</label>
        <div class="formgrid" style="margin:6px 0 0 24px">${S.cameras.filter(c => c.siteId === s.id).map(c => `<label class="ck"><input type="checkbox" name="cam" value="${c.id}" ${acc.cameraIds.includes(c.id) ? 'checked' : ''}>${esc(c.name)}</label>`).join('') || '<span class="muted small">No cameras yet.</span>'}</div></div>`).join('') || '<span class="muted small">No sites yet.</span>'}</div>
      <small class="muted">Administrators always see every camera.</small></div></fieldset>
    ${u ? `<label class="ck"><input type="checkbox" name="emailVerified" ${u.emailVerified ? 'checked' : ''}> Email address confirmed</label>` : `<fieldset><legend>Password</legend><div class="stack" style="gap:8px">
      <label class="ck"><input type="radio" name="mode" value="password" data-chg="adm-mode" checked> Set a password now and tell the user</label>
      ${meta.invites ? '<label class="ck"><input type="radio" name="mode" value="invite" data-chg="adm-mode"> Send an invitation: the user chooses their own password from an emailed link</label>' : ''}
      <div id="pwset" class="formgrid"><label class="f">Password<input type="password" name="password" autocomplete="new-password"><small>${esc(meta.passwordPolicy || '')}</small></label><label class="f">Repeat the password<input type="password" name="confirm" autocomplete="new-password"></label></div></div></fieldset>`}
    <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">${u ? 'Save' : 'Add user'}</button></div></form>`, { wide: true });
}
onChange('adm-access', t => { $('#accsel').hidden = t.value === '1'; });
// The password fields show only for the choices that set a password now.
onChange('adm-mode', t => { $('#pwset').hidden = !['password', 'set'].includes(t.value); });
const pickUser = t => userList.find(u => u.id === t.dataset.id);
onAct('user-new', () => userForm(null));
onAct('user-edit', t => userForm(pickUser(t)));
onForm('user', async (fd, f) => {
  const body = { name: fd.get('name'), username: fd.get('username'), email: fd.get('email'), roleIds: fd.getAll('role'),
    access: { all: fd.get('all') === '1', siteIds: fd.getAll('site'), cameraIds: fd.getAll('cam') } };
  // A disabled Administrator tick (only an administrator may change it) is not in the form's data: keep it as it is.
  const old = userList.find(u => u.id === f.dataset.id);
  if (old?.roleIds.includes(meta.adminRole) && !S.me.admin) body.roleIds.push(meta.adminRole);
  if (old) { await api('/admin/users/' + old.id, { method: 'PUT', body: { ...body, emailVerified: fd.get('emailVerified') === 'on' } }); closeModal(); toast('User saved'); return refresh(); }
  const r = await api('/admin/users', { body: { ...body, mode: fd.get('mode'), password: fd.get('password'), confirm: fd.get('confirm') } });
  closeModal(); await refresh();
  if (r.mail && !r.mail.sent) linkModal('Invitation link', r.mail, r.user.username); else toast(r.mail ? `Invitation emailed to ${r.user.email}` : 'User added');
});
onAct('user-suspend', async t => {
  const u = pickUser(t), reason = prompt(`Suspend ${u.username}? They are signed out at once and cannot sign in until reactivated.\n\nReason (optional):`, '');
  if (reason === null) return;
  try { await api(`/admin/users/${u.id}/suspend`, { body: { reason } }); toast(`${u.username} suspended`); refresh(); } catch (e) { toast(e.message, 'error'); }
});
onAct('user-reactivate', async t => { try { await api(`/admin/users/${t.dataset.id}/reactivate`, { body: {} }); toast('Account reactivated'); refresh(); } catch (e) { toast(e.message, 'error'); } });
onAct('user-del', async t => {
  const u = pickUser(t);
  if (!confirm(`Delete the account ${u.username}? This cannot be undone. To keep the account but block it, suspend it instead.`)) return;
  try { await api('/admin/users/' + u.id, { method: 'DELETE' }); toast(`${u.username} deleted`); refresh(); } catch (e) { toast(e.message, 'error'); }
});
onAct('user-reset', t => {
  const u = pickUser(t), invited = u.status === 'invited';
  modal(`${invited ? 'Invite' : 'Reset password of'} ${u.username}`, `<form data-form="user-reset" data-id="${u.id}" class="stack">
    <label class="ck"><input type="radio" name="mode" value="link" data-chg="adm-mode" checked> ${invited ? 'Send the invitation again' : 'Email a link to choose a new password'} (${esc(u.email)})</label>
    <label class="ck"><input type="radio" name="mode" value="set" data-chg="adm-mode"> Set a new password now and tell the user</label>
    <div id="pwset" class="formgrid" hidden><label class="f">New password<input type="password" name="password" autocomplete="new-password"><small>${esc(meta.passwordPolicy || '')}</small></label><label class="f">Repeat the password<input type="password" name="confirm" autocomplete="new-password"></label></div>
    <p class="muted small" style="margin:0">Setting a password signs the user out everywhere.</p>
    <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Continue</button></div></form>`);
});
onForm('user-reset', async (fd, f) => {
  const u = userList.find(x => x.id === f.dataset.id);
  const r = await api(`/admin/users/${u.id}/reset-password`, { body: { mode: fd.get('mode'), password: fd.get('password'), confirm: fd.get('confirm') } });
  closeModal(); refresh();
  if (r.mail && !r.mail.sent) linkModal('Link for the user', r.mail, u.username); else toast(r.mail ? `Email sent to ${u.email}` : 'Password set');
});

// ---------- roles ----------
async function roles(el) {
  await loadMeta();
  el.innerHTML = `<div class="toolbar"><span class="muted small">A role is a set of permissions. A user can have several roles and gets the permissions of all of them.</span><span class="sp"></span><button class="btn primary" data-act="role-new">${ic('plus', 'sm')} New role</button></div>
    <div class="cards3">${meta.roles.map(r => `<section class="card stack"><div class="hd" style="margin:0"><h3>${ic('shield', 'sm')} ${esc(r.name)}</h3>${r.system ? '<span class="pill accent">Built in</span>' : ''}${r.id === meta.defaultRoleId ? '<span class="pill" title="The role of accounts made by registration">Default</span>' : ''}</div>
      <div class="muted small" style="flex:1">${esc(r.description || 'No description.')}</div>
      <div class="small"><b>${r.users}</b> user${r.users === 1 ? '' : 's'} · <b>${r.system ? 'All' : r.permissions.length}</b> permissions</div>
      <div class="row"><a class="btn sm" href="#admin/permissions/${r.id}">${ic('key', 'sm')} Permissions</a>${r.system ? '' : `<button class="btn sm" data-act="role-edit" data-id="${r.id}">Rename</button>`}<button class="btn sm" data-act="role-copy" data-id="${r.id}">Duplicate</button>
        ${r.system ? '' : `<span class="sp"></span><button class="iconbtn sm" data-act="role-del" data-id="${r.id}" aria-label="Delete ${esc(r.name)}" title="Delete">${ic('trash', 'sm')}</button>`}</div></section>`).join('')}</div>`;
}
const roleForm = (r, copyOf) => modal(r ? `Rename ${r.name}` : copyOf ? `Duplicate ${copyOf.name}` : 'New role', `<form data-form="role" data-id="${r?.id || ''}" data-copy="${copyOf?.id || ''}" class="stack">
  <label class="f">Name<input name="name" value="${esc(r?.name || (copyOf ? copyOf.name + ' copy' : ''))}" required maxlength="60" autofocus></label>
  <label class="f">Description<input name="description" value="${esc((r || copyOf)?.description || '')}" maxlength="200"></label>
  ${r ? '' : `<p class="muted small" style="margin:0">${copyOf ? 'The copy starts with the same permissions.' : 'The role starts without permissions: tick them on the next page.'}</p>`}
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">${r ? 'Save' : 'Create role'}</button></div></form>`);
onAct('role-new', () => roleForm(null));
onAct('role-edit', t => roleForm(roleOf(t.dataset.id)));
onAct('role-copy', t => roleForm(null, roleOf(t.dataset.id)));
onForm('role', async (fd, f) => {
  const body = { name: fd.get('name'), description: fd.get('description') };
  if (f.dataset.id) { await api('/admin/roles/' + f.dataset.id, { method: 'PUT', body }); closeModal(); toast('Role saved'); return refresh(); }
  const r = await api('/admin/roles', { body: { ...body, copyOf: f.dataset.copy || undefined, permissions: [] } });
  closeModal(); toast('Role created'); location.hash = '#admin/permissions/' + r.id;
});
// A role users still have can only go when they get another role instead.
onAct('role-del', async t => {
  const r = roleOf(t.dataset.id);
  if (r.users) return modal(`Delete ${r.name}`, `<form data-form="role-del" data-id="${r.id}" class="stack"><p style="margin:0"><b>${r.users}</b> user${r.users === 1 ? ' has' : 's have'} this role. Pick the role they get instead:</p>
    <select name="reassign" required aria-label="Role instead">${meta.roles.filter(x => x !== r && (x.id !== meta.adminRole || S.me.admin)).map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select>
    <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn danger">Move users and delete</button></div></form>`);
  if (!confirm(`Delete the role ${r.name}?`)) return;
  try { await api('/admin/roles/' + r.id, { method: 'DELETE' }); toast('Role deleted'); refresh(); } catch (e) { toast(e.message, 'error'); }
});
onForm('role-del', async (fd, f) => { await api(`/admin/roles/${f.dataset.id}?reassign=${encodeURIComponent(fd.get('reassign'))}`, { method: 'DELETE' }); closeModal(); toast('Role deleted'); refresh(); });

// ---------- permissions ----------
// One role's permissions as a matrix: a row per module, a column per action. "Manage" stands for the whole row.
async function permissions(el, roleId) {
  await loadMeta();
  const r = roleOf(roleId) || meta.roles.find(x => !x.system) || meta.roles[0], has = new Set(r.permissions), fixed = !!r.system || !can('roles.edit');
  const cell = (m, a) => {
    if (!m.actions[a]) return '<td class="na" aria-hidden="true">–</td>';
    const p = `${m.id}.${a}`, all = a !== 'manage' && has.has(`${m.id}.manage`);
    // Nobody ticks a permission they do not have themselves (the server refuses it too).
    return `<td><label title="${esc(m.actions[a])}"><input type="checkbox" name="p" value="${p}" data-chg="adm-perm" ${has.has(p) || all ? 'checked' : ''} ${fixed || all || (!can(p) && !has.has(p)) ? 'disabled' : ''} aria-label="${esc(m.label)}: ${meta.actionLabels[a]}"></label></td>`;
  };
  const groups = [...new Set(meta.modules.map(m => m.group))];
  el.innerHTML = `<section class="card stack"><div class="toolbar" style="margin:0"><label class="row" style="gap:8px"><b>Role</b><select data-chg="adm-perm-role" aria-label="Role">${meta.roles.map(x => `<option value="${x.id}" ${x === r ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <span class="muted small">${r.users} user${r.users === 1 ? '' : 's'} with this role</span></div>
    ${r.system ? '<div class="note info">The Administrator role always has every permission. To give someone less, make another role.</div>' : ''}
    <form data-form="role-perms" data-id="${r.id}" class="stack"><div class="tablewrap"><table class="permtable"><thead><tr><th>Module</th>${meta.actions.map(a => `<th>${meta.actionLabels[a]}</th>`).join('')}</tr></thead>
      ${groups.map(g => `<tbody><tr class="grp"><th colspan="${meta.actions.length + 1}">${esc(g)}</th></tr>${meta.modules.filter(m => m.group === g).map(m => `<tr><th scope="row">${esc(m.label)}</th>${meta.actions.map(a => cell(m, a)).join('')}</tr>`).join('')}</tbody>`).join('')}</table></div>
      <div class="row"><span class="muted small">"Manage" gives everything in its row. A dash means the module has no such action.</span><span class="sp"></span>${fixed ? '' : '<button class="btn primary">Save permissions</button>'}</div></form>
    <details><summary class="small"><b>What each permission allows</b></summary><div class="stack" style="margin-top:10px;gap:10px">${meta.modules.map(m => `<div><b>${esc(m.label)}</b><dl class="kv" style="margin:4px 0 0">${Object.entries(m.actions).map(([a, d]) => `<dt>${meta.actionLabels[a]}</dt><dd>${esc(d)}</dd>`).join('')}</dl></div>`).join('')}</div></details></section>`;
}
onChange('adm-perm-role', t => { location.hash = '#admin/permissions/' + t.value; });
// Ticking "Manage" ticks and locks the rest of its row; unticking it gives the row back.
onChange('adm-perm', t => {
  if (!t.value.endsWith('.manage')) return;
  for (const x of t.closest('tr').querySelectorAll('input[name=p]')) if (x !== t) { if (t.checked) x.checked = true; x.disabled = t.checked || !can(x.value); }
});
onForm('role-perms', async (fd, f) => {
  // With "Manage" ticked the row's other ticks are implied: only "Manage" is stored.
  const ticked = [...f.querySelectorAll('input[name=p]:checked')].map(x => x.value), managed = new Set(ticked.filter(p => p.endsWith('.manage')).map(p => p.split('.')[0]));
  await api('/admin/roles/' + f.dataset.id, { method: 'PUT', body: { permissions: ticked.filter(p => p.endsWith('.manage') || !managed.has(p.split('.')[0])) } });
  toast('Permissions saved. They apply at once.'); refresh();
});

// ---------- security and audit log ----------
async function logs(el) {
  const L = A.logs, r = await api('/admin/logs?' + new URLSearchParams({ ...L, limit: 50 }));
  L.page = r.page;
  el.innerHTML = `<section class="card"><div class="toolbar" id="logfilter">
      <select name="type" data-chg="adm-logs-f" aria-label="Kind of event">${LOG_GROUPS.map(([v, l]) => `<option value="${v}" ${v === L.type ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <input type="search" name="q" value="${esc(L.q)}" placeholder="Search user, details or address" data-chg="adm-logs-f" aria-label="Search the log" style="flex:1;min-width:180px"></div>
    ${logTable(r.items, 'No events match these filters.')}${pager(r, 'adm-page', r.total === 1 ? 'event' : 'events', 'logs')}</section>`;
}
onChange('adm-logs-f', () => { const f = $('#logfilter'); Object.assign(A.logs, { type: f.querySelector('[name=type]').value, q: f.querySelector('[name=q]').value.trim(), page: 1 }); refresh(); });
