// The alert list: filterable list; an alert's detail (AI snapshot, boxes, video clip, verdict, On it, evidence,
// cases, report, the people face recognition saw around it, comments and activity) opens in a popup over it. "To
// check" lists the checks: quiet alerts the AI was less sure of than the rule's minimum (server analyzer.js TO_CHECK_MIN).
// Two pages show it (alertList): Alerts holds the open alerts; Playback holds every decided one (resolved, with or
// without a Not suspicious / Suspicious mark) of the chosen period, newest on top, or every decided one kept as
// evidence ("Kept as evidence"). Resolving or marking an alert moves it to Playback, Reopen moves it back. The server
// deletes an alert after S.alertDays days, unless it is kept as evidence (marked Suspicious, kept by hand, or in a
// case: server alerts.js heldAlerts).
import { $, esc, ic, S, api, camOf, siteOf, alertItem, sevPill, frameUrl, clipView, clipMarks, fmt, ago, fmtT, drawBoxes, alertMarks, onAct, onChange, onForm, toast, modal, closeModal, camOptions, cap, copyText, can, keptAlert, aiTroubleNote } from '../core.js';
import { setTop, drawBell, drawNav, setSite, refresh } from '../app.js';
import { faceCard } from './faces.js';

// Each page keeps its own filters and selection (sel: the alert opened last, marked in the list); AF is the one on screen. days: Playback's period, the last 7 days
// until another is chosen; its longest is everything the server keeps; KEPT: the decided alerts kept as evidence, of any age.
const filters = page => ({ page, severity: 'all', ruleId: 'all', camId: 'all', days: 7, sel: null });
const VIEWS = { alerts: filters('alerts'), playback: filters('playback') };
let AF = VIEWS.alerts, list = [];
const decided = () => AF.page === 'playback';
const pageOf = a => a.status === 'resolved' ? 'playback' : 'alerts';
const KEPT = 'kept', keptView = () => decided() && AF.days === KEPT;
// Does an alert belong to the list on screen (its page, and in "Kept as evidence" only while it is kept)?
const belongs = a => pageOf(a) === AF.page && (!keptView() || keptAlert(a));
const periods = () => [[1, 'Last 24 hours'], [7, 'Last 7 days'], [14, 'Last 14 days'], [S.alertDays, `Last ${S.alertDays} days`], [KEPT, 'Kept as evidence']];
const EMPTY = () => `<div class="card empty">${keptView() ? `No decided alert is kept as evidence. An alert marked Suspicious, kept with Keep as evidence, or added to a case stays here with its snapshot and video past the usual ${S.alertDays} days, until it is released.`
  : decided() ? `No decided alerts of this period match these filters. An alert that is resolved or marked Not suspicious or Suspicious in <a href="#alerts">Alerts</a> moves here and is kept ${S.alertDays} days.` : 'No open alerts match these filters.'}</div>`;

export default { title: 'Alerts', render: (view, [id]) => alertList(view, id, 'alerts') };

