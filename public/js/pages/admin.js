// Admin Panel: dashboard, users, roles, the permission matrix, and the security and audit log (server/admin.js).
// Each tab needs its own permission; the sign-in settings are Settings → Security (settings.js).
import { $, esc, ic, S, api, can, onAct, onChange, onForm, modal, closeModal, toast, fmt, ago, copyText, areaChart } from '../core.js';
import { setTop, refresh } from '../app.js';

const TABS = [
  ['', 'Dashboard', ['security.view', 'users.view', 'roles.view'], 'dashboard'], ['users', 'Users', ['users.view'], 'watchlist'], ['roles', 'Roles', ['roles.view'], 'shield'],
  ['permissions', 'Permissions', ['roles.view'], 'key'], ['logs', 'Security & audit logs', ['security.view'], 'log'], ['system', 'System', ['security.view'], 'analytics']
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
    await ({ '': dashboard, users, roles, permissions, logs, system })[tab]($('#adm'), arg);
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
const pager = (r, k, what) => `<div class="row pager"><span class="muted small">${r.total} ${what}</span><span class="sp"></span>${r.pages > 1 ? `<button class="btn sm" data-act="adm-page" data-k="${k}" data-p="${r.page - 1}" ${r.page <= 1 ? 'disabled' : ''}>${ic('prev', 'sm')} Previous</button><span class="small">Page ${r.page} of ${r.pages}</span><button class="btn sm" data-act="adm-page" data-k="${k}" data-p="${r.page + 1}" ${r.page >= r.pages ? 'disabled' : ''}>Next ${ic('next', 'sm')}</button>` : ''}</div>`;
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
  const kpi = (label, n, sub, icon, href) => `<a class="kpi" href="${href}"><div><small>${label}</small><b>${n}</b><span>${sub}</span></div><i>${ic(icon)}</i></a>`;
  el.innerHTML = `<div class="kpis">
    ${kpi('Total users', u.total, `${u.admins} administrator${u.admins === 1 ? '' : 's'}`, 'watchlist', '#admin/users')}
    ${kpi('Active', u.active, `${o.sessions} open session${o.sessions === 1 ? '' : 's'}`, 'check', '#admin/users')}
    ${kpi('Inactive', u.inactive, 'invited or never signed in', 'user', '#admin/users')}
    ${kpi('Suspended', u.suspended, `${u.locked} locked by wrong passwords`, 'lock', '#admin/users')}
    ${kpi('Roles', o.roles, 'sets of permissions', 'shield', '#admin/roles')}
    ${o.failed24h === undefined ? '' : kpi('Failed sign-ins', o.failed24h, 'in the last 24 hours', 'alerts', '#admin/logs')}</div>
    ${o.recentLogins ? `<div class="dgrid"><section class="card"><div class="hd"><h3>${ic('log', 'sm')} Security events</h3><span class="sp"></span><a class="btn sm" href="#admin/logs">All events</a></div>${logTable(o.securityEvents, 'No security events yet.')}</section>
      <section class="card"><div class="hd"><h3>${ic('user', 'sm')} Recent sign-ins</h3></div>${o.recentLogins.map(x => `<div class="row small" style="padding:7px 0;border-bottom:1px solid var(--line)"><b>${esc(x.user)}</b><span class="muted mono">${esc(x.ip || '')}</span><span class="sp"></span><span class="muted" title="${fmt(x.t)}">${ago(x.t)}</span></div>`).join('') || '<div class="empty">Nobody signed in yet.</div>'}</section></div>` : ''}`;
}

