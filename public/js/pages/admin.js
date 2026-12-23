// Admin Panel: dashboard, users, roles, the permission matrix, the security and audit log (server/admin.js), the
// server's health and the site servers (server/servers.js).
// It opens on the list of its sections, one card each (core.js hubList, as Settings does); a section shows under a
// way back to the list. Each section needs its own permission; the sign-in settings are Settings → Security
// (settings.js), listed here as a card too.
import { $, esc, ic, S, api, can, hubList, backLink, onAct, onChange, onForm, modal, closeModal, toast, confirmBox, promptBox, fmt, fmtHM, ago, copyText, areaChart, pager, kpi, reload, busy, DETECTOR_STATES } from '../core.js';
import { setTop, refresh } from '../app.js';

// [key, title, who sees it (any of these permissions), icon, description]
const TABS = [
  ['dashboard', 'Dashboard', ['security.view', 'users.view', 'roles.view'], 'dashboard', 'Users by status, roles, recent sign-ins and security events at a glance'],
  ['users', 'Users', ['users.view'], 'watchlist', 'The people who can sign in: their roles, camera access, invitations, passwords and sessions'],
  ['roles', 'Roles', ['roles.view'], 'shield', 'Named sets of permissions that are given to users'],
  ['permissions', 'Permissions', ['roles.view'], 'key', 'What each role may see and do, permission by permission'],
  ['logs', 'Security & audit logs', ['security.view'], 'log', 'Sign-ins, security events and changes made in this console'],
  ['system', 'System', ['security.view'], 'analytics', 'The server\'s health: processor, memory, storage, video streams and AI calls'],
  ['servers', 'Site servers', ['servers.view'], 'site', 'A server of its own for a new site, apart from every other site']
];
// What is on screen: filters and pages of the lists, kept while moving between tabs.
const A = { users: { q: '', status: '', role: '', page: 1 }, logs: { type: '', q: '', page: 1 } };
let meta = null; // GET /admin/roles: the roles and the permission catalog (server/permissions.js)
const loadMeta = async () => (meta = await api('/admin/roles'));
const roleOf = id => meta.roles.find(r => r.id === id);

