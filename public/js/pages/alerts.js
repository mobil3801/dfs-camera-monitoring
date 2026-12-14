// The alert list: filterable list + detail with AI snapshot, boxes, video clip, verdict, report, comments and activity.
// Two pages show it (alertList): Alerts holds the open alerts; Playback holds every decided one (resolved, with or
// without a Not suspicious / Suspicious mark) of the chosen period, newest on top. Resolving or marking an alert
// moves it to Playback, Reopen moves it back. The server deletes an alert after S.alertDays days.
import { $, esc, ic, S, api, camOf, siteOf, alertItem, sevPill, frameUrl, clipView, clipMarks, fmt, ago, fmtT, drawBoxes, alertMarks, onAct, onChange, onForm, toast, modal, closeModal, camOptions, cap, copyText } from '../core.js';
import { setTop, drawBell, drawNav, setSite, refresh } from '../app.js';

// Each page keeps its own filters and selection; AF is the one on screen. days: Playback's period, the last 7 days
// until another is chosen; its longest is everything the server keeps.
const filters = page => ({ page, severity: 'all', ruleId: 'all', camId: 'all', days: 7, sel: null });
const VIEWS = { alerts: filters('alerts'), playback: filters('playback') };
let AF = VIEWS.alerts, list = [];
const decided = () => AF.page === 'playback';
const pageOf = a => a.status === 'resolved' ? 'playback' : 'alerts';
const periods = () => [[1, 'Last 24 hours'], [7, 'Last 7 days'], [14, 'Last 14 days'], [S.alertDays, `Last ${S.alertDays} days`]];
const EMPTY = () => `<div class="card empty">${decided() ? `No decided alerts of this period match these filters. An alert that is resolved or marked Not suspicious or Suspicious in <a href="#alerts">Alerts</a> moves here and is kept ${S.alertDays} days.` : 'No open alerts match these filters.'}</div>`;

export default { title: 'Alerts', render: (view, [id]) => alertList(view, id, 'alerts') };

