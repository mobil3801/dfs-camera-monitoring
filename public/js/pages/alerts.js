// The alert list: filterable list; an alert's detail (AI snapshot, boxes, video clip, verdict, On it, evidence,
// cases, report, the people face recognition saw around it, comments and activity) opens in a popup over it. "To
// check" lists the checks: quiet alerts the server's own detectors did not bear out (server analyzer.js checkDue).
// Two pages show it (alertList): Alerts holds the open alerts; Playback holds every decided one (resolved, with or
// without a Not suspicious / Suspicious mark) of the chosen period, newest on top, or every decided one kept as
// evidence ("Kept as evidence"). Resolving or marking an alert moves it to Playback, Reopen moves it back. The server
// deletes an alert after S.alertDays days, unless it is kept as evidence (marked Suspicious, kept by hand, or in a
// case: server alerts.js heldAlerts). Each row has a tick box (alerts.edit or alerts.delete): the ticked alerts are
// marked Not suspicious or Suspicious together, or deleted together, from the bar over the list; a row's own delete
// button and the batch's Delete are for who may delete alerts (alerts.delete: administrators).
import { $, esc, ic, S, api, camOf, siteOf, siteCam, alertItem, sevPill, frameUrl, clipView, clipMarks, fmt, ago, fmtT, drawBoxes, alertMarks, onAct, onChange, onForm, toast, confirmBox, promptBox, modal, closeModal, camOptions, cap, copyText, can, keptAlert, aiTroubleNote } from '../core.js';
import { setTop, setSite, refresh, countOpen } from '../app.js';
import { faceCard, markAs } from './faces.js';

// Each page keeps its own filters and selection (sel: the alert opened last, marked in the list; picked: the ids ticked for a batch); AF is the one on screen. days: Playback's period, the last 7 days
// until another is chosen; its longest is everything the server keeps; KEPT: the decided alerts kept as evidence, of any age.
const filters = page => ({ page, severity: 'all', ruleId: 'all', camId: 'all', days: 7, sel: null, picked: new Set() });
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

// A row of the list: the alert's tick box (for who may mark or delete), the alert, its delete button (alerts.delete).
const picks = () => can('alerts.edit', 'alerts.delete');
const row = a => `<div class="arow" data-id="${a.id}">${picks() ? `<input type="checkbox" data-chg="al-pick" value="${a.id}" aria-label="Select this alert" ${AF.picked.has(a.id) ? 'checked' : ''}>` : ''}${alertItem(a, a.id === AF.sel)}<button class="iconbtn sm" data-act="al-del" title="Delete alert" aria-label="Delete alert">${ic('trash', 'sm')}</button></div>`;
// The bar over the list while alerts are ticked: how many, and what is done to all of them; Select all follows it.
function drawBatch() {
  const bar = $('#albatch'), n = AF.picked.size; if (!bar) return;
  bar.hidden = !n;
  bar.innerHTML = n ? `<b>${n} selected</b><button class="btn sm" data-act="al-batch-verdict" data-v="safe">${ic('check', 'sm')} Not suspicious</button><button class="btn sm danger" data-act="al-batch-verdict" data-v="suspicious">${ic('shield', 'sm')} Suspicious</button><span class="sp"></span><button class="btn sm" data-act="al-batch-del">${ic('trash', 'sm')} Delete</button><button class="btn sm ghost" data-act="al-pick-none">Clear</button>` : '';
  const all = $('#alall'); if (all) { all.checked = n > 0 && n === list.length; all.indeterminate = n > 0 && n < list.length; }
}
const pickAll = on => { AF.picked = new Set(on ? list.map(a => a.id) : []); document.querySelectorAll('#alist .arow input').forEach(x => { x.checked = on; }); drawBatch(); };
const plural = n => `${n} alert${n === 1 ? '' : 's'}`;

export default { title: 'Alerts', render: (view, [id]) => alertList(view, id, 'alerts') };

