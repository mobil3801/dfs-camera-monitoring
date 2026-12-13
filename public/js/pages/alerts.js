// Alerts: filterable list + detail with AI snapshot, boxes, video clip, verdict, report, comments and activity.
import { $, esc, ic, S, api, camOf, siteOf, alertItem, sevPill, frameUrl, clipUrl, fmt, ago, fmtT, drawBoxes, alertMarks, onAct, onChange, onForm, toast, camOptions, cap, copyText } from '../core.js';
import { setTop, drawBell, drawNav } from '../app.js';

const AF = { status: 'open', severity: 'all', ruleId: 'all', camId: 'all', sel: null };
let list = [];

export default {
  title: 'Alerts',
  async render(view, [id]) {
    if (id) { AF.sel = id; AF.status = 'all'; }
    setTop({ title: 'Alerts', actions: `<a class="btn" href="#rules">${ic('rules', 'sm')} Manage rules</a>` });
    const q = new URLSearchParams({ siteId: S.site, status: AF.status, severity: AF.severity, ruleId: AF.ruleId, camId: AF.camId, limit: 300 });
    const r = await api('/alerts?' + q); list = r.items;
    if (id && !list.find(a => a.id === id)) { const all = await api('/alerts?limit=2000&status=all'); const a = all.items.find(x => x.id === id); if (a) { list.unshift(a); if (a.siteId !== S.site) { S.site = a.siteId; localStorage.setItem('dfs.site', S.site); } } }
    if (!list.find(a => a.id === AF.sel)) AF.sel = list[0]?.id || null;
    view.innerHTML = `<div class="toolbar">
      <span class="pill accent">${r.total} alerts</span>
      <div class="seg">${[['open', 'Open'], ['resolved', 'Resolved'], ['all', 'All']].map(([k, l]) => `<button class="${AF.status === k ? 'on' : ''}" data-act="al-status" data-v="${k}">${l}</button>`).join('')}</div>
      <select data-chg="al-f" data-k="ruleId" aria-label="Type"><option value="all">All types</option>${S.rules.map(x => `<option value="${x.id}" ${AF.ruleId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="plate" ${AF.ruleId === 'plate' ? 'selected' : ''}>Watchlist plate</option><option value="face" ${AF.ruleId === 'face' ? 'selected' : ''}>Watchlist face</option></select>
      <select data-chg="al-f" data-k="camId" aria-label="Camera"><option value="all">All cameras</option>${camOptions(AF.camId)}</select>
      <select data-chg="al-f" data-k="severity" aria-label="Severity">${['all', 'critical', 'warning', 'info'].map(s => `<option value="${s}" ${AF.severity === s ? 'selected' : ''}>${s === 'all' ? 'All severities' : cap(s)}</option>`).join('')}</select>
      <span class="sp"></span>${AF.status === 'open' && list.length ? '<button class="btn sm" data-act="resolve-all">Resolve all</button>' : ''}</div>
    <div class="split"><div class="alist" id="alist">${list.map(a => alertItem(a, a.id === AF.sel)).join('') || '<div class="card empty">No alerts match these filters.</div>'}</div><div id="adetail"></div></div>`;
    detail();
    const onNew = e => { if (e.detail.siteId === S.site && AF.status !== 'resolved') { list.unshift(e.detail); $('#alist')?.insertAdjacentHTML('afterbegin', alertItem(e.detail)); } };
    // A clip finishing (clips.js) or another console changing the alert.
    const onUpdate = e => replace(e.detail);
    window.addEventListener('dfs:alert', onNew);
    window.addEventListener('dfs:alert-update', onUpdate);
    return () => { window.removeEventListener('dfs:alert', onNew); window.removeEventListener('dfs:alert-update', onUpdate); };
  }
};

function detail() {
  const a = list.find(x => x.id === AF.sel), el = $('#adetail'); if (!el) return;
  if (!a) { el.innerHTML = '<div class="card empty">Select an alert to see its snapshot.</div>'; return; }
  const cam = camOf(a.camId), rule = S.rules.find(r => r.id === a.ruleId);
  el.innerHTML = `<section class="card">
    <div class="hd">${sevPill(a.severity)}<h3>${esc(a.title)}</h3><span class="sp"></span><button class="iconbtn sm" data-act="al-del" title="Delete alert">${ic('trash', 'sm')}</button></div>
    <div class="vid">${a.frame ? `<img src="${frameUrl(a.frame)}" alt="Alert snapshot" id="alimg">` : ''}<canvas class="ov" id="alov"></canvas><span class="cap">${esc(cam?.name || '')} · ${fmtT(a.time)}</span></div>
    ${clipView(a.clip)}
    <p style="margin:12px 0 4px"><b>AI finding:</b> ${esc(a.summary)}</p>
    <dl class="kv"><dt>Severity</dt><dd>${sevPill(a.severity)}</dd><dt>Status</dt><dd>${cap(a.status)}${a.verdict ? ` · marked ${a.verdict === 'safe' ? 'not suspicious' : 'suspicious'}` : ''}</dd>
      <dt>Camera</dt><dd>${esc(cam?.name || 'Deleted camera')}</dd><dt>Site</dt><dd>${esc(siteOf(a.siteId)?.name || '')}</dd>
      <dt>Rule</dt><dd>${esc(rule?.name || (a.kind === 'plate' ? 'Plate watchlist' : a.kind === 'face' ? 'Face watchlist' : a.title))}</dd><dt>Time</dt><dd>${fmt(a.time)} · ${ago(a.time)}</dd><dt>Confidence</dt><dd class="mono">${Math.round((a.confidence || 0) * 100)}%</dd>
      ${a.objects?.length ? `<dt>Objects</dt><dd>${esc(a.objects.map(o => o.label + (o.attributes ? ` (${o.attributes})` : '')).join('; '))}</dd>` : ''}</dl>
    <div class="verdict" style="margin-bottom:8px"><button data-act="al-verdict" data-v="safe" class="${a.verdict === 'safe' ? 'sel' : ''}">${ic('check', 'sm')} Not suspicious</button><button data-act="al-verdict" data-v="suspicious" class="bad ${a.verdict === 'suspicious' ? 'sel' : ''}">${ic('shield', 'sm')} Suspicious</button></div>
    <div class="row"><a class="btn" href="#playback/${a.camId}/${a.time}">${ic('playback', 'sm')} Investigate</a>${a.faceId ? `<a class="btn" href="#faces/${a.faceId}">${ic('user', 'sm')} Open face</a>` : ''}<button class="btn" data-act="al-report">${ic('file', 'sm')} Generate report</button><button class="btn" data-act="al-copy">Copy summary</button>${a.status === 'open' ? '<button class="btn" data-act="al-resolve">Resolve</button>' : '<button class="btn" data-act="al-reopen">Reopen</button>'}</div>
    <h4 style="margin:18px 0 6px">Comments</h4>${a.comments.map(c => `<p style="margin:4px 0"><span class="muted small">${ago(c.t)}</span><br>${esc(c.text)}</p>`).join('') || '<p class="muted small" style="margin:0 0 6px">No comments yet.</p>'}
    <form data-form="al-comment" class="row"><input name="text" placeholder="Add a comment" style="flex:1" required aria-label="Comment"><button class="btn">Post</button></form>
    <h4 style="margin:18px 0 6px">Activity</h4>${a.log.map(l => `<div class="muted small">${fmt(l.t)} · ${esc(l.msg)}</div>`).join('')}</section>`;
  const img = $('#alimg');
  if (img) img.onload = () => drawBoxes($('#alov'), alertMarks(a), img.naturalWidth, img.naturalHeight);
  clipMarks(a.clip);
}

// The clip's marks as it plays (clip.marks from server/clips.js: [{ s, objects }]): at each moment the last
// snapshot at or before it, for at most MARK_HOLD_S (a mark the tracker lost is not left hanging).
const MARK_HOLD_S = 2;
function clipMarks(c) {
  const v = $('#alclip'), cv = $('#alclipov'), marks = c?.marks || [];
  if (!v || !cv || !marks.length) return;
  let raf = 0;
  const paint = () => {
    const t = v.currentTime; let m = null;
    for (const x of marks) { if (x.s > t + 0.05) break; m = x; }
    drawBoxes(cv, m && t - m.s <= MARK_HOLD_S ? m.objects : [], v.videoWidth || 16, v.videoHeight || 9);
  };
  const loop = () => { paint(); raf = v.paused || v.ended || !v.isConnected ? 0 : requestAnimationFrame(loop); };
  v.addEventListener('play', () => { if (!raf) loop(); });
  ['loadeddata', 'seeked', 'pause', 'timeupdate'].forEach(e => v.addEventListener(e, paint));
}

// The alert's video clip (server/clips.js): player, recording, or why there is none.
function clipView(c) {
  if (!c) return '';
  if (c.status === 'saved') return `<div class="vid" style="margin-top:10px"><video class="clip" id="alclip" src="${clipUrl(c.file)}" controls preload="metadata" playsinline></video>${c.marks?.length ? '<canvas class="ov" id="alclipov"></canvas>' : ''}</div>
    <div class="row muted small" style="margin-top:4px">Video clip · ${c.seconds} s<span class="sp"></span><a href="${clipUrl(c.file)}" download>${ic('download', 'sm')} Download</a></div>`;
  if (c.status === 'recording') return '<div class="note info" style="margin-top:10px"><span class="spin"></span> Recording the video clip…</div>';
  return `<div class="muted small" style="margin-top:8px">No video clip${c.error ? `: ${esc(c.error)}` : ''}</div>`;
}

const cur = () => list.find(x => x.id === AF.sel);
const replace = a => {
  const i = list.findIndex(x => x.id === a.id); if (i < 0) return; list[i] = a;
  const btn = document.querySelector(`.aitem[data-id="${a.id}"]`); if (btn) btn.outerHTML = alertItem(a, a.id === AF.sel);
  if (a.id === AF.sel) detail();
};
async function countOpen() { const r = await api('/alerts?status=open&limit=1'); S.counts.openAlerts = r.total; drawBell(); drawNav(); }

onAct('alert-open', t => { if (location.hash.startsWith('#alerts')) { AF.sel = t.dataset.id; document.querySelectorAll('.aitem.on').forEach(x => x.classList.remove('on')); t.classList.add('on'); detail(); } else location.hash = '#alerts/' + t.dataset.id; });
onAct('al-status', t => { AF.status = t.dataset.v; history.replaceState(null, '', '#alerts'); window.dispatchEvent(new Event('hashchange')); });
onChange('al-f', t => { AF[t.dataset.k] = t.value; history.replaceState(null, '', '#alerts'); window.dispatchEvent(new Event('hashchange')); });
onAct('al-verdict', async t => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { verdict: t.dataset.v } })); countOpen(); });
onAct('al-resolve', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'resolved' } })); countOpen(); });
onAct('al-reopen', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'open' } })); countOpen(); });
onAct('al-del', async () => { if (!confirm('Delete this alert and its record?')) return; await api('/alerts/' + AF.sel, { method: 'DELETE' }); AF.sel = null; countOpen(); window.dispatchEvent(new Event('hashchange')); });
onAct('al-report', async t => {
  t.disabled = true; t.innerHTML = '<span class="spin"></span> Writing report…';
  try { await api(`/alerts/${AF.sel}/report`, { body: {} }); toast('Report created in Case Management'); location.hash = '#cases'; }
  catch (e) { toast(e.message, 'error'); t.disabled = false; t.textContent = 'Generate report'; }
});
onAct('al-copy', t => {
  const a = cur(), cam = camOf(a.camId);
  copyText(t, `${a.title} (${a.severity})\n${siteOf(a.siteId)?.name || ''}, ${cam?.name || ''}\n${fmt(a.time)}\n${a.summary}`);
});
onForm('al-comment', async fd => replace(await api(`/alerts/${AF.sel}/comments`, { body: { text: fd.get('text') } })));