export async function alertList(view, id, page) {
  AF = VIEWS[page];
  if (id) AF.sel = id;
  setTop(decided() ? { title: 'Playback' } : { title: 'Alerts', actions: `<a class="btn" href="#rules">${ic('rules', 'sm')} Manage rules</a>` });
  const q = new URLSearchParams({ siteId: S.site, status: decided() ? 'resolved' : 'open', severity: AF.severity, ruleId: AF.ruleId, camId: AF.camId, limit: 300 });
  if (decided()) q.set('since', Date.now() - AF.days * 864e5);
  const r = await api('/alerts?' + q); list = r.items;
  // A link to an alert of another site (siteId= : every site) opens that site; one to an alert the other page holds
  // (resolved: Playback, open: Alerts) opens it there; one to a decided alert older than the period shown joins the list.
  if (id && !list.find(a => a.id === id)) {
    const all = await api('/alerts?siteId=&limit=2000&status=all'); const a = all.items.find(x => x.id === id);
    if (a && a.siteId !== S.site) { setSite(a.siteId); return; }
    if (a && pageOf(a) !== page) { location.replace(`#${pageOf(a)}/${a.id}`); return; }
    if (a) list.unshift(a);
  }
  if (!list.find(a => a.id === AF.sel)) AF.sel = list[0]?.id || null;
  view.innerHTML = `<div class="toolbar">
      <span class="pill accent" id="alcount">${r.total} alerts</span>
    ${decided() ? `<select data-chg="al-f" data-k="days" aria-label="Period">${periods().map(([d, l]) => `<option value="${d}" ${+AF.days === d ? 'selected' : ''}>${l}</option>`).join('')}</select>` : ''}
      <select data-chg="al-f" data-k="ruleId" aria-label="Type"><option value="all">All types</option>${S.rules.map(x => `<option value="${x.id}" ${AF.ruleId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="plate" ${AF.ruleId === 'plate' ? 'selected' : ''}>Watchlist plate</option><option value="face" ${AF.ruleId === 'face' ? 'selected' : ''}>Watchlist face</option></select>
      <select data-chg="al-f" data-k="camId" aria-label="Camera"><option value="all">All cameras</option>${camOptions(AF.camId)}</select>
      <select data-chg="al-f" data-k="severity" aria-label="Severity">${['all', 'critical', 'warning', 'info'].map(s => `<option value="${s}" ${AF.severity === s ? 'selected' : ''}>${s === 'all' ? 'All severities' : cap(s)}</option>`).join('')}</select>
      <span class="sp"></span>${!decided() && list.length ?'<button class="btn sm" data-act="resolve-all">Resolve all</button>' : ''}</div>
    <div class="split"><div class="alist" id="alist">${list.map(a => alertItem(a, a.id === AF.sel)).join('') || EMPTY()}</div><div id="adetail"></div></div>`;
  pop = popup();
  if (pop) {
    // The detail is the popup's, not the page's. A link's alert opens in it; the link then names the page alone, so
    // drawing the page again (refresh) does not open the popup a second time.
    $('#adetail').remove();
    if (id && AF.sel === id) { openPop(); history.replaceState(null, '', '#' + page); }
  } else detail();
  // The layout changed between one column and two (a phone turned, a window resized): draw the page for the new one.
  const onResize = () => { if (popup() !== pop) { window.removeEventListener('resize', onResize); refresh(); } };
  // A new alert joins the list when the list is the open alerts' and the alert passes the filters on screen.
  const onNew = e => {
    const a = e.detail, box = $('#alist');
    if (decided() || a.siteId !== S.site || !matches(a) || !box || list.some(x => x.id === a.id)) return;
    if (!list.length) box.innerHTML = ''; // the "no open alerts" card
    list.unshift(a); if (!AF.sel) AF.sel = a.id;
    box.insertAdjacentHTML('afterbegin', alertItem(a, a.id === AF.sel)); counted(1);
    if (a.id === AF.sel) detail();
  };
  // A clip finishing (clips.js) or another console changing the alert.
  const onUpdate = e => replace(e.detail);
  window.addEventListener('dfs:alert', onNew);
  window.addEventListener('dfs:alert-update', onUpdate);
  window.addEventListener('resize', onResize);
  // Leaving the page (or drawing it again) closes its popup.
  return () => { window.removeEventListener('dfs:alert', onNew); window.removeEventListener('dfs:alert-update', onUpdate); window.removeEventListener('resize', onResize); if (popOpen()) closeModal(); };
}

// Does an alert pass the filters on screen (the server's GET /alerts applies the same ones to the list)?
const matches = a => (AF.severity === 'all' || a.severity === AF.severity) && (AF.camId === 'all' || a.camId === AF.camId)
  && (AF.ruleId === 'all' || a.ruleId === AF.ruleId || (['plate', 'face'].includes(AF.ruleId) && a.kind === AF.ruleId));
// The count over the list, after an alert joined (1) or left (-1) it.
const counted = by => { const n = $('#alcount'); if (n) n.textContent = `${Math.max(0, parseInt(n.textContent, 10) + by)} alerts`; };

// One column (a phone; the width is app.css's, read from the layout it gives .split): the detail would be under the
// whole list, so it opens in a popup over the list, which stays where it was scrolled to when the popup closes.
// pop: the page on screen was drawn that way, so it has no detail of its own; #adetail is the popup's body while the
// popup is open.
let pop = false;
const popup = () => { const s = $('#alist')?.parentElement; return !!s && getComputedStyle(s).gridTemplateColumns.trim().split(/\s+/).length < 2; };
const popOpen = () => !!$('#modalroot #adetail');
function openPop() { if (!cur()) return; modal(cap(AF.page), '<div id="adetail"></div>', { wide: true }); detail(); }

let fullId = null; // the alert whose extended video is playing instead of its alert clip (the clip-full button)
function detail() {
  const a = list.find(x => x.id === AF.sel), el = $('#adetail'); if (!el) return;
  if (!a) { el.innerHTML = '<div class="card empty">Select an alert to see its snapshot.</div>'; return; }
  const cam = camOf(a.camId), rule = S.rules.find(r => r.id === a.ruleId);
  el.innerHTML = `<section class="card">
    <div class="hd">${sevPill(a.severity)}<h3>${esc(a.title)}</h3><span class="sp"></span><button class="iconbtn sm" data-act="al-del" title="Delete alert">${ic('trash', 'sm')}</button></div>
    ${a.clip?.status === 'saved' ? clipView(a.clip, a.frame, `${cam?.name || ''} · ${fmtT(a.time)}`, fullId === a.id) // one player: the snapshot is its thumbnail
      : `<div class="vid">${a.frame ? `<img src="${frameUrl(a.frame)}" alt="Alert snapshot" id="alimg">` : ''}<canvas class="ov" id="alov"></canvas><span class="cap">${esc(cam?.name || '')} · ${fmtT(a.time)}</span></div>${clipView(a.clip)}`}
    <p style="margin:12px 0 4px" ${(a.summary || '').length > 220 ? 'class="clamp" data-act="unclamp" title="Show all"' : ''}><b>AI finding:</b> ${esc(a.summary)}</p>
    <dl class="kv"><dt>Severity</dt><dd>${sevPill(a.severity)}${a.review ? ` <span class="pill">Needs review</span> ${esc(a.review)}` : ''}</dd><dt>Status</dt><dd>${esc(cap(a.status))}${a.verdict ? ` · marked ${a.verdict === 'safe' ? 'not suspicious' : 'suspicious'}` : ''}</dd>
      <dt>Camera</dt><dd>${esc(cam?.name || 'Deleted camera')}</dd><dt>Site</dt><dd>${esc(siteOf(a.siteId)?.name || '')}</dd>
      <dt>Rule</dt><dd>${esc(rule?.name || (a.kind === 'plate' ? 'Plate watchlist' : a.kind === 'face' ? 'Face watchlist' : a.title))}</dd><dt>Time</dt><dd>${fmt(a.time)} · ${ago(a.time)}</dd><dt>Confidence</dt><dd class="mono">${Math.round((a.confidence || 0) * 100)}%</dd>
      ${a.objects?.length ? `<dt>Objects</dt><dd>${esc(a.objects.map(o => o.label + (o.attributes ? ` (${o.attributes})` : '')).join('; '))}</dd>` : ''}</dl>
    <div class="verdict" style="margin-bottom:8px"><button data-act="al-verdict" data-v="safe" class="${a.verdict === 'safe' ? 'sel' : ''}">${ic('check', 'sm')} Not suspicious</button><button data-act="al-verdict" data-v="suspicious" class="bad ${a.verdict === 'suspicious' ? 'sel' : ''}">${ic('shield', 'sm')} Suspicious</button></div>
    <div class="row">${a.faceId ? `<a class="btn" href="#faces/${a.faceId}">${ic('user', 'sm')} Open face</a>` : ''}<button class="btn" data-act="al-report">${ic('file', 'sm')} Generate report</button><button class="btn" data-act="al-copy">Copy summary</button>${a.status === 'open' ? '<button class="btn" data-act="al-resolve">Resolve</button>' : '<button class="btn" data-act="al-reopen">Reopen</button>'}</div>
    <h4 style="margin:18px 0 6px">Comments</h4>${a.comments.map(c => `<p style="margin:4px 0"><span class="muted small">${ago(c.t)}</span><br>${esc(c.text)}</p>`).join('') || '<p class="muted small" style="margin:0 0 6px">No comments yet.</p>'}
    <form data-form="al-comment" class="row"><input name="text" placeholder="Add a comment" style="flex:1" required aria-label="Comment"><button class="btn">Post</button></form>
    <h4 style="margin:18px 0 6px">Activity</h4>${a.log.map(l => `<div class="muted small">${fmt(l.t)} · ${esc(l.msg)}</div>`).join('')}</section>`;
  const img = $('#alimg');
  if (img) img.onload = () => drawBoxes($('#alov'), alertMarks(a), img.naturalWidth, img.naturalHeight);
  clipMarks(el, a.clip, fullId === a.id);
}

const cur = () => list.find(x => x.id === AF.sel);
// An alert changed (a verdict, Resolve/Reopen, a clip finishing, another console). When it no longer belongs to the
// list shown (resolved or marked in Alerts: it is in Playback now; reopened in Playback: back in Alerts), it leaves
// this list and the next alert opens (on one column its popup closes instead).
const replace = a => {
  const i = list.findIndex(x => x.id === a.id); if (i < 0) return;
  const btn = document.querySelector(`.aitem[data-id="${a.id}"]`);
  if (pageOf(a) !== AF.page) {
    list.splice(i, 1); btn?.remove();
    counted(-1);
    if (!list.length) $('#alist').innerHTML = EMPTY();
    if (a.id === AF.sel) {
      const shown = !!$('#adetail'); // not while the popup of one column is closed
      AF.sel = (list[i] || list[i - 1])?.id || null;
      document.querySelector(`.aitem[data-id="${AF.sel}"]`)?.classList.add('on');
      if (popOpen()) closeModal(); else detail();
      if (shown) toast(`Moved to ${cap(pageOf(a))}`);
    }
    return;
  }
  list[i] = a;
  if (btn) btn.outerHTML = alertItem(a, a.id === AF.sel);
  if (a.id === AF.sel) detail();
};
async function countOpen() { const r = await api('/alerts?status=open&limit=1'); S.counts.openAlerts = r.total; drawBell(); drawNav(); }

// An alert of the list on screen opens beside it; any other one (bell, dashboard) opens on the page that holds it.
onAct('alert-open', t => { if (t.closest('#alist')) { AF.sel = t.dataset.id; document.querySelectorAll('.aitem.on').forEach(x => x.classList.remove('on')); t.classList.add('on'); if (pop) openPop(); else detail(); } else location.hash = '#alerts/' + t.dataset.id; });
onAct('clip-full', () => { fullId = fullId === AF.sel ? null : AF.sel; detail(); });
onChange('al-f', t => { AF[t.dataset.k] = t.value; history.replaceState(null, '', '#' + AF.page); window.dispatchEvent(new Event('hashchange')); });
onAct('al-verdict', async t => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { verdict: t.dataset.v } })); countOpen(); });
onAct('al-resolve', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'resolved' } })); countOpen(); });
onAct('al-reopen', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'open' } })); countOpen(); });
onAct('al-del', async () => { if (!confirm('Delete this alert and its record?')) return; await api('/alerts/' + AF.sel, { method: 'DELETE' }); AF.sel = null; countOpen(); if (pop) refresh(); /* the list stays where it was */ else window.dispatchEvent(new Event('hashchange')); });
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
// An older alert's long AI finding is shown cut to three lines; a click shows all of it.
onAct('unclamp', t => t.classList.remove('clamp'));