// ---------- system ----------
// The server's health as it measures it (server/metrics.js), drawn again every 10 s while the tab is open.
const SYS_CHARTS = [['cpu', 'CPU %'], ['mem', 'Memory %'], ['loop', 'Thread delay (ms)'], ['rx', 'Network in (Mbit/s)'], ['fps', 'Pictures a second']];
const USE = { ai: 'AI frames', rec: 'Alert clip video', sub: 'Grid and tracking (JPEG)', main: 'HD view (JPEG)', face: 'Face recognition' };
const gb = n => (n == null ? '—' : (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + ' GB');
const upTime = ms => { const m = Math.round(ms / 60e3); return m < 90 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };
const hhmm = t => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const browserName = ua => `${/iPhone|iPad/.test(ua) ? 'iOS ' : /Android/.test(ua) ? 'Android ' : /Windows/.test(ua) ? 'Windows ' : /Mac OS/.test(ua) ? 'Mac ' : ''}${/Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'browser'}`;
let sysTimer = null, sysChart = 'cpu';
async function system(el) {
  const draw = async () => {
    if (document.hidden || !el.isConnected) return;
    let s; try { s = await api('/admin/system'); } catch (e) { el.innerHTML = `<div class="card note err">${esc(e.message)}</div>`; return; }
    if (!el.isConnected) return;
    const n = s.now, h = s.host, d = h.disk, top = $('#view').scrollTop;
    const kpi = (label, v, sub, icon, bad) => `<div class="kpi"><div><small>${label}</small><b${bad ? ' style="color:var(--crit)"' : ''}>${v}</b><span>${sub}</span></div><i>${ic(icon, 'sm')}</i></div>`;
    const hist = s.history, step = Math.max(1, Math.ceil(hist.length / 120)), pts = hist.filter((_, i) => i % step === 0 || i === hist.length - 1);
    const waiting = s.pipelines.filter(p => p.status !== 'live'), by = {};
    for (const p of s.pipelines) { const g = by[p.profile] ||= { n: 0, live: 0 }; g.n++; if (p.status === 'live') g.live++; }
    el.innerHTML = `${s.warnings.map(w => `<div class="note err" style="margin-bottom:10px">${esc(w)}</div>`).join('') || '<div class="note info" style="margin-bottom:10px">All well: nothing on this server needs attention.</div>'}
      <div class="kpis">
        ${kpi('CPU', n.cpu + '%', `${h.cores} cores${n.load ? ` · load ${n.load}` : ''}`, 'zap', n.cpu >= 90)}
        ${kpi('Memory', n.mem + '%', `of ${gb(h.memTotal)} · app ${Math.round(n.rss / 1e6)} MB`, 'analytics', n.mem >= 92)}
        ${kpi('Storage disk', d.size ? gb(d.free) : '—', d.size ? `free of ${gb(d.size)}` : 'not readable', 'settings', d.size && d.free / d.size < 0.08)}
        ${kpi('Thread delay', n.loopMax + ' ms', 'worst of the last 10 s; under 50 is smooth', 'log', n.loopMax >= 250)}
        ${kpi('Video streams', `${n.live}/${n.pipelines}`, `delivering · ${n.restarts} reconnects since start`, 'live', n.failing > 0)}
        ${kpi('Network', n.rx == null ? '—' : n.rx + ' Mbit/s', n.rx == null ? 'measured on a Linux server only' : `in from the cameras · ${n.tx} out`, 'site')}
        ${kpi('Browsers', n.browsers, `${n.video.jpegSockets || 0} with JPEG video · ${n.video.relayTiles || 0} smooth tiles`, 'watchlist')}
        ${kpi('Running', upTime(Date.now() - h.startedAt), `v${esc(h.version)} · Node ${esc(h.node)}`, 'check')}
      </div>
      <section class="card"><div class="hd"><h3>Last hour</h3><span class="sp"></span><div class="seg syscharts">${SYS_CHARTS.map(([k, l]) => `<button class="${sysChart === k ? 'on' : ''}" data-act="sys-chart" data-v="${k}">${l}</button>`).join('')}</div></div>
        ${areaChart(pts.map(x => x[sysChart] ?? 0), pts.map(x => hhmm(x.t)), { h: 200 })}</section>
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
    ${pager(r, 'users', r.total === 1 ? 'user' : 'users')}</section>`;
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
    ${logTable(r.items, 'No events match these filters.')}${pager(r, 'logs', r.total === 1 ? 'event' : 'events')}</section>`;
}
onChange('adm-logs-f', () => { const f = $('#logfilter'); Object.assign(A.logs, { type: f.querySelector('[name=type]').value, q: f.querySelector('[name=q]').value.trim(), page: 1 }); refresh(); });