export async function alertList(view, id, page) {
  AF = VIEWS[page];
  if (id) AF.sel = id;
  setTop(decided() ? { title: 'Playback' } : { title: 'Alerts', actions: `<a class="btn" href="#rules">${ic('rules', 'sm')} Manage rules</a>` });
  const q = new URLSearchParams({ siteId: S.site, status: decided() ? 'resolved' : 'open', severity: AF.severity, ruleId: AF.ruleId, camId: AF.camId, limit: 300 });
  if (keptView()) q.set('kept', '1'); else if (decided()) q.set('since', Date.now() - AF.days * 864e5);
  const r = await api('/alerts?' + q); list = r.items;
  // A link to an alert of another site (siteId= : every site) opens that site; one to an alert the other page holds
  // (resolved: Playback, open: Alerts) opens it there; one to a decided alert older than the period shown joins the list.
  if (id && !list.find(a => a.id === id)) {
    const all = await api('/alerts?siteId=&limit=2000&status=all'); const a = all.items.find(x => x.id === id);
    if (a && a.siteId !== S.site) { setSite(a.siteId); return; }
    if (a && pageOf(a) !== page) { location.replace(`#${pageOf(a)}/${a.id}`); return; }
    if (a) list.unshift(a);
  }
  if (!list.find(a => a.id === AF.sel)) AF.sel = null;
  view.innerHTML = `${decided() ? '' : aiTroubleNote()}<div class="toolbar">
      <span class="pill accent" id="alcount">${r.total} alerts</span>
    ${decided() ? `<select data-chg="al-f" data-k="days" aria-label="Period">${periods().map(([d, l]) => `<option value="${d}" ${String(AF.days) === String(d) ? 'selected' : ''}>${l}</option>`).join('')}</select>` : ''}
      <select data-chg="al-f" data-k="ruleId" aria-label="Type"><option value="all">All types</option>${S.rules.map(x => `<option value="${x.id}" ${AF.ruleId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="plate" ${AF.ruleId === 'plate' ? 'selected' : ''}>Watchlist plate</option><option value="face" ${AF.ruleId === 'face' ? 'selected' : ''}>Watchlist face</option><option value="check" ${AF.ruleId === 'check' ? 'selected' : ''}>To check</option></select>
      <select data-chg="al-f" data-k="camId" aria-label="Camera"><option value="all">All cameras</option>${camOptions(AF.camId)}</select>
      <select data-chg="al-f" data-k="severity" aria-label="Severity">${['all', 'critical', 'warning', 'info'].map(s => `<option value="${s}" ${AF.severity === s ? 'selected' : ''}>${s === 'all' ? 'All severities' : cap(s)}</option>`).join('')}</select>
      <span class="sp"></span>${!decided() && list.length ?'<button class="btn sm" data-act="resolve-all">Resolve all</button>' : ''}</div>
    <div class="alist" id="alist">${list.map(a => alertItem(a, a.id === AF.sel)).join('') || EMPTY()}</div>`;
  // A link's alert opens in the popup; the link then names the page alone, so drawing the page again (refresh) does
  // not open the popup a second time.
  if (id && AF.sel === id) { openPop(); history.replaceState(null, '', '#' + page); }
  // A new alert joins the list when the list is the open alerts' and the alert passes the filters on screen.
  const onNew = e => {
    const a = e.detail, box = $('#alist');
    if (decided() || a.siteId !== S.site || !matches(a) || !box || list.some(x => x.id === a.id)) return;
    if (!list.length) box.innerHTML = ''; // the "no open alerts" card
    list.unshift(a);
    box.insertAdjacentHTML('afterbegin', alertItem(a)); counted(1);
  };
  // A clip finishing (clips.js) or another console changing the alert.
  const onUpdate = e => replace(e.detail);
  window.addEventListener('dfs:alert', onNew);
  window.addEventListener('dfs:alert-update', onUpdate);
  // Leaving the page (or drawing it again) closes its popup.
  return () => { window.removeEventListener('dfs:alert', onNew); window.removeEventListener('dfs:alert-update', onUpdate); if (popOpen()) closeModal(); };
}

// Does an alert pass the filters on screen (the server's GET /alerts applies the same ones to the list)?
const matches = a => (AF.severity === 'all' || a.severity === AF.severity) && (AF.camId === 'all' || a.camId === AF.camId)
  && (AF.ruleId === 'all' || a.ruleId === AF.ruleId || (['plate', 'face'].includes(AF.ruleId) && a.kind === AF.ruleId) || (AF.ruleId === 'check' && a.check));
// The count over the list, after an alert joined (1) or left (-1) it.
const counted = by => { const n = $('#alcount'); if (n) n.textContent = `${Math.max(0, parseInt(n.textContent, 10) + by)} alerts`; };

// An alert's detail opens in a popup over the list (every screen size), so the list stays where it was scrolled to
// when the popup closes. #adetail is the popup's body: there is none while the popup is closed.
const popOpen = () => !!$('#modalroot #adetail');
function openPop() { if (!cur()) return; modal(cap(AF.page), '<div id="adetail"></div>', { wide: true }); detail(); }

const cur = () => list.find(x => x.id === AF.sel);
// Why an alert is kept as evidence: by whom (its keep) and the cases that hold it (links for who may open cases).
const evidenceText = a => [a.keep && `Kept by ${esc(a.keep.by)}${a.keep.why ? ` (${esc(a.keep.why)})` : ''}, ${ago(a.keep.t)}`,
  ...(a.cases || []).map(c => can('cases.view') ? `In case <a href="#cases">${esc(c.title)}</a>` : `In case ${esc(c.title)}`)].filter(Boolean).join(' · ');
let fullId = null; // the alert whose extended video is playing instead of its alert clip (the clip-full button)
function detail() {
  const a = cur(), el = $('#adetail'); if (!a || !el) return;
  const cam = camOf(a.camId), rule = S.rules.find(r => r.id === a.ruleId);
  el.innerHTML = `<section class="card">
    <div class="hd">${sevPill(a.severity)}<h3>${esc(a.title)}</h3><span class="sp"></span><button class="iconbtn sm" data-act="al-del" title="Delete alert">${ic('trash', 'sm')}</button></div>
    ${a.clip?.status === 'saved' ? clipView(a.clip, a.frame, `${cam?.name || ''} · ${fmtT(a.time)}`, fullId === a.id) // one player: the snapshot is its thumbnail
      : `<div class="vid">${a.frame ? `<img src="${frameUrl(a.frame)}" alt="Alert snapshot" id="alimg">` : ''}<canvas class="ov" id="alov"></canvas><span class="cap">${esc(cam?.name || '')} · ${fmtT(a.time)}</span></div>${clipView(a.clip)}`}
    ${a.closeUp ? `<figure style="margin:10px 0 0"><img src="${frameUrl(a.closeUp.frame)}" alt="Bank note close-up" style="display:block;max-width:100%;border-radius:8px"><figcaption class="muted small">Bank note close-up: the cash area at the camera's full resolution, at the alert's moment (what the AI judged the bank notes on)</figcaption></figure>` : ''}
    <p style="margin:12px 0 4px" ${(a.summary || '').length > 220 ? 'class="clamp" data-act="unclamp" title="Show all"' : ''}><b>AI finding:</b> ${esc(a.summary)}</p>
    ${a.check ? `<div class="note info small" style="margin:10px 0 0"><b>To check:</b> the AI found this less sure than the rule's minimum confidence, so it was sent quietly. Mark it Suspicious or Not suspicious: either answer teaches the AI about this camera.</div>` : ''}
    <dl class="kv"><dt>Severity</dt><dd>${sevPill(a.severity)}${a.review ? ` <span class="pill">Needs review</span> ${esc(a.review)}` : ''}</dd><dt>Status</dt><dd>${esc(cap(a.status))}${a.verdict ? ` · marked ${a.verdict === 'safe' ? 'not suspicious' : 'suspicious'}` : ''}</dd>
      ${a.ack ? `<dt>On it</dt><dd>${esc(a.ack.by)} · ${ago(a.ack.t)}</dd>` : ''}${keptAlert(a) ? `<dt>Evidence</dt><dd>${evidenceText(a)}</dd>` : ''}
      <dt>Camera</dt><dd>${esc(cam?.name || 'Deleted camera')}</dd><dt>Site</dt><dd>${esc(siteOf(a.siteId)?.name || '')}</dd>
      <dt>Rule</dt><dd>${esc(rule?.name || (a.kind === 'plate' ? 'Plate watchlist' : a.kind === 'face' ? 'Face watchlist' : a.title))}</dd><dt>Time</dt><dd>${fmt(a.time)} · ${ago(a.time)}</dd><dt>Confidence</dt><dd class="mono">${Math.round((a.confidence || 0) * 100)}%</dd>
      ${a.objects?.length ? `<dt>Objects</dt><dd>${esc(a.objects.map(o => o.label + (o.attributes ? ` (${o.attributes})` : '')).join('; '))}</dd>` : ''}</dl>
    <div class="verdict" style="margin-bottom:8px"><button data-act="al-verdict" data-v="safe" class="${a.verdict === 'safe' ? 'sel' : ''}">${ic('check', 'sm')} Not suspicious</button><button data-act="al-verdict" data-v="suspicious" class="bad ${a.verdict === 'suspicious' ? 'sel' : ''}">${ic('shield', 'sm')} Suspicious</button></div>
    <div class="row">${a.status === 'open' ? `<button class="btn ${a.ack ? '' : 'primary'}" data-act="al-ack" data-v="${a.ack ? '' : '1'}" title="${a.ack ? 'Say you are no longer handling it' : 'Tell every console that you are handling this alert'}">${ic('user', 'sm')} ${a.ack ? 'Not on it' : 'On it'}</button>` : ''}${a.keep ? '<button class="btn" data-act="al-release" title="Release it: it goes after the usual days unless a case holds it">Release evidence</button>' : `<button class="btn" data-act="al-keep" title="Keep it, its snapshot and video past the usual ${S.alertDays} days">${ic('shield', 'sm')} Keep as evidence</button>`}<button class="btn" data-act="al-case">${ic('cases', 'sm')} Add to case</button>${a.faceId ? `<a class="btn" href="#faces/${a.faceId}">${ic('user', 'sm')} Open face</a>` : ''}<button class="btn" data-act="al-report">${ic('file', 'sm')} Generate report</button><button class="btn" data-act="al-copy">Copy summary</button>${a.status === 'open' ? '<button class="btn" data-act="al-resolve">Resolve</button>' : '<button class="btn" data-act="al-reopen">Reopen</button>'}</div>
    <div id="alcase"></div>${can('watchlist.view') ? '<div id="alfaces"></div>' : ''}
    <h4 style="margin:18px 0 6px">Comments</h4>${a.comments.map(c => `<p style="margin:4px 0"><span class="muted small">${c.user ? `${esc(c.user)} · ` : ''}${ago(c.t)}</span><br>${esc(c.text)}</p>`).join('') || '<p class="muted small" style="margin:0 0 6px">No comments yet.</p>'}
    <form data-form="al-comment" class="row"><input name="text" placeholder="Add a comment" style="flex:1" required aria-label="Comment"><button class="btn">Post</button></form>
    <h4 style="margin:18px 0 6px">Activity</h4>${a.log.map(l => `<div class="muted small">${fmt(l.t)} · ${esc(l.msg)}${l.user ? ` · ${esc(l.user)}` : ''}</div>`).join('')}</section>`;
  const img = $('#alimg');
  if (img) img.onload = () => drawBoxes($('#alov'), alertMarks(a), img.naturalWidth, img.naturalHeight);
  clipMarks(el, a.clip, fullId === a.id);
  facesAround(a);
}

// The people face recognition saw around the alert (server faces.js facesAround: on the site's face cameras, 3
// minutes before and after it), asked for once per alert while its popup is open; each opens their page, and who may
// edit the watchlist can put them on it as a Shoplifter (a critical alert when they are seen again).
const around = new Map(); // alert id -> its people (a promise)
async function facesAround(a) {
  const box = $('#alfaces'); if (!box) return;
  if (!around.has(a.id)) around.set(a.id, api(`/alerts/${a.id}/faces`).then(r => r.items).catch(() => []));
  const items = await around.get(a.id), el = $('#alfaces');
  if (!el || cur()?.id !== a.id || !items.length) return;
  el.innerHTML = `<h4 style="margin:18px 0 6px">People seen around it</h4><p class="muted small" style="margin:0 0 8px">Faces recognized on this site's cameras within 3 minutes of the alert, nearest in time first.</p>
    <div class="sights">${items.map(p => `<div class="sight">${faceCard(p, '#faces/' + p.id)}<small class="muted">Seen ${fmtT(p.at.t)} · ${esc(camOf(p.at.camId)?.name || '')}</small>${can('watchlist.edit') && !p.watch ? `<button class="btn sm" data-act="al-face-watch" data-id="${p.id}">Watchlist as Shoplifter</button>` : ''}</div>`).join('')}</div>`;
}
onAct('al-face-watch', async t => {
  if (!confirm('Put this person on the face watchlist as a Shoplifter? A critical alert is raised whenever face recognition sees them again.')) return;
  await api('/faces/' + t.dataset.id, { method: 'PUT', body: { watch: true, list: 'Shoplifter' } });
  around.delete(AF.sel); toast('On the watchlist as a Shoplifter'); detail();
});

// An alert changed (a verdict, Resolve/Reopen, On it, evidence, a case, a clip finishing, another console). When it
// no longer belongs to the list shown (resolved or marked in Alerts: it is in Playback now; reopened in Playback:
// back in Alerts; released in "Kept as evidence"), it leaves this list and its popup closes.
const replace = a => {
  const i = list.findIndex(x => x.id === a.id); if (i < 0) return;
  const btn = document.querySelector(`.aitem[data-id="${a.id}"]`);
  if (!belongs(a)) {
    list.splice(i, 1); btn?.remove();
    counted(-1);
    if (!list.length) $('#alist').innerHTML = EMPTY();
    if (a.id === AF.sel) { AF.sel = null; if (popOpen()) { closeModal(); toast(pageOf(a) === AF.page ? 'No longer kept as evidence' : `Moved to ${cap(pageOf(a))}`); } }
    return;
  }
  list[i] = a;
  if (btn) btn.outerHTML = alertItem(a, a.id === AF.sel);
  if (a.id === AF.sel) detail();
};
async function countOpen() { const r = await api('/alerts?status=open&limit=1'); S.counts.openAlerts = r.total; drawBell(); drawNav(); }

// An alert of the list on screen opens in the popup; any other one (bell, dashboard) opens on the page that holds it.
onAct('alert-open', t => { if (t.closest('#alist')) { AF.sel = t.dataset.id; document.querySelectorAll('.aitem.on').forEach(x => x.classList.remove('on')); t.classList.add('on'); openPop(); } else location.hash = '#alerts/' + t.dataset.id; });
onAct('clip-full', () => { fullId = fullId === AF.sel ? null : AF.sel; detail(); });
onChange('al-f', t => { AF[t.dataset.k] = t.value; history.replaceState(null, '', '#' + AF.page); window.dispatchEvent(new Event('hashchange')); });
onAct('al-verdict', async t => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { verdict: t.dataset.v } })); countOpen(); });
onAct('al-resolve', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'resolved' } })); countOpen(); });
onAct('al-reopen', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'open' } })); countOpen(); });
onAct('al-del', async () => { if (!confirm(keptAlert(cur()) ? 'This alert is kept as evidence. Delete it and its record anyway (it also leaves its cases)?' : 'Delete this alert and its record?')) return; await api('/alerts/' + AF.sel, { method: 'DELETE' }); AF.sel = null; countOpen(); refresh(); /* the list stays where it was */ });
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
// On it: every console shows who is handling the alert (the server keeps who and when: ack).
onAct('al-ack', async t => replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { ack: !!t.dataset.v } })));
// Evidence: kept by hand (with a reason) or released (alerts.delete: a released alert goes after the usual days).
onAct('al-keep', async () => {
  const why = prompt('Keep this alert as evidence. Why? (optional, e.g. "police report 4471")', ''); if (why === null) return;
  replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { keep: true, why } }));
});
onAct('al-release', async () => {
  const a = cur(); if (!confirm(`Release this alert from evidence? It is then deleted after ${S.alertDays} days${a.cases?.length ? ' once no case holds it' : ''}, with its snapshot and video.`)) return;
  replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { keep: false } }));
});
// Add to case: an open case of the site (cases.edit) or a new investigation (cases.create), in the popup.
onAct('al-case', async () => {
  const box = $('#alcase'); if (!box) return;
  const a = cur(), open = can('cases.edit') && can('cases.view') ? (await api('/cases')).filter(c => c.status === 'open' && !c.alertIds.includes(a.id)) : [];
  if (!open.length && !can('cases.create')) { box.innerHTML = '<p class="muted small">There is no open case to add it to.</p>'; return; }
  box.innerHTML = `<form data-form="al-case" class="row" style="margin-top:10px"><select name="caseId" aria-label="Case" style="flex:1">${open.map(c => `<option value="${c.id}">${esc(c.title)} (${esc(c.type)}, ${c.alertIds.length} alerts)</option>`).join('')}${can('cases.create') ? '<option value="">New investigation…</option>' : ''}</select><input name="title" placeholder="New investigation title" aria-label="New investigation title" style="flex:1" ${open.length ? 'hidden' : ''} value="${esc(a.title)} · ${esc(camOf(a.camId)?.name || '')}"><button class="btn primary">Add</button></form>`;
  const f = box.querySelector('form'); f.caseId.onchange = () => { f.title.hidden = !!f.caseId.value; };
});
onForm('al-case', async fd => {
  const id = fd.get('caseId'), body = id ? { addAlerts: [AF.sel] } : { type: 'investigation', title: fd.get('title'), alertIds: [AF.sel] };
  const c = await api(id ? '/cases/' + id : '/cases', id ? { method: 'PUT', body } : { body });
  toast(`Added to ${c.title}`);
});
// An older alert's long AI finding is shown cut to three lines; a click shows all of it.
onAct('unclamp', t => t.classList.remove('clamp'));
