// DVR / NVR & Cameras: connect recorders (brand templates, ONVIF, auto-detect), scan and import
// channels, add standalone cameras (RTSP, MJPEG, snapshot URL, file, test pattern), per-camera AI settings
// (AI frames from the sub/main stream, or the recorder's HTTP snapshots for remote or slow links).
import { $, esc, ic, S, api, reload, storedDiff, savedToast, siteOf, camOf, onAct, onChange, onForm, modal, closeModal, toast, ago, busy, aiInterval, SENSITIVITY_OPTS } from '../core.js';
import { setTop, drawShell } from '../app.js';
import { vidTile, sync } from '../video.js';

const TABS = [['', 'DVR / NVR', 'recorder'], ['cameras', 'Cameras', 'cameras'], ['discover', 'Discover (ONVIF)', 'search']];
const SOURCES = { rtsp: 'RTSP URL (IP camera or any NVR/DVR stream)', recorder: 'DVR / NVR channel', mjpeg: 'HTTP MJPEG stream URL', snapshot: 'HTTP JPEG snapshot URL (polled)', file: 'Video file on this server (loops)', window: 'Window on the server PC (vendor viewer app, e.g. TIGERSECU CMS; Windows)', demo: 'Test pattern (no hardware, for trying the app)' };
const siteOpts = sel => S.sites.map(s => `<option value="${s.id}" ${s.id === (sel || S.site) ? 'selected' : ''}>${esc(s.name)}</option>`).join('');
const again = async () => { await reload(); drawShell(); window.dispatchEvent(new Event('hashchange')); };

export default {
  title: 'DVR / NVR & Cameras',
  async render(view, [tab = '']) {
    setTop({ title: 'DVR / NVR & Cameras', crumb: 'Settings', center: `<div class="seg">${TABS.map(([k, l, i]) => `<button class="${tab === k ? 'on' : ''}" data-act="dev-tab" data-v="${k}">${ic(i, 'sm')} ${l}</button>`).join('')}</div>`,
      actions: tab === 'cameras' ? `<button class="btn primary" data-act="cam-new">${ic('plus', 'sm')} Add camera</button>` : `<button class="btn primary" data-act="rec-new">${ic('plus', 'sm')} Add DVR / NVR</button>` });
    if (tab === 'cameras') return camerasTab(view);
    if (tab === 'discover') return discoverTab(view);
    return recordersTab(view);
  }
};
onAct('dev-tab', t => { location.hash = '#devices' + (t.dataset.v ? '/' + t.dataset.v : ''); });

// ---------- recorders ----------
function recordersTab(view) {
  const recs = S.recorders.filter(r => r.siteId === S.site);
  view.innerHTML = `<div class="note info" style="margin-bottom:14px">Connect the DVR/NVR on the same network as this server (or through a VPN / port forward). The server pulls RTSP streams (H.264 or H.265), transcodes them for the browser and feeds frames to the AI. Use <b>Auto-detect</b> if you are not sure which URL format the recorder uses, or pick <b>Any ONVIF device</b>. <b>Remote DVR/NVR</b> (port forward, DDNS, slow link): set its HTTP (web) port too, and the AI can use <b>Recorder snapshots</b>: one JPEG per channel every 5 s instead of a video stream, and it works even when only the web port is reachable. Only have the phone app's <b>cloud ID (UID)</b>? Pick <b>Tigersecu by cloud ID</b>: this PC runs the maker's viewer and records its window.</div>
  ${recs.length ? `<div class="stack">${recs.map(r => { const b = S.brands[r.brand] || {}, cams = S.cameras.filter(c => c.recorderId === r.id); return `<section class="card"><div class="row" style="gap:14px"><div class="kpi" style="padding:0;border:0"><i>${ic('recorder')}</i></div><div style="flex:1;min-width:200px"><b style="font-size:15px">${esc(r.name)}</b> <span class="pill">${esc((r.kind || 'nvr').toUpperCase())}</span><br><span class="muted small">${esc(b.label || r.brand)} · <span class="mono">${esc(r.host)}${b.viewer ? '' : `:${r.brand === 'onvif' ? r.onvifPort : r.rtspPort}`}</span> · ${r.channels} channels · user ${esc(r.username || '—')}</span>${r.viewer ? `<br><span class="small ${r.viewer.state === 'connected' ? 'muted' : ''}" style="${r.viewer.state === 'connected' ? '' : 'color:var(--crit)'}"><i class="dot ${r.viewer.state === 'connected' ? '' : r.viewer.state === 'idle' ? 'idle' : 'err'}"></i> ${esc(r.viewer.msg || 'Viewer not checked yet: press Reconnect.')}</span>` : ''}</div>
    <span class="pill ${cams.length ? 'ok' : ''}">${cams.length} cameras imported</span>${b.viewer ? `<button class="btn sm" data-act="rec-reconnect" data-id="${r.id}">${ic('refresh', 'sm')} Reconnect</button>` : ''}<button class="btn sm" data-act="rec-scan" data-id="${r.id}">${ic('search', 'sm')} Scan channels</button><button class="btn sm" data-act="rec-edit" data-id="${r.id}">${ic('edit', 'sm')} Edit</button><button class="iconbtn sm" data-act="rec-del" data-id="${r.id}" aria-label="Delete">${ic('trash', 'sm')}</button></div>
    ${cams.length ? `<div class="chips" style="margin-top:10px">${cams.map(c => `<span class="chip" data-act="cam-edit" data-id="${c.id}"><i class="dot ${c.live?.status === 'error' ? 'err' : c.live?.status === 'live' ? '' : 'idle'}"></i> CH${c.channel} ${esc(c.name)}${c.ai?.enabled ? ' · AI' : ''}</span>`).join('')}</div>` : ''}</section>`; }).join('')}</div>`
    : `<div class="card empty"><p>No DVR or NVR connected at ${esc(siteOf(S.site)?.name || 'this site')}.</p><button class="btn primary" data-act="rec-new">${ic('plus', 'sm')} Add DVR / NVR</button> <a class="btn" href="#devices/discover">${ic('search', 'sm')} Find ONVIF devices</a> <button class="btn" data-act="cam-demo">Add a test-pattern camera</button></div>`}`;
}