export async function alertList(view, id, page) {
  AF = VIEWS[page];
  if (id) AF.sel = id;
  // The filters stay while the page is away; a camera or a rule of another site (the site was switched) is no filter here.
  AF.camId = siteCam(AF.camId);
  if (!['all', 'plate', 'face', 'check'].includes(AF.ruleId) && !S.rules.some(x => x.id === AF.ruleId)) AF.ruleId = 'all';
  setTop(decided() ? { title: 'Playback' } : { title: 'Alerts', actions: `<a class="btn" href="#rules">${ic('rules', 'sm')} Manage rules</a>` });
  const q = new URLSearchParams({ siteId: S.site, status: decided() ? 'resolved' : 'open', severity: AF.severity, ruleId: AF.ruleId, camId: AF.camId, limit: 300 });
  if (keptView()) q.set('kept', '1'); else if (decided()) q.set('since', Date.now() - AF.days * 864e5);
  const r = await api('/alerts?' + q); list = r.items;
  // A link to an alert of another site (siteId= : every site) opens that site; one to an alert the other page holds
  // (resolved: Playback, open: Alerts) opens it there; one to a decided alert older than the period shown joins the list.
  if (id && !list.find(a => a.id === id)) {
    const a = (await api('/alerts?siteId=&status=all&id=' + encodeURIComponent(id))).items[0];
    if (a && a.siteId !== S.site) { setSite(a.siteId); return; }
    if (a && pageOf(a) !== page) { location.replace(`#${pageOf(a)}/${a.id}`); return; }
    if (a) list.unshift(a);
  }
  if (!list.find(a => a.id === AF.sel)) AF.sel = null;
  AF.picked = new Set(list.filter(a => AF.picked.has(a.id)).map(a => a.id)); // what is ticked and still listed
  view.innerHTML = `${decided() ? '' : aiTroubleNote()}<div class="toolbar">
      <span class="pill accent" id="alcount">${r.total} alerts</span>${picks() && list.length ? '<label class="pickall"><input type="checkbox" data-chg="al-pick-all" id="alall"> Select all</label>' : ''}
    ${decided() ? `<select data-chg="al-f" data-k="days" aria-label="Period">${periods().map(([d, l]) => `<option value="${d}" ${String(AF.days) === String(d) ? 'selected' : ''}>${l}</option>`).join('')}</select>` : ''}
      <select data-chg="al-f" data-k="ruleId" aria-label="Type"><option value="all">All types</option>${S.rules.map(x => `<option value="${x.id}" ${AF.ruleId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="plate" ${AF.ruleId === 'plate' ? 'selected' : ''}>Watchlist plate</option><option value="face" ${AF.ruleId === 'face' ? 'selected' : ''}>Watchlist face</option><option value="check" ${AF.ruleId === 'check' ? 'selected' : ''}>To check</option></select>
      <select data-chg="al-f" data-k="camId" aria-label="Camera"><option value="all">All cameras</option>${camOptions(AF.camId)}</select>
      <select data-chg="al-f" data-k="severity" aria-label="Severity">${['all', 'critical', 'warning', 'info'].map(s => `<option value="${s}" ${AF.severity === s ? 'selected' : ''}>${s === 'all' ? 'All severities' : cap(s)}</option>`).join('')}</select>
      <span class="sp"></span>${!decided() && list.length ? `<button class="btn sm" data-act="resolve-all" data-n="${r.total}" data-severity="${AF.severity}" data-rule="${esc(AF.ruleId)}" data-cam="${esc(AF.camId)}">Resolve all</button>` : ''}</div>
    <div class="batchbar" id="albatch" hidden></div>
    <div class="alist" id="alist">${list.map(row).join('') || EMPTY()}</div>`;
  drawBatch();
  // A link's alert opens in the popup; the link then names the page alone, so drawing the page again (refresh) does
  // not open the popup a second time.
  if (id && AF.sel === id) { openPop(); history.replaceState(null, '', '#' + page); }
  // A new alert joins the list when the list is the open alerts' and the alert passes the filters on screen.
  const onNew = e => {
    const a = e.detail, box = $('#alist');
    if (decided() || a.siteId !== S.site || !matches(a) || !box || list.some(x => x.id === a.id)) return;
    if (!list.length) box.innerHTML = ''; // the "no open alerts" card
    list.unshift(a);
    box.insertAdjacentHTML('afterbegin', row(a)); counted(1); drawBatch();
  };
  // A clip finishing (clips.js) or another console changing the alert.
  const onUpdate = e => replace(e.detail, true);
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
const COMMENT = 'form[data-form="al-comment"] input';
// The open alert changed without this console doing it (a clip finishing, another console): its popup is drawn again
// once its clip is not playing, as a player that is drawn again starts over.
let waits = null; // the playing clip a drawing waits for
function redraw() {
  const v = $('#adetail video.clip');
  if (v && !v.paused && !v.ended) { if (waits !== v) { waits = v; v.addEventListener('pause', () => { waits = null; redraw(); }, { once: true }); } return; }
  detail();
}
function detail() {
  const a = cur(), el = $('#adetail'); if (!a || !el) return;
  const cam = camOf(a.camId), rule = S.rules.find(r => r.id === a.ruleId);
  // Drawn again under someone at work in it (the alert changed): the comment being typed and the Add to case form stay.
  const note = el.querySelector(COMMENT), typed = note?.value || '', typing = !!note && document.activeElement === note, caseForm = el.querySelector('#alcase')?.firstElementChild;
  el.innerHTML = `<section class="card">
    <div class="hd">${sevPill(a.severity)}<h3>${esc(a.title)}</h3><span class="sp"></span><button class="iconbtn sm" data-act="al-del" title="Delete alert">${ic('trash', 'sm')}</button></div>
    ${a.clip?.status === 'saved' ? clipView(a.clip, a.frame, `${cam?.name || ''} · ${fmtT(a.time)}`, fullId === a.id) // one player: the snapshot is its thumbnail
      : `<div class="vid">${a.frame ? `<img src="${frameUrl(a.frame)}" alt="Alert snapshot" id="alimg">` : ''}<canvas class="ov" id="alov"></canvas><span class="cap">${esc(cam?.name || '')} · ${fmtT(a.time)}</span></div>${clipView(a.clip)}`}
    ${a.closeUp ? `<figure style="margin:10px 0 0"><img src="${frameUrl(a.closeUp.frame)}" alt="Bank note close-up" style="display:block;max-width:100%;border-radius:8px"><figcaption class="muted small">Bank note close-up: the cash area at the camera's full resolution, at the alert's moment (what the AI judged the bank notes on)</figcaption></figure>` : ''}
    ${a.track ? `<figure style="margin:10px 0 0"><img src="${frameUrl(a.track.frame)}" alt="Person track" style="display:block;max-width:100%;border-radius:8px"><figcaption class="muted small">Person ${esc(a.track.who)}'s track: ${a.track.frames} moments of the ${a.track.seconds} seconds up to the alert, oldest first, each cut around that person (what the AI judged the sequence on)</figcaption></figure>` : ''}
    <p style="margin:12px 0 4px" ${(a.summary || '').length > 220 ? 'class="clamp" data-act="unclamp" title="Show all"' : ''}><b>${a.local ? 'Detected on the server' : a.kind === 'plate' ? "Read by the server's plate reader" : 'AI finding'}:</b> ${esc(a.summary)}</p>
    ${a.local ? '<div class="note info small" style="margin:10px 0 0">This server decided this rule by itself, from what its own person and object detectors measured, with no AI call (<a href="#rules">Alerts → Manage Alerts</a> says how each rule is decided). The confidence is the detector\'s own score of what it saw.</div>' : ''}
    ${a.check ? `<div class="note info small" style="margin:10px 0 0"><b>To check:</b> ${a.unseen === 'cash' ? "the AI reported cash moving here, but the server's own bank note model saw no bank notes on this camera, in the picture or in the minute before, so it was sent quietly" : a.unseen === 'item' ? "a theft alert needs an item that was seen being taken from a shelf, a rack or a cooler, and the AI or the server's own item tracker did not see that here, so it was sent quietly" : a.unseen ? "the AI reported a person here, but the server's own person detector found none in the picture, so it was sent quietly" : "an earlier version sent a match below the rule's minimum confidence quietly (none is sent below it now)"}. Mark it Suspicious or Not suspicious: either answer teaches the AI about this camera.</div>` : ''}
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
  if (typed) el.querySelector(COMMENT).value = typed;
  if (typing) el.querySelector(COMMENT).focus();
  if (caseForm) el.querySelector('#alcase').append(caseForm);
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
    <div class="sights">${items.map(p => `<div class="sight">${faceCard(p, '#faces/' + p.id, p.at)}${can('watchlist.edit') && !p.watch ? `<button class="btn sm" data-act="al-face-watch" data-id="${p.id}">Watchlist as Shoplifter</button>` : ''}</div>`).join('')}</div>`;
}
onAct('al-face-watch', async t => {
  if (!await confirmBox('Put this person on the face watchlist as a Shoplifter? A critical alert is raised whenever face recognition sees them again.', { ok: 'Add to watchlist' })) return;
  await markAs(t.dataset.id, 'Shoplifter');
  around.delete(AF.sel); toast('On the watchlist as a Shoplifter'); detail();
});

// An alert changed (a verdict, Resolve/Reopen, On it, evidence, a case, a clip finishing, another console). When it
// no longer belongs to the list shown (resolved or marked in Alerts: it is in Playback now; reopened in Playback:
// back in Alerts; released in "Kept as evidence"), it leaves this list and its popup closes.
// quiet: not this console's own doing (redraw).
const replace = (a, quiet = false) => {
  const i = list.findIndex(x => x.id === a.id); if (i < 0) return;
  const btn = document.querySelector(`#alist .aitem[data-id="${a.id}"]`);
  if (!belongs(a)) {
    list.splice(i, 1); btn?.closest('.arow').remove(); AF.picked.delete(a.id); drawBatch();
    counted(-1);
    if (!list.length) $('#alist').innerHTML = EMPTY();
    if (a.id === AF.sel) { AF.sel = null; if (popOpen()) { closeModal(); toast(pageOf(a) === AF.page ? 'No longer kept as evidence' : `Moved to ${cap(pageOf(a))}`); } }
    return;
  }
  list[i] = a;
  if (btn) btn.outerHTML = alertItem(a, a.id === AF.sel);
  if (a.id === AF.sel) (quiet ? redraw : detail)();
};

// An alert of the list on screen opens in the popup; any other one (bell, dashboard) opens on the page that holds it.
onAct('alert-open', t => { if (t.closest('#alist')) { AF.sel = t.dataset.id; document.querySelectorAll('.aitem.on').forEach(x => x.classList.remove('on')); t.classList.add('on'); openPop(); } else location.hash = '#alerts/' + t.dataset.id; });
onAct('clip-full', () => { fullId = fullId === AF.sel ? null : AF.sel; detail(); });
onChange('al-f', t => { AF[t.dataset.k] = t.value; history.replaceState(null, '', '#' + AF.page); window.dispatchEvent(new Event('hashchange')); });
onAct('al-verdict', async t => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { verdict: t.dataset.v } })); countOpen(); });
onAct('al-resolve', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'resolved' } })); countOpen(); });
onAct('al-reopen', async () => { replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { status: 'open' } })); countOpen(); });
// Delete: a row's own button (its alert) or the popup's (the open alert).
onAct('al-del', async t => {
  const id = t.closest('.arow')?.dataset.id || AF.sel, a = list.find(x => x.id === id);
  if (!a || !await confirmBox(keptAlert(a) ? 'This alert is kept as evidence. Delete it and its record anyway (it also leaves its cases)?' : 'Delete this alert and its record?', { title: 'Delete this alert?', ok: 'Delete', danger: true })) return;
  await api('/alerts/' + id, { method: 'DELETE' }); if (AF.sel === id) AF.sel = null;
  countOpen(); refresh(); /* the list stays where it was */
});
// The ticked alerts: marked together (each as its own verdict button does) or deleted together.
onChange('al-pick', t => { if (t.checked) AF.picked.add(t.value); else AF.picked.delete(t.value); drawBatch(); });
onChange('al-pick-all', t => pickAll(t.checked));
onAct('al-pick-none', () => pickAll(false));
onAct('al-batch-verdict', async t => {
  const ids = [...AF.picked], sus = t.dataset.v === 'suspicious', name = sus ? 'Suspicious' : 'Not suspicious';
  if (!ids.length || !await confirmBox(`Mark ${plural(ids.length)} ${name}?${sus ? ' They are kept as evidence.' : ''}${decided() ? '' : ' They move to Playback.'}`, { ok: 'Mark' })) return;
  const r = await api('/alerts/mark', { body: { ids, verdict: t.dataset.v } });
  AF.picked.clear(); toast(`${plural(r.marked)} marked ${name}`); countOpen(); refresh();
});
onAct('al-batch-del', async () => {
  const picked = list.filter(a => AF.picked.has(a.id)), kept = picked.filter(keptAlert).length;
  if (!picked.length || !await confirmBox(`Delete ${plural(picked.length)} and their records?${kept ? ` ${kept} of them ${kept === 1 ? 'is' : 'are'} kept as evidence and will leave their cases.` : ''} This cannot be undone.`, { ok: 'Delete', danger: true })) return;
  const r = await api('/alerts/delete', { body: { ids: picked.map(a => a.id) } });
  AF.picked.clear(); toast(`${plural(r.deleted)} deleted`); countOpen(); refresh();
});
onAct('al-report', async t => {
  t.disabled = true; t.innerHTML = '<span class="spin"></span> Writing report…';
  try { await api(`/alerts/${AF.sel}/report`, { body: {} }); toast('Report created in Case Management'); location.hash = '#cases'; }
  catch (e) { toast(e.message, 'error'); t.disabled = false; t.textContent = 'Generate report'; }
});
onAct('al-copy', t => {
  const a = cur(), cam = camOf(a.camId);
  copyText(t, `${a.title} (${a.severity})\n${siteOf(a.siteId)?.name || ''}, ${cam?.name || ''}\n${fmt(a.time)}\n${a.summary}`);
});
onForm('al-comment', async fd => { const a = await api(`/alerts/${AF.sel}/comments`, { body: { text: fd.get('text') } }); const note = $('#adetail ' + COMMENT); if (note) note.value = ''; replace(a); });
// On it: every console shows who is handling the alert (the server keeps who and when: ack).
onAct('al-ack', async t => replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { ack: !!t.dataset.v } })));
// Evidence: kept by hand (with a reason) or released (alerts.delete: a released alert goes after the usual days).
onAct('al-keep', async () => {
  const why = await promptBox(`Keep this alert as evidence? It stays with its snapshot and video past the usual ${S.alertDays} days, until it is released.`, { label: 'Why (optional)', placeholder: 'For example: police report 4471', ok: 'Keep' }); if (why === null) return;
  replace(await api('/alerts/' + AF.sel, { method: 'PUT', body: { keep: true, why } }));
});
onAct('al-release', async () => {
  const a = cur(); if (!await confirmBox(`Release this alert from evidence? It is then deleted after ${S.alertDays} days${a.cases?.length ? ' once no case holds it' : ''}, with its snapshot and video.`, { ok: 'Release' })) return;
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
  toast(`Added to ${c.title}`); $('#alcase')?.replaceChildren();
});
// An older alert's long AI finding is shown cut to three lines; a click shows all of it.
onAct('unclamp', t => t.classList.remove('clamp'));