export default {
  title: 'Admin Panel',
  async render(view, [tab = '', arg]) {
    const tabs = TABS.filter(t => can(...t[2])), meta = tabs.find(t => t[0] === tab);
    setTop({ title: meta ? meta[1] : 'Admin Panel', crumb: meta ? 'Admin Panel' : '' });
    clearInterval(sysTimer);
    if (!meta) { // the list of sections; also for a section that does not exist or is not this user's
      view.innerHTML = hubList([...tabs.map(([k, l, , i, d]) => [`#admin/${k}`, l, d, i]),
        ...(can('security.view') ? [['#settings/security', 'Sign-in settings', 'Registration, password rules, sessions, lockout, invitations and outgoing email (Settings → Security)', 'lock']] : [])]);
      return;
    }
    view.innerHTML = `${backLink('#admin', 'Admin Panel')}<div id="adm"></div>`;
    await ({ dashboard, users, roles, permissions, logs, system, servers })[tab]($('#adm'), arg);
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
// The detection engine of a server (server/detector.js engineStatus): what it runs and the layout of its detector
// threads, as tuned to its processor (server/tuning.js) or by its cores. Its line on a site server's card, and the
// System tab's card (detectionCard) with the models and the Tune button (Admin Panel → System; servers.create).
const MODEL_NAMES = { person: 'People and objects (YOLOX-S)', pose: 'Poses (BlazePose)', palm: 'Hands (palm detector)', clip: 'Bank notes and scenes (CLIP)', plateDet: 'Plate finder', plateOcr: 'Plate reader', faceDet: 'Faces (InsightFace SCRFD)', faceRec: 'Face signatures (InsightFace ArcFace)' };
const layoutText = d => `${d.workers} detector thread${d.workers === 1 ? '' : 's'} of ${d.threads} processor thread${d.threads === 1 ? '' : 's'}`;
const tunedText = d => d.tuning ? 'being tuned now' : d.tuned ? `tuned ${ago(d.tuned.at)}: ${d.tuned.perSecond} pictures a second, ${d.tuned.ms} ms each` : 'by its cores (not tuned yet)';
const detectionLine = d => `${esc(d.engine)} · ${esc(d.opencv)} · ${esc(d.tracker)} · ${layoutText(d)}, ${tunedText(d)}`;
function detectionCard(d, of) {
  const missing = d.models.filter(m => !m.here);
  return `<section class="card"><div class="hd"><h3>${ic('zap', 'sm')} Detection engine</h3><span class="pill ${d.status === 'ready' ? 'ok' : d.status === 'error' ? 'critical' : ''}">${esc(DETECTOR_STATES[d.status] || d.status)}</span><span class="sp"></span>
      ${can('servers.create') ? `<button class="btn sm" data-act="sys-tune" data-v="${esc(of)}"${d.tuning ? ' disabled' : ''} title="Measure the detector on this processor (a minute or two: the person check pauses meanwhile) and keep the fastest layout">Tune</button>` : ''}</div>
    <div class="small">${esc(d.engine)} runs the models on the processor, ${esc(d.opencv)} prepares their pictures and follows the AI's cash marks, ${esc(d.tracker)} follows what they find, and ${esc(d.ffmpeg)} decodes the cameras.</div>
    <div class="small" style="margin-top:6px"><b>${layoutText(d)}</b>, ${tunedText(d)}. ${esc(d.cpu)} · ${d.cores} cores.</div>
    <div class="bars" style="margin-top:8px">${d.models.map(m => `<div><span>${MODEL_NAMES[m.key] || esc(m.key)}</span><span class="mono small muted">${m.here ? `${(m.size / 1e6).toFixed(m.size < 1e7 ? 1 : 0)} MB` : 'not downloaded'}</span></div>`).join('')}</div>
    ${missing.length ? `<p class="muted small" style="margin:8px 0 0">Not downloaded yet: ${missing.length} of ${d.models.length}. Each is fetched once a camera needs it.</p>` : ''}</section>`;
}
// What the server's CPU is used for (server/metrics.js cpuByWork, measured by server/cpu.js): each kind of work
// with the processor cores it kept busy on average, most first. w: { seconds, cores, rows: [{ kind, cores, n, names,
// parts }] }. A kind's [name, what it is]; a camera stream's kind is 'stream:<use>:<the stream read>'.
const WORK = {
  main: ['Main thread', 'The one thread every request, video frame and AI result passes through'],
  detector: ['Detectors', 'People, poses, hands, goods, bank notes and plates, found on the pictures'],
  faces: ['Face recognition', 'Faces found on the pictures and compared with the saved people'],
  pictures: ['Picture worker', 'Zones and marks drawn on pictures, snapshots resized'],
  threads: ["The app's other threads", "Files, memory, and any thread of the detection engine that is not one worker's own"],
  runs: ["Looks' pictures and videos", 'ffmpeg run once for each: the moments of a look, its video, close-ups, single pictures'],
  clips: ['Alert clips', "Their encoding, and anything else the server ran once itself"],
  relay: ['Live relay (go2rtc)', 'Smooth live video for the tiles'],
  programs: ['Other programs the server started', ''],
  outside: ['Everything else on this machine', 'The system and other programs: the busy CPU that is not this app']
};
const MADE = { video: 'videos', moments: 'moments and track sheets', closeup: 'close-ups', picture: 'single pictures' };
const STREAM_READ = { main: 'main streams', sub: 'sub-streams' };
function workName(kind) {
  const [, use, read] = /^stream:([^:]*):?(.*)$/.exec(kind) || [];
  if (use === undefined) return WORK[kind] || [kind, ''];
  return [`Cameras read: ${USE[use] || use}${STREAM_READ[read] ? `, ${STREAM_READ[read]}` : ''}`, 'ffmpeg receiving and decoding the cameras for this use'];
}
function cpuCard(w) {
  const mins = Math.max(1, Math.round(w.seconds / 60)), cores = v => (v < 0.995 ? v.toFixed(2) : v.toFixed(1));
  return `<section class="card" style="margin-top:14px"><div class="hd"><h3>${ic('zap', 'sm')} CPU by kind of work</h3><span class="muted small">processor cores kept busy, of ${w.cores}: the average of the last ${mins} minute${mins === 1 ? '' : 's'}</span></div>
    <div class="bars work">${w.rows.filter(r => r.cores >= 0.005).map(r => {
      const [name, what] = workName(r.kind), share = Math.round(r.cores / w.cores * 100);
      const more = [r.parts?.length ? r.parts.map(p => `${MADE[p.what] || esc(p.what)} ${cores(p.cores)}`).join(' · ') : '', r.names?.length ? r.names.map(esc).join(', ') : ''].filter(Boolean).join(' · ');
      return `<div title="${esc(what)}"><span>${esc(name)}${more ? `<small class="muted"> ${more}</small>` : ''}</span><span class="b" style="width:${Math.min(100, r.cores / w.cores * 100)}%"></span><span class="mono">${cores(r.cores)} · ${share}%</span></div>`;
    }).join('') || '<div class="empty">Next to nothing is running.</div>'}</div>
    <p class="muted small" style="margin:10px 0 0">Read from each thread's and each program's own count of the CPU time it used. A program that came and went between two readings is counted when it ends, from what its starter waited for.</p></section>`;
}
// The cameras the server reads, as the camera health service sees them (server/camera-health.js). d: the server's
// detection engine, whose threads read the pictures (none: a site server on an older build).
const HEALTH_STATE = { ok: ['Well', 'ok'], learning: ['Learning its view', 'info'], problem: ['Needs a look', 'critical'] };
function healthCard(list, d) {
  const bad = list.filter(c => c.state === 'problem').length, pctOf = v => v == null ? '—' : Math.round(v * 100) + ' %';
  const idle = d && !d.tuning && (d.status === 'off' || d.status === 'error');
  return `<section class="card" style="margin-top:14px"><div class="hd"><h3>${ic('cameras', 'sm')} Camera health</h3><span class="muted small">${bad ? `${bad} of ${list.length} need a look` : `${list.length} camera${list.length === 1 ? '' : 's'} watched`}: offline, slow, frozen, no picture, blurred or turned</span></div>
    ${list.length ? `<div class="tablewrap"><table class="rtable"><thead><tr><th>Camera</th><th>State</th><th>Pictures a second</th><th>Sharpness</th><th>View</th><th>Last picture</th></tr></thead><tbody>${list.map(c => {
      const [label, cls] = HEALTH_STATE[c.state];
      return `<tr><td data-l="Camera">${esc(c.name)}</td><td data-l="State"><span class="pill ${cls}">${label}</span>${c.problems.map(p => `<div class="small" style="color:var(--crit)">${esc(p.text)}</div>`).join('')}</td>
        <td data-l="Pictures a second" class="mono">${c.fps ?? '—'}</td><td data-l="Sharpness" class="mono" title="Of its usual sharpness${c.mode ? ` (${c.mode})` : ''}">${pctOf(c.sharpness)}</td><td data-l="View" class="mono" title="Of its usual outline still in place">${pctOf(c.view)}</td>
        <td data-l="Last picture" class="small">${c.lastAt ? ago(c.lastAt, true) : 'none yet'}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<div class="empty">No camera on this server is in an active alert rule or reads plates.</div>'}
    ${idle && list.length ? `<p class="small" style="margin:10px 0 0">The detector is ${esc(DETECTOR_STATES[d.status] || d.status)} now, so sharpness and view are not read: it runs for the person check, the person tracker or the plate reader.</p>` : ''}
    <p class="muted small" style="margin:10px 0 0">Measured on each camera's AI stream, also while its site's AI is off: offline, slow, frozen and no picture from its frames; sharpness and view from about one picture a minute, read on the detector while it runs, each learned by day and by night apart. A problem that begins, and its end, also go to the site's notification channels (Settings → Notifications).</p></section>`;
}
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
        ${kpi('Video streams', `${n.live}/${n.pipelines}`, `delivering · since start: ${n.restarts} reconnects${n.damaged ? `, ${n.damaged.toLocaleString()} damaged pictures left out` : ''}`, { icon: 'live', bad: n.failing > 0 })}
        ${kpi('Network', n.rx == null ? '—' : n.rx + ' Mbit/s', n.rx == null ? 'measured on a Linux server only' : `in from the cameras · ${n.tx} out`, { icon: 'site' })}
        ${kpi('Browsers', n.browsers, `${n.video.jpegSockets || 0} with JPEG video · ${n.video.relayTiles || 0} smooth tiles`, { icon: 'watchlist' })}
        ${kpi('Running', upTime(Date.now() - h.startedAt), `v${esc(h.version)} · Node ${esc(h.node)}`, { icon: 'check' })}
      </div>
      <section class="card"><div class="hd"><h3>Last hour</h3><span class="sp"></span><div class="seg syscharts">${SYS_CHARTS.map(([k, l]) => `<button class="${sysChart === k ? 'on' : ''}" data-act="sys-chart" data-v="${k}">${l}</button>`).join('')}</div></div>
        ${areaChart(pts.map(x => x[sysChart] ?? 0), pts.map(x => fmtHM(x.t)), { h: 200 })}</section>
      ${s.cpu ? cpuCard(s.cpu) : ''}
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
      ${s.detection ? `<div class="dgrid" style="margin-top:14px">${detectionCard(s.detection, of)}</div>` : ''}
      ${s.cameraHealth ? healthCard(s.cameraHealth, s.detection) : ''}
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
// Tune: the detector measured on the server's processor (server/admin.js POST /admin/system/tune; ?server: a site server's).
onAct('sys-tune', async t => {
  const of = t.dataset.v, r = await busy(t, () => api('/admin/system/tune' + (of ? `?server=${encodeURIComponent(of)}` : ''), { method: 'POST' }));
  if (r) toast(`Tuned: ${layoutText(r)}, ${r.perSecond} pictures a second.`);
  window.dispatchEvent(new Event('hashchange'));
});

// ---------- site servers (server/servers.js; README "Site servers") ----------
// A server of its own for a site: this console installs the app on it over SSH with its own key, and the site's
// recorder links, detection, alerts and storage then live there. The list updates itself from the 'server' event.
// A site runs on this console's server until a server is added for it; the console then hands it over by itself
// (server/site-move.js): s.forSiteId is that site, s.move how its hand-over stands.
const localSites = () => S.sites.filter(k => !k.server && !srv.servers.some(x => x.forSiteId === k.id));
const siteChoice = (first) => `<select name="siteId"><option value="">${first}</option>${localSites().map(k => `<option value="${k.id}">${esc(k.name)}</option>`).join('')}</select>`;
function moveLine(s, forSite) {
  const m = s.move || {}, name = `<b>${esc(forSite.name)}</b>`;
  if (m.phase === 'failed') return `<div class="note err">${name} was not moved to this server. ${esc(m.msg)}</div>`;
  if (s.state !== 'installed') return `<div class="note info">For ${name}: once the app is installed here, the console moves the site to this server by itself. Until then it runs on this console's server.</div>`;
  if (m.phase === 'files') return `<div class="note info"><span class="spin"></span> Moving ${name} here: its stored pictures and clips are copied (${m.done || 0} of ${m.total || 0}). The site keeps running on this console's server meanwhile.</div>`;
  if (m.phase === 'switch') return `<div class="note info"><span class="spin"></span> Switching ${name} to this server: its cameras stop on the console and start here. ${esc(m.msg || 'This takes some seconds.')}</div>`;
  return `<div class="note ${m.msg ? '' : 'info'}">${m.msg ? `${name} is not moved yet. ${esc(m.msg)}` : `Moving ${name} here starts in a moment.`}</div>`;
}
const SRV_STATE = { new: ['Not installed', ''], installing: ['Installing', 'info'], updating: ['Updating', 'info'], installed: ['Installed', 'ok'], failed: ['Install failed', 'critical'], removing: ['Removing', 'warning'] };
const STEP_MARK = { waiting: '<span class="muted">○</span>', running: '<span class="spin"></span>', done: '<span style="color:var(--ok)">✓</span>', warning: '<span style="color:var(--warn)">!</span>', failed: '<span style="color:var(--crit)">✕</span>' };
let srv = null; // GET /admin/servers: { servers, publicKey, keyError, build, version }
const srvOf = id => srv.servers.find(x => x.id === id);
const pasteLine = key => `mkdir -p ~/.ssh && echo '${key}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
function serverCard(s) {
  const [label, cls] = SRV_STATE[s.state] || [s.state, ''], h = s.health, n = h?.now, v = s.verdict, x = s.specs || {}, site = S.sites.find(k => k.id === s.siteId), forSite = S.sites.find(k => k.id === s.forSiteId);
  const switching = s.move?.phase === 'files' || s.move?.phase === 'switch';
  const working = ['installing', 'updating', 'removing'].includes(s.state), down = !!h && !h.reachable && s.state === 'installed';
  const older = s.state === 'installed' && !down && s.build && !s.current;
  return `<section class="card stack" data-srv="${s.id}">
    <div class="hd" style="margin:0;flex-wrap:wrap"><h3>${ic('site', 'sm')} ${esc(s.name)}</h3><span class="mono small muted">${esc(s.address || s.host)}</span><span class="sp"></span>
      ${down ? '<span class="pill critical">Not answering</span>' : `<span class="pill ${cls}">${label}</span>`}${older ? '<span class="pill warning" title="It runs another build than this console. The console sends its own build once by itself; Update sends it again.">Older build</span>' : ''}</div>
    <div class="small">${site ? `Runs <b>${esc(site.name)}</b>.` : forSite ? `For <b>${esc(forSite.name)}</b>.` : s.state === 'installed' ? 'No site yet: move one of this console\'s sites here, or add a new one under <a href="#settings/sites">Settings → Sites</a> and pick this server.' : 'Check it, then install the app on it.'}
      <span class="muted" style="overflow-wrap:anywhere">SSH host key ${esc(s.fingerprint)}</span></div>
    ${n && !down ? `<div class="kpis">${kpi('CPU', n.cpu + '%', `${h.cores} cores`, { bad: n.cpu >= 90 })}${kpi('Memory', n.mem + '%', `of ${gb(h.memTotal)}`, { bad: n.mem >= 92 })}
      ${kpi('Storage disk', h.disk?.size ? gb(h.disk.free) : '—', h.disk?.size ? `free of ${gb(h.disk.size)}` : 'not readable', { bad: h.disk?.size && h.disk.free / h.disk.size < 0.08 })}
      ${kpi('Cameras', h.cameras, `${n.live}/${n.pipelines} video streams delivering`, { bad: n.failing > 0 })}</div>` : ''}
    ${h?.detection && !down ? `<div class="small muted">${ic('zap', 'sm')} ${detectionLine(h.detection)}</div>` : ''}
    ${down ? `<div class="note err">${esc(h.error || 'It does not answer.')}${h.t ? ` Last answer ${ago(h.t)}.` : ''} Its own detection, alerts and notifications go on if it is running.</div>` : ''}
    ${!down ? (h?.warnings || []).map(w => `<div class="note err">${esc(w)}</div>`).join('') : ''}
    ${forSite ? moveLine(s, forSite) : ''}
    ${s.error ? `<div class="note err" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(s.error)}</div>` : ''}
    ${v ? `<div class="small">${v.ok ? `<b>It fits:</b> about ${v.cameras} cameras (an estimate from this console's own load).` : '<b>The app cannot be installed on it yet.</b>'}
      ${esc(x.os || '')} · ${x.cores} cores · ${(x.memMb / 1024).toFixed(1)} GB memory · ${x.diskGb} GB free disk · ${x.docker ? `Docker ${esc(x.docker)}` : 'Docker will be installed'}${x.recorder === 1 ? ' · the recorder answers from it' : ''} <span class="muted">(checked ${ago(s.checkedAt)})</span></div>
      ${v.fails.map(w => `<div class="note err">${esc(w)}</div>`).join('')}${v.warnings.map(w => `<div class="note">${esc(w)}</div>`).join('')}` : ''}
    ${s.steps.length && (working || s.state === 'failed' || s.steps.some(k => k.state === 'warning' || k.state === 'failed')) ? `<div class="stack" style="gap:4px">${s.steps.map(k => `<div class="row small" style="align-items:flex-start;gap:8px"><span style="width:16px;text-align:center;flex:none">${STEP_MARK[k.state] || ''}</span><span style="min-width:0;overflow-wrap:anywhere">${esc(k.label)}${k.msg ? `<span class="muted mono" style="display:block;white-space:pre-wrap">${esc(k.msg)}</span>` : ''}</span></div>`).join('')}</div>` : ''}
    <div class="row" style="flex-wrap:wrap">${can('servers.create') ? `<button class="btn sm" data-act="srv-check" data-id="${s.id}"${working ? ' disabled' : ''}>Check</button>
      <button class="btn sm ${s.state === 'installed' ? '' : 'primary'}" data-act="srv-install" data-id="${s.id}"${working || (!v?.ok && s.state !== 'installed') ? ' disabled' : ''}${!v ? ' title="Check the server first"' : ''}>${s.state === 'installed' ? (older ? 'Update' : 'Install again') : 'Install'}</button>` : ''}
      ${can('servers.create') && !site && !forSite && s.state === 'installed' && localSites().length ? `<button class="btn sm primary" data-act="srv-site" data-id="${s.id}">Move a site here</button>` : ''}
      ${can('servers.create') && forSite && s.move?.phase === 'failed' ? `<button class="btn sm primary" data-act="srv-site-set" data-id="${s.id}" data-v="${forSite.id}">Try again</button>` : ''}
      ${can('servers.create') && forSite && !switching ? `<button class="btn sm" data-act="srv-site-set" data-id="${s.id}" data-v="" title="${esc(forSite.name)} stays on this console's server">Do not move it</button>` : ''}
      ${s.state === 'installed' && can('security.view') ? `<a class="btn sm" href="#admin/system/${s.id}">${ic('analytics', 'sm')} System</a>` : ''}<span class="sp"></span>
      ${can('servers.delete') ? `<button class="iconbtn sm" data-act="srv-del" data-id="${s.id}" aria-label="Remove ${esc(s.name)}" title="Remove"${working ? ' disabled' : ''}>${ic('trash', 'sm')}</button>` : ''}</div></section>`;
}
const drawServers = () => { const box = $('#srvlist'); if (box) box.innerHTML = srv.servers.map(serverCard).join('') || '<div class="card empty">No site server yet. Every site runs on this console\'s server.</div>'; };
async function servers(el) {
  srv = await api('/admin/servers');
  const key = srv.publicKey;
  el.innerHTML = `<div class="note info" style="margin-bottom:12px">Every site runs on this console's server until it has a server of its own. That server then connects to the site's recorder and cameras, runs the detection and the alert rules, and stores the site's alerts, clips and settings, apart from every other site. You keep using this one console for all of them. Rent the server (Ubuntu or Debian, 4 CPU cores and 8 GB for about 10 cameras), give it this console's SSH key, and add it here for the site: the console checks it, installs the app and moves the site to it by itself.</div>
    <section class="card stack"><div class="hd" style="margin:0"><h3>${ic('key', 'sm')} This console's SSH key</h3></div>
      ${key ? `<p class="muted small" style="margin:0">The console signs in to a site server with this key and never with a password. Give it to the new server once: in Hostinger's hPanel under <b>VPS → Settings → SSH keys</b>, or by pasting the line below into the server's terminal as root.</p>
      <div class="row"><input readonly value="${esc(key)}" class="mono" style="flex:1;min-width:0" aria-label="Public SSH key"><button class="btn" data-act="adm-copy" data-v="${esc(key)}">Copy key</button></div>
      <div class="row"><input readonly value="${esc(pasteLine(key))}" class="mono" style="flex:1;min-width:0" aria-label="Line to paste in the server's terminal"><button class="btn" data-act="adm-copy" data-v="${esc(pasteLine(key))}">Copy line</button></div>` : `<div class="note err">${esc(srv.keyError || 'The key could not be made.')}</div>`}</section>
    <div class="toolbar" style="margin-top:14px"><span class="muted small">This console runs build ${esc(srv.build)} (v${esc(srv.version)}); a site server always gets the same build.</span><span class="sp"></span>${can('servers.create') ? `<button class="btn primary" data-act="srv-new">${ic('plus', 'sm')} Add server</button>` : ''}</div>
    <div class="stack" id="srvlist"></div>`;
  drawServers();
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
  <label class="f">Site that moves to it${siteChoice('None yet: I check and install it myself')}</label>
  <p class="muted small" style="margin:0">With a site picked, the console goes on by itself: it checks the server, installs the app on it (Docker when it is missing, the firewall closed to everyone but this console, the detector models) and then moves the site there with its cameras, alert rules, settings, alerts and clips. The site keeps running on this console's server until the new one has it. The store's router must let the new server's address reach the recorder, as it lets this console's.</p>
  <p class="muted small" style="margin:0">The server's SSH host key is read now and shown on its card; from then on the console talks only to the server that shows this key. The app port is the one the app will answer this console on (https).</p>
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Add server</button></div></form>`));
onForm('srv-new', async fd => { await api('/admin/servers', { body: Object.fromEntries(fd) }); closeModal(); toast(fd.get('siteId') ? 'Server added. The console checks and installs it, then moves the site.' : 'Server added. Check it next.'); refresh(); });
// Which of this console's sites runs on the server from now on: its hand-over starts by itself (or is called off).
onAct('srv-site', t => modal(`Move a site to ${srvOf(t.dataset.id).name}`, `<form data-form="srv-site" data-id="${t.dataset.id}" class="stack">
  <label class="f">Site${siteChoice('Pick a site')}</label>
  <p class="muted small" style="margin:0">The site goes to this server with its DVR/NVRs, cameras, alert rules, settings, AI keys, alerts, clips, AI history, plates and faces, and nothing of it stays on this console's server. First the server is asked whether the site's recorder answers from it: until it does, nothing changes. The stored pictures and clips are copied while the site keeps running; then its cameras stop here and start there, which takes some seconds. The pages keep working throughout.</p>
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Move the site</button></div></form>`));
const setServerSite = (id, siteId) => api(`/admin/servers/${id}/site`, { body: { siteId } });
onForm('srv-site', async (fd, f) => { if (!fd.get('siteId')) throw new Error('Pick a site.'); await setServerSite(f.dataset.id, fd.get('siteId')); closeModal(); toast('The console moves the site: its card shows how far it is.'); refresh(); });
onAct('srv-site-set', async t => { await setServerSite(t.dataset.id, t.dataset.v); toast(t.dataset.v ? 'Trying again' : 'The site stays on this console\'s server'); refresh(); });
onAct('srv-check', t => modal(`Check ${srvOf(t.dataset.id).name}`, `<form data-form="srv-check" data-id="${t.dataset.id}" class="stack">
  <p class="muted small" style="margin:0">The console signs in over SSH and reads what the server offers: its system, processor, memory, disk, Docker, the app's port, its clock and its way out to the internet. Nothing is changed on it.</p>
  <div class="row"><label class="f" style="flex:2">Recorder address to test from it (optional)<input name="recorderHost" maxlength="253" placeholder="The store's public address" class="mono"></label><label class="f" style="flex:1">Port<input name="recorderPort" type="number" min="1" max="65535" value="554"></label></div>
  <div class="row"><span class="sp"></span><button type="button" class="btn" data-act="modal-x">Cancel</button><button class="btn primary">Check</button></div></form>`));
onForm('srv-check', async (fd, f) => { const s = await api(`/admin/servers/${f.dataset.id}/check`, { body: Object.fromEntries(fd) }); closeModal(); toast(s.verdict.ok ? 'The server fits.' : 'The server does not fit yet: see its card.', s.verdict.ok ? undefined : 'error'); });
onAct('srv-install', async t => {
  const s = srvOf(t.dataset.id);
  if (!await confirmBox(s.state === 'installed' ? `Send this console's build to ${s.name} and build it there again? Its site is away for a few minutes; its data and settings stay.`
    : `Install the app on ${s.name}? The console installs Docker when it is missing, closes the server's firewall to everyone but this console (SSH too), builds and starts the app, and downloads the detector models. It takes a few minutes; the steps show on its card.`, { ok: s.state === 'installed' ? 'Send and build' : 'Install' })) return;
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
  const u = pickUser(t), reason = await promptBox(`Suspend ${u.username}? They are signed out at once and cannot sign in until reactivated.`, { label: 'Reason (optional)', ok: 'Suspend', danger: true });
  if (reason === null) return;
  try { await api(`/admin/users/${u.id}/suspend`, { body: { reason } }); toast(`${u.username} suspended`); refresh(); } catch (e) { toast(e.message, 'error'); }
});
onAct('user-reactivate', async t => { try { await api(`/admin/users/${t.dataset.id}/reactivate`, { body: {} }); toast('Account reactivated'); refresh(); } catch (e) { toast(e.message, 'error'); } });
onAct('user-del', async t => {
  const u = pickUser(t);
  if (!await confirmBox(`Delete the account ${u.username}? This cannot be undone. To keep the account but block it, suspend it instead.`, { ok: 'Delete', danger: true })) return;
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
  if (!await confirmBox(`Delete the role ${r.name}?`, { ok: 'Delete', danger: true })) return;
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