function recForm(r = {}) {
  const brand = r.brand || 'hikvision', b = S.brands[brand] || {}, v = !!b.viewer;
  return `<form data-form="rec" data-id="${r.id || ''}" data-brand="${brand}" class="stack" id="recform">
  <div class="formgrid"><label class="f">Name<input name="name" required value="${esc(r.name || '')}" placeholder="Store NVR"></label>
    <label class="f">Site<select name="siteId">${siteOpts(r.siteId)}</select></label>
    <label class="f">Device type<select name="kind">${[['nvr', 'NVR (IP cameras)'], ['dvr', 'DVR (analog / HD-TVI / AHD)'], ['ipcam', 'Single IP camera']].map(([v, l]) => `<option value="${v}" ${(r.kind || 'nvr') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
  <label class="f">Brand / protocol<select name="brand" data-chg="rec-brand">${Object.entries(S.brands).map(([k, x]) => `<option value="${k}" ${brand === k ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select>${b.note ? `<small class="muted">${esc(b.note)}</small>` : ''}</label>
  <div class="formgrid">${v ? `<label class="f">Cloud ID (UID) <small>from the phone app</small><input name="host" required value="${esc(r.host || '')}" placeholder="5XA75FDJ1TXB63P6111A" class="mono"></label><label class="f">Port <small>as in the phone app</small><input type="number" name="httpPort" value="${r.httpPort || b.httpPort || 80}"></label>` : `<label class="f">IP address or hostname <small>not the phone app's cloud ID</small><input name="host" required value="${esc(r.host || '')}" placeholder="192.168.1.64"></label>`}
    ${v ? '' : brand === 'onvif' ? `<label class="f">ONVIF / HTTP port<input type="number" name="onvifPort" value="${r.onvifPort || b.onvifPort || 80}"></label><label class="f">RTSP port <small>only if port-forwarded</small><input type="number" name="rtspPort" value="${r.rtspPort || ''}" placeholder="as reported"></label>` : `<label class="f">RTSP port<input type="number" name="rtspPort" value="${r.rtspPort || b.rtspPort || 554}"></label>`}
    ${brand !== 'onvif' && !v ? `<label class="f">HTTP (web) port <small>for AI snapshots</small><input type="number" name="httpPort" value="${r.httpPort || b.httpPort || 80}"></label>` : ''}
    <label class="f">Channels<input type="number" name="channels" min="1" max="128" value="${r.channels || (r.kind === 'ipcam' ? 1 : 8)}"></label>
    ${v ? '' : `<label class="f">RTSP transport<select name="transport">${['tcp', 'udp'].map(t => `<option ${r.transport === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>`}</div>
  ${b.remote?.length ? `<details class="note info">${v ? '<summary><b>How this works</b></summary>' : '<summary><b>Connecting from outside the store</b> (remote DVR/NVR: this server is not on its network)</summary>'}<ol style="margin:8px 0 0;padding-left:20px">${b.remote.map(s => `<li>${esc(s)}</li>`).join('')}</ol></details>` : ''}
  <div class="formgrid"><label class="f">Username<input name="username" value="${esc(r.username || 'admin')}" autocomplete="off"></label><label class="f">Password<input type="password" name="password" value="${esc(r.password || '')}" placeholder="${r.hasPassword ? 'Saved (leave blank to keep)' : ''}" autocomplete="new-password"></label></div>
  ${brand === 'custom' ? `<label class="f">Main stream template<input name="mainTemplate" value="${esc(r.mainTemplate || b.main)}" class="mono"></label><label class="f">Sub stream template (optional)<input name="subTemplate" value="${esc(r.subTemplate || '')}" class="mono"></label><small class="muted">Placeholders: {auth} = user:pass@, {user} {pass} {host} {port} (RTSP) {http} (web port) {ch} (1-based) {ch0} (0-based) {ch2} (01, 02…)</small>`
    : brand !== 'onvif' && !v ? `<small class="muted mono" style="overflow-wrap:anywhere">Main: ${esc(b.main)}<br>Sub: ${esc(b.sub)}${b.snapshot ? `<br>Snapshot: ${esc(b.snapshot)}` : ''}</small>` : ''}
  ${brand !== 'onvif' && !v ? `<label class="f">Snapshot URL template <small>optional${b.snapshot ? ', replaces the one above' : ''}: lets the AI use this recorder's HTTP snapshots</small><input name="snapshotTemplate" value="${esc(r.snapshotTemplate || '')}" class="mono" placeholder="${esc(b.snapshot || 'http://{auth}{host}:{http}/path/to/snapshot.jpg?channel={ch}')}"></label>` : ''}
  <div id="rectest"></div>
  <div class="row"><button type="button" class="btn" data-act="rec-test">${ic('check', 'sm')} Test connection</button>${brand !== 'onvif' && !v ? `<button type="button" class="btn" data-act="rec-auto">${ic('zap', 'sm')} Auto-detect brand</button>` : ''}<span class="sp"></span><button class="btn primary">${r.id ? 'Save' : 'Save and scan channels'}</button></div></form>`;
}
const formBody = f => { const fd = new FormData(f); const o = Object.fromEntries(fd); o.id = f.dataset.id || undefined; return o; };
onAct('rec-new', () => modal('Add DVR / NVR', recForm({ siteId: S.site }), { wide: true }));
onAct('rec-edit', t => { const r = S.recorders.find(x => x.id === t.dataset.id); modal('Edit ' + r.name, recForm(r), { wide: true }); });
// Re-render the form for another brand, keeping what was typed (password, custom ports) and the last test result.
function rerenderRec(f, brand) {
  const cur = { ...formBody(f), brand, hasPassword: !!S.recorders.find(x => x.id === f.dataset.id)?.hasPassword };
  const old = S.brands[f.dataset.brand] || {}, b = S.brands[brand];
  for (const k of ['rtspPort', 'onvifPort']) if (!+cur[k] || +cur[k] === old[k]) cur[k] = b[k];
  const result = $('#rectest')?.innerHTML || '';
  $('.modal .mbody').innerHTML = recForm(cur); $('#rectest').innerHTML = result;
}
onChange('rec-brand', t => rerenderRec(t.form, t.value));
// Run a connection test; if the request itself fails (server down, network), show that instead of a spinner forever.
const runTest = (t, out, fn) => busy(t, async () => {
  try { await fn(); } catch (e) { out.innerHTML = `<div class="note err">Test could not run: ${esc(e.message)}</div>`; }
});
async function testRec(t, autodetect) {
  const f = $('#recform'); const out = $('#rectest');
  out.innerHTML = `<div class="note info"><span class="spin"></span> ${autodetect ? 'Trying every known URL format on channel 1, this can take a minute…' : 'Connecting…'}</div>`;
  await runTest(t, out, async () => {
    const r = await api('/recorders/test', { body: { ...formBody(f), autodetect } });
    out.innerHTML = `<div class="note ${r.ok ? 'info' : 'err'}"><div class="row" style="align-items:flex-start;gap:12px">${r.thumb ? `<img src="${r.thumb}" alt="Test frame" style="width:200px;border-radius:6px">` : ''}<div class="steps" style="flex:1">${r.steps.map(s => `<div class="${s.ok ? 'ok' : 'bad'}">${s.ok ? '✓' : '✗'} ${esc(s.msg)}</div>`).join('')}${r.ok ? `<b>Connected.</b>${r.stream ? ` ${esc(r.stream.codec)} ${r.stream.width}×${r.stream.height}${r.stream.fps ? ' @ ' + r.stream.fps + ' fps' : ''}` : ''}${r.onvif ? `<div>${esc(r.onvif.manufacturer)} ${esc(r.onvif.model)} · ${r.onvif.channels.length} channels</div>` : ''}` : `<b>${esc(r.error || 'Failed')}</b>`}</div></div></div>`;
    if (r.ok && r.brand && f.brand.value !== r.brand) { rerenderRec(f, r.brand); toast('Detected: ' + S.brands[r.brand].label); }
    if (r.ok && r.onvif) f.channels.value = r.onvif.channels.length;
  });
}
onAct('rec-test', t => testRec(t, false));
onAct('rec-auto', t => testRec(t, true));
onForm('rec', async (fd, f) => {
  const body = Object.fromEntries(fd);
  const r = f.dataset.id ? await api('/recorders/' + f.dataset.id, { method: 'PUT', body }) : await api('/recorders', { body });
  closeModal(); await reload(); drawShell();
  if (!f.dataset.id) scan(r.id); else { toast('Recorder saved'); window.dispatchEvent(new Event('hashchange')); }
});
onAct('rec-del', async t => {
  const r = S.recorders.find(x => x.id === t.dataset.id), n = S.cameras.filter(c => c.recorderId === r.id).length;
  if (!confirm(n ? `Delete ${r.name} and its ${n} cameras?` : `Delete ${r.name}?`)) return;
  await api(`/recorders/${r.id}${n ? '?cameras=delete' : ''}`, { method: 'DELETE' }); again();
});
onAct('rec-scan', t => scan(t.dataset.id));
onAct('rec-reconnect', t => busy(t, async () => {
  const st = await api(`/recorders/${t.dataset.id}/connect`, { body: {} });
  toast(st.msg, st.state === 'connected' ? undefined : 'error'); again();
}));

async function scan(id) {
  const r = S.recorders.find(x => x.id === id);
  modal(`Channels on ${r.name}`, `<div class="empty"><span class="spin"></span> Checking ${r.channels} channels on ${esc(r.host)}…</div>`, { wide: true });
  let res;
  try { res = await api(`/recorders/${id}/scan`, { body: {} }); } catch (e) { $('.modal .mbody').innerHTML = `<div class="note err">${esc(e.message)}</div>`; return; }
  const ok = res.channels.filter(c => c.ok).length;
  const snapOnly = res.channels.some(c => c.snapshotOnly), canSnap = r.snapshot || res.channels.some(c => c.snapshot || c.snapshotOnly);
  $('.modal .mbody').innerHTML = `<form data-form="rec-import" data-id="${id}" class="stack"><p class="muted" style="margin:0">${ok} of ${res.channels.length} channels have video. Name the ones you want and import them as cameras.</p>
  ${snapOnly ? '<div class="note info">Some channels answered only by HTTP snapshot (their RTSP stream is not reachable from this server): live video will not play for them, but the AI can analyze them with <b>Recorder snapshots</b>.</div>' : ''}
  <div class="row"><label class="ck"><span class="sw"><input type="checkbox" name="aiOn" ${snapOnly ? 'checked' : ''}><span></span></span> Turn on AI for the imported cameras</label>
    <select name="aiStream" aria-label="AI frames from"><option value="sub">AI frames from ${r.viewer ? 'the channel\'s tile of the viewer window' : 'the sub stream (RTSP)'}</option>${canSnap ? `<option value="snapshot" ${snapOnly ? 'selected' : ''}>AI frames from recorder snapshots (low bandwidth, remote links)</option>` : ''}</select></div>
  <div class="row"><button type="button" class="btn sm" data-act="ch-all">Select all with video</button><span class="sp"></span><button class="btn primary">Import selected</button></div>
  <div class="chgrid">${res.channels.map(c => `<div class="chcard"><div class="img">${c.thumb ? `<img src="${c.thumb}" alt="Channel ${c.channel}">` : esc(c.error || 'No video')}</div><div class="b"><label class="ck"><input type="checkbox" name="ch" value="${c.channel}" ${c.ok && !c.imported ? 'checked' : ''} ${c.imported ? 'disabled' : ''} ${c.ok ? 'data-ok="1"' : ''}> <b>CH${c.channel}</b>${c.imported ? ' <span class="pill ok">Imported</span>' : ''}${c.snapshotOnly ? ` <span class="pill" title="${esc(c.error || '')}">Snapshot only</span>` : ''}</label>${c.stream ? `<span class="muted small mono">${esc(c.stream.codec)} ${c.stream.width}×${c.stream.height}</span>` : ''}<input type="text" name="name${c.channel}" value="${esc(c.name || `${r.name} CH${c.channel}`)}" aria-label="Name for channel ${c.channel}"><select name="area${c.channel}" aria-label="Area"><option>Inside</option><option>Outside</option></select></div></div>`).join('')}</div></form>`;
}
onAct('ch-all', t => t.form.querySelectorAll('input[name=ch][data-ok]:not(:disabled)').forEach(c => { c.checked = true; }));
onForm('rec-import', async (fd, f) => {
  const channels = fd.getAll('ch').map(ch => ({ channel: +ch, name: fd.get('name' + ch), area: fd.get('area' + ch) }));
  if (!channels.length) return toast('Select at least one channel', 'error');
  const aiOn = fd.get('aiOn') === 'on';
  const made = await api(`/recorders/${f.dataset.id}/import`, { body: { channels, ai: { enabled: aiOn, stream: fd.get('aiStream') } } });
  if (aiOn && !S.ai.hasKey) toast('AI will start once an AI provider key is set in Settings → AI models');
  closeModal(); toast(`${made.length} cameras imported${aiOn ? ' with AI on' : '. Turn on AI for them in the Cameras tab'}.`); await reload(); drawShell(); location.hash = '#devices/cameras';
});

// ---------- cameras ----------
function camerasTab(view) {
  const cams = S.cameras.filter(c => c.siteId === S.site);
  const src = c => c.sourceType === 'recorder' ? `${esc(S.recorders.find(r => r.id === c.recorderId)?.name || 'Recorder')} · CH${c.channel}` : c.recorderId ? `${esc(S.recorders.find(r => r.id === c.recorderId)?.name || '')} (ONVIF)` : `${esc(SOURCES[c.sourceType]?.split(' (')[0] || c.sourceType)}${c.url ? `<br><span class="mono muted small" style="overflow-wrap:anywhere">${esc(c.url)}</span>` : ''}`;
  const st = c => { const a = S.ai.cameras?.[c.id]; const s = c.enabled === false ? ['idle', 'Disabled'] : (c.live?.status === 'error' || a?.status === 'error') ? ['err', 'Error'] : (c.live?.status === 'live' || a?.status === 'live') ? ['', 'Online'] : ['idle', 'Idle']; return `<span class="pill ${s[0] === 'err' ? 'critical' : s[1] === 'Online' ? 'ok' : ''}"><i class="dot ${s[0]}"></i> ${s[1]}</span>`; };
  view.innerHTML = `<div class="toolbar"><span class="pill accent">${cams.length} cameras</span><span class="muted small">${cams.filter(c => c.ai?.enabled).length} with AI</span><span class="sp"></span>${cams.length ? `<button class="btn sm" data-act="ai-all" data-v="1">${ic('ai', 'sm')} AI on for all</button><button class="btn sm" data-act="ai-all" data-v="0">AI off for all</button>` : ''}</div>
  <section class="card flush"><div class="tablewrap"><table><thead><tr><th>Camera</th><th>Status</th><th>Source</th><th>Area</th><th>AI analysis</th><th>Every</th><th></th></tr></thead><tbody>${cams.map(c => { const a = S.ai.cameras?.[c.id]; return `<tr>
    <td><b>${esc(c.name)}</b><br><span class="muted small">${esc(siteOf(c.siteId)?.name || '')}</span></td><td>${st(c)}${[c.live?.error || a?.streamError, a?.lastFrameAt && Date.now() - a.lastFrameAt > 15000 && `AI stream: no pictures for ${Math.round((Date.now() - a.lastFrameAt) / 1000)} s`, a?.error && `AI: ${a.error}`].filter(Boolean).map(x => `<br><span class="small" style="color:var(--crit)">${esc(x).slice(0, 120)}</span>`).join('')}</td>
    <td class="small">${src(c)}</td><td>${esc(c.area)}</td>
    <td><label class="sw"><input type="checkbox" data-chg="cam-ai" data-id="${c.id}" ${c.ai?.enabled ? 'checked' : ''} aria-label="AI for ${esc(c.name)}"><span></span></label>${a ? `<br><span class="muted small">${camAi(a)}</span>` : ''}</td>
    <td class="mono">${a?.intervalSec || aiInterval(c)}s</td>
    <td style="white-space:nowrap"><button class="btn sm" data-act="cam-edit" data-id="${c.id}">${ic('edit', 'sm')} Edit</button> <button class="iconbtn sm" data-act="cam-del" data-id="${c.id}" aria-label="Delete">${ic('trash', 'sm')}</button></td></tr>`; }).join('') || `<tr><td colspan="7"><div class="empty">No cameras at this site. <a href="#devices">Add a DVR/NVR</a>, <button class="btn sm" data-act="cam-new">add a camera</button> or <button class="btn sm" data-act="cam-demo">add a test pattern</button>.</div></td></tr>`}</tbody></table></div></section>
  <p class="muted small">AI cost control: each AI camera is watched for movement on this PC and sends at most one frame every “Every” seconds, only while something in its picture moves (or a heartbeat is set and due); a camera no alert rule is watching is looked at less often. Under AI analysis: what the camera is doing, its motion events since the server started, and the AI calls made for it today. Change the settings in <a href="#settings/ai">Settings → AI models → Monitoring</a>, or give one camera its own under Edit → Detection settings.</p>`;
}

// One camera's AI lines (server/analyzer.js aiStatus): what it is doing, its motion, its looks, today's AI calls for it.
// '' while the page is newer than the running server (no usage in its status yet: the server restarts after an update).
const camAi = a => !a.usage ? '' : [
  a.busy ? 'Analyzing now' : a.retry ? 'Failed look, trying again' : !a.onMotion ? 'Continuous' : a.lastMotionAt && Date.now() - a.lastMotionAt < 15000 ? 'Motion' : 'Waiting for motion',
  `${a.motionEvents} motion event${a.motionEvents === 1 ? '' : 's'}${a.lastMotionAt ? ', last ' + ago(a.lastMotionAt) : ''}`,
  `${a.runs} looks${a.lastRun ? ', last ' + ago(a.lastRun) : ''} · ${a.skipped} frames skipped`,
  `Today: ${a.usage.calls} AI call${a.usage.calls === 1 ? '' : 's'}${a.usage.errors ? ` (${a.usage.errors} failed)` : ''} · ${a.usage.tokens.toLocaleString()} tokens${a.usage.cost ? ` · $${a.usage.cost.toFixed(3)}` : ''}`
].join('<br>');

function camForm(c = {}) {
  const t = c.sourceType || 'rtsp';
  return `<form data-form="cam" data-id="${c.id || ''}" class="stack" id="camform">
  ${(() => { const name = `<label class="f">Name<input name="name" required value="${esc(c.name || '')}" placeholder="Front door"></label>`,
      place = `<label class="f">Site<select name="siteId">${siteOpts(c.siteId)}</select></label><label class="f">Area<select name="area">${['Inside', 'Outside'].map(a => `<option ${c.area === a ? 'selected' : ''}>${a}</option>`).join('')}</select></label>`,
      source = `<label class="f">Source<select name="sourceType" data-chg="cam-src">${Object.entries(SOURCES).map(([k, l]) => `<option value="${k}" ${t === k ? 'selected' : ''} ${k === 'recorder' && !S.recorders.length ? 'disabled' : ''}>${l}</option>`).join('')}</select></label>`;
    // A saved camera shows its live view (main stream) next to its name, so you can see what it looks at while naming it.
    return camOf(c.id) ? `<div class="campreview">${vidTile(camOf(c.id), { profile: 'main', tools: false, overlay: false, label: false })}<div class="stack">${name}<div class="formgrid">${place}</div>${source}</div></div>`
      : `<div class="formgrid">${name}${place}</div>${source}`; })()}
  ${t === 'recorder' ? `<div class="formgrid"><label class="f">Recorder<select name="recorderId" data-chg="cam-rerender">${S.recorders.map(r => `<option value="${r.id}" ${c.recorderId === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label><label class="f">Channel<input type="number" name="channel" min="1" value="${c.channel || 1}"></label></div>`
    : t === 'demo' ? '<p class="muted small" style="margin:0">A moving ffmpeg test pattern. Useful to try the grid and the AI pipeline without hardware.</p>'
    : t === 'window' ? `<p class="muted small" style="margin:0">For a recorder only its maker's app can reach (phone-app cloud ID): run the maker's PC viewer on the server PC, log in, and capture one channel's tile from its window. Keep the window open and not minimized; other windows may cover it.</p>
      <label class="f">Window title (exact)<input name="url" required value="${esc(c.url || '')}" class="mono" placeholder="TIGERSECU_CMS for Windows 1.4.0.2"></label>
      <div class="formgrid">${[['x', 'Left %', 0], ['y', 'Top %', 0], ['w', 'Width %', 100], ['h', 'Height %', 100]].map(([k, l, d]) => `<label class="f">Tile ${l}<input type="number" name="crop_${k}" min="0" max="100" step="0.1" value="${c.crop?.[k] ?? d}"></label>`).join('')}</div>
      <small class="muted">The part of the window that shows this channel, in percent of the window. Use Test to check it.</small>`
    : `<label class="f">${t === 'file' ? 'File path on the server' : 'URL'}<input name="url" required value="${esc(c.url || '')}" class="mono" placeholder="${t === 'rtsp' ? 'rtsp://user:pass@192.168.1.20:554/stream1' : t === 'mjpeg' ? 'http://user:pass@192.168.1.20/video.mjpg' : t === 'snapshot' ? 'http://user:pass@192.168.1.20/snapshot.jpg' : 'C:/videos/lobby.mp4'}"></label>
      ${t === 'rtsp' ? `<div class="formgrid camurls"><label class="f">Sub stream URL (optional)<input name="subUrl" value="${esc(c.subUrl || '')}" class="mono"></label><label class="f" title="Lets the AI use snapshots over a remote or slow link">HTTP snapshot URL (optional, for the AI)<input name="snapUrl" value="${esc(c.snapUrl || '')}" class="mono" placeholder="http://user:pass@203.0.113.7:8080/ISAPI/Streaming/channels/101/picture"></label><label class="f">RTSP transport<select name="transport">${['tcp', 'udp'].map(v => `<option ${c.transport === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label></div>` : ''}`}
  <fieldset><legend>${ic('ai', 'sm')} AI analysis (OpenRouter)</legend><div class="stack">
    <label class="ck"><span class="sw"><input type="checkbox" name="aiEnabled" ${c.ai?.enabled ? 'checked' : ''}><span></span></span> Analyze this camera with AI</label>
    <div class="formgrid camai">${S.settings.analysis.cameraIntervals
      ? `<label class="f">Analyze every (seconds)<input type="number" name="intervalSec" min="5" value="${c.ai?.intervalSec || S.settings.analysis.defaultIntervalSec}"></label>`
      : `<label class="f">Analyze every (seconds)<input type="number" value="${S.settings.analysis.defaultIntervalSec}" disabled><input type="hidden" name="intervalSec" value="${c.ai?.intervalSec || S.settings.analysis.defaultIntervalSec}"><small>The same for every camera: set in <a href="#settings/ai">Settings → AI models → Monitoring</a>.</small></label>`}<label class="f">AI frames from<select name="aiStream">${aiStreams(c, t).map(([v, l]) => `<option value="${v}" ${(c.ai?.stream || 'sub') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <label class="f">What does this camera look at? (helps the AI)<input name="context" value="${esc(c.ai?.context || '')}" placeholder="Cash counter seen from behind; the register is on the left; staff stand behind the counter"></label></div>
    ${detectForm(c)}</div></fieldset>
  <div id="camtest"></div>
  <div class="row"><label class="ck"><input type="checkbox" name="enabled" ${c.enabled !== false ? 'checked' : ''}> Camera enabled</label>
    <span class="sp"></span><button type="button" class="btn" data-act="cam-test">${ic('check', 'sm')} Test</button><button class="btn primary">Save camera</button></div></form>`;
}
// The camera's own detection settings (camera.ai.detect; server/db.js camDetect): each one left empty or on "Site
// setting" follows Settings → AI models → Monitoring, whose value the field shows as its placeholder.
function detectForm(c) {
  const d = c.ai?.detect || {}, a = S.settings.analysis, n = Object.values(d).filter(v => v !== '' && v != null).length; // a re-rendered form passes its fields, empty ones too
  const sel = (name, cur, opts) => `<select name="${name}">${opts.map(([v, l]) => `<option value="${v}" ${(cur || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const num = (name, cur, site, attrs) => `<input type="number" name="${name}" value="${cur ?? ''}" placeholder="${site}" ${attrs}>`;
  return `<details class="camdetect" ${n ? 'open' : ''}><summary>Detection settings for this camera${n ? ` (${n} of its own)` : ' (all from the site)'}</summary>
    <div class="formgrid" style="margin-top:10px">
      <label class="f">Monitoring mode${sel('d_mode', d.mode, [['', `Site setting (${a.motionGate ? 'on motion' : 'continuous'})`], ['motion', 'On motion'], ['continuous', 'Continuous']])}</label>
      <label class="f">Motion threshold (% of picture moving)${num('d_motionThreshold', d.motionThreshold, a.motionThreshold, 'min="0.1" max="50" step="0.1"')}<small>Lower for small or distant people (a far doorway, a parking lot); higher for a busy or noisy picture.</small></label>
      <label class="f">Motion sensitivity${sel('d_sensitivity', d.sensitivity, [['', `Site setting (${a.motionSensitivity})`], ...SENSITIVITY_OPTS])}</label>
      <label class="f">Heartbeat (s)${num('d_heartbeatSec', d.heartbeatSec, a.heartbeatSec > 0 ? a.heartbeatSec : 'off', 'min="0"')}<small>0 = no AI call on this camera without motion.</small></label>
      <label class="f">Minimum confidence (%)${num('d_minConfidence', d.minConfidence ? Math.round(d.minConfidence * 100) : null, 'each rule\'s own', 'min="30" max="95" step="5"')}<small>No rule alerts on this camera below it. Raise it for a dark, blurry or far-away picture that gives false alarms.</small></label>
      <label class="f">Double-check alerts${sel('d_verify', d.verify, [['', `Site setting (${a.verifyMatches ? 'on' : 'off'})`], ['on', 'On'], ['off', 'Off']])}</label>
      <label class="f">Frame width sent to AI (px)${num('d_frameWidth', d.frameWidth, a.frameWidth, 'min="320" max="1920" step="64"')}<small>Wider for a wide or distant view; narrower for a close-up saves tokens.</small></label>
    </div></details>`;
}
// Where the AI takes frames from. "Recorder snapshots" needs an HTTP snapshot URL (the server checks it on save).
function aiStreams(c, t) {
  const list = [['sub', 'Sub stream (cheaper)'], ['main', 'Main stream (sharper)']];
  if (t === 'rtsp' || (t === 'recorder' && S.recorders.find(r => r.id === (c.recorderId || S.recorders[0]?.id))?.snapshot))
    list.push(['snapshot', 'Recorder snapshots (low bandwidth, remote links)']);
  return list;
}
const camBody = f => { const fd = new FormData(f); const o = Object.fromEntries(fd); return { id: f.dataset.id || undefined, name: o.name, siteId: o.siteId, area: o.area, sourceType: o.sourceType, recorderId: o.recorderId, channel: o.channel ? +o.channel : undefined, url: o.url, subUrl: o.subUrl, snapUrl: o.snapUrl, crop: o.sourceType === 'window' ? { x: +o.crop_x || 0, y: +o.crop_y || 0, w: +o.crop_w || 100, h: +o.crop_h || 100 } : undefined, transport: o.transport, enabled: fd.get('enabled') === 'on', ai: { enabled: fd.get('aiEnabled') === 'on', intervalSec: +o.intervalSec || 20, stream: o.aiStream, context: o.context || '', detect: { mode: o.d_mode, verify: o.d_verify, sensitivity: o.d_sensitivity, motionThreshold: o.d_motionThreshold, heartbeatSec: o.d_heartbeatSec, minConfidence: o.d_minConfidence ? o.d_minConfidence / 100 : '', frameWidth: o.d_frameWidth } } }; };
onAct('cam-new', () => modal('Add camera', camForm({ siteId: S.site, sourceType: 'rtsp' }), { wide: true }));
onAct('cam-edit', t => { const c = camOf(t.dataset.id); if (c) modal('Edit ' + c.name, camForm(c), { wide: true }); });
onChange('cam-src', t => { const f = t.form, b = camBody(f); $('.modal .mbody').innerHTML = camForm({ ...camOf(f.dataset.id), ...b, sourceType: t.value }); sync(); });
onChange('cam-rerender', t => { const f = t.form; $('.modal .mbody').innerHTML = camForm({ ...camOf(f.dataset.id), ...camBody(f) }); sync(); });
onAct('cam-test', async t => {
  const out = $('#camtest'); out.innerHTML = '<div class="note info"><span class="spin"></span> Connecting…</div>';
  await runTest(t, out, async () => {
    const r = await api('/cameras/test', { body: camBody($('#camform')) });
    const snap = r.snapshot ? (r.snapshot.ok ? `<div class="note info row" style="align-items:flex-start"><img src="${r.snapshot.thumb}" alt="Snapshot" style="width:220px;border-radius:6px"><div><b>Snapshot received:</b> the AI can analyze this camera${r.ok ? '' : ' even without live video'}.</div></div>` : `<div class="note err">AI snapshot: ${esc(r.snapshot.error)}</div>`) : '';
    out.innerHTML = (r.ok ? `<div class="note info row" style="align-items:flex-start"><img src="${r.thumb}" alt="Test frame" style="width:220px;border-radius:6px"><div><b>Video received.</b>${r.stream ? `<br>${esc(r.stream.codec)} ${r.stream.width}×${r.stream.height}${r.stream.fps ? ' @ ' + r.stream.fps + ' fps' : ''}` : ''}</div></div>` : `<div class="note err">${esc(r.error)}</div>`) + snap;
  });
});
onForm('cam', async (fd, f) => {
  const body = camBody(f);
  const got = f.dataset.id ? await api('/cameras/' + f.dataset.id, { method: 'PUT', body }) : await api('/cameras', { body });
  // What the server stored of the camera's own AI settings, and whether the camera is analyzed with them now.
  const idle = got.applied?.idle.find(x => x.id === got.id);
  savedToast('Camera saved.', storedDiff({ intervalSec: body.ai.intervalSec, detect: body.ai.detect }, { intervalSec: got.ai?.intervalSec, detect: got.ai?.detect || {} }), f,
    idle ? `AI is on for it but it is not analyzed: ${idle.reason}.` : '');
  closeModal(); again();
});
onAct('cam-del', async t => { const c = camOf(t.dataset.id); if (!confirm(`Delete camera ${c.name}? Its alerts stay.`)) return; await api('/cameras/' + c.id, { method: 'DELETE' }); again(); });
onAct('cam-demo', async () => { await api('/cameras', { body: { name: 'Test pattern ' + (S.cameras.filter(c => c.sourceType === 'demo').length + 1), siteId: S.site, sourceType: 'demo', area: 'Inside' } }); toast('Test camera added'); await reload(); drawShell(); location.hash = '#live'; });
// The switch shows what is saved: when the save fails it goes back, with the reason.
onChange('cam-ai', async t => {
  t.disabled = true;
  try {
    await api('/cameras/' + t.dataset.id, { method: 'PUT', body: { ai: { enabled: t.checked } } });
    if (t.checked && !S.ai.hasKey) toast('AI will start once an AI provider key is set in Settings → AI models');
    await reload();
  } catch (e) { t.checked = !t.checked; toast(e.message, 'error'); }
  finally { t.disabled = false; }
});
onAct('ai-all', t => busy(t, async () => {
  const on = t.dataset.v === '1', cams = S.cameras.filter(c => c.siteId === S.site);
  const { skipped = [] } = await api('/cameras', { method: 'PUT', body: { updates: cams.map(c => ({ id: c.id, ai: { enabled: on } })) } });
  toast(`AI ${on ? 'on' : 'off'} for ${cams.length - skipped.length} of ${cams.length} cameras.` + (skipped.length ? ` Not changed: ${skipped.map(x => `${x.name || x.id} (${x.error})`).join('; ')}` : ''), skipped.length ? 'error' : 'plain', skipped.length ? 12000 : 5000);
  await again();
}));

// ---------- ONVIF discovery ----------
function discoverTab(view) {
  view.innerHTML = `<section class="card"><div class="hd"><h3>${ic('search', 'sm')} Find ONVIF cameras, DVRs and NVRs on this network</h3><span class="sp"></span><button class="btn primary" data-act="onvif-scan">Scan network</button></div>
  <p class="muted" style="margin-top:0">Sends a WS-Discovery probe from this server. Devices must have ONVIF enabled (on Hikvision/ANNKE: Configuration → Network → Advanced → Integration Protocol; on Dahua: Network → ONVIF) and be on the same subnet as the server.</p><div id="onvifres"></div></section>`;
}
onAct('onvif-scan', async t => {
  const out = $('#onvifres'); out.innerHTML = '<div class="empty"><span class="spin"></span> Listening for devices…</div>';
  await busy(t, async () => {
    const list = await api('/onvif/discover', { body: { timeoutMs: 4000 } });
    const known = new Set(S.recorders.map(r => r.host));
    out.innerHTML = list.length ? `<div class="tablewrap"><table><thead><tr><th>Device</th><th>Address</th><th>Hardware</th><th></th></tr></thead><tbody>${list.map(d => `<tr><td><b>${esc(d.name || 'ONVIF device')}</b></td><td class="mono">${esc(d.address)}:${d.port}</td><td>${esc(d.hardware)}</td><td>${known.has(d.address) ? '<span class="pill ok">Added</span>' : `<button class="btn sm primary" data-act="onvif-add" data-host="${esc(d.address)}" data-port="${d.port}" data-name="${esc(d.name || d.hardware || d.address)}">Add</button>`}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">No ONVIF devices answered. Check that ONVIF is enabled and the device is on the same subnet, or add it by IP.</div>';
  });
});
onAct('onvif-add', t => modal('Add ONVIF device', recForm({ name: t.dataset.name, host: t.dataset.host, onvifPort: +t.dataset.port, brand: 'onvif', siteId: S.site, channels: 1 }), { wide: true }));
