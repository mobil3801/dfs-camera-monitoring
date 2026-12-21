// Case management: reports, investigations, suspects, plus suggestions from suspicious alerts. A case holds alerts
// (its evidence, shown as a strip of snapshots): each one is kept as evidence, with its snapshot and video, for as long
// as a case holds it (server: alerts.js heldAlerts). Alerts join a case from the alert's popup (Add to case,
// Generate report) or start one here (Draft report).
import { esc, ic, S, api, camOf, fmt, ago, frameUrl, sevPill, onAct, onForm, modal, closeModal, toast, confirmBox, can } from '../core.js';
import { setTop } from '../app.js';

const T = { report: ['Reports', 'Document and track individual incidents'], investigation: ['Investigations', 'Group related alerts and reports and track progress'], suspect: ['Suspects', 'Manage known individuals of interest'] };
let tab = 'report';

// A case's evidence: its alerts the user may see, oldest first, each opening the alert (the page that holds it).
const evidence = c => !c.alerts.length ? '' : `<div class="row" style="flex-wrap:wrap;gap:8px;margin:8px 0">${c.alerts.map(a => `<span style="position:relative;display:inline-block">
  <a href="#alerts/${a.id}" title="${esc(a.title)} · ${esc(camOf(a.camId)?.name || 'Deleted camera')} · ${fmt(a.time)}" style="display:block;width:128px">
    ${a.frame ? `<img src="${frameUrl(a.frame)}" alt="" loading="lazy" style="display:block;width:128px;height:72px;object-fit:cover;border-radius:8px">` : `<span class="muted small">${esc(a.title)}</span>`}
    <span style="position:absolute;top:4px;left:4px">${sevPill(a.severity)}</span>
    <small class="muted" style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${fmt(a.time)}</small></a>
  <button class="iconbtn sm" data-act="case-unlink" data-id="${c.id}" data-alert="${a.id}" aria-label="Take this alert out of the case" title="Take it out of the case" style="position:absolute;top:2px;right:2px">${ic('x', 'sm')}</button></span>`).join('')}</div>`;

export default {
  title: 'Case Management',
  async render(view) {
    setTop({ title: 'Case Management' });
    const [cases, sus] = await Promise.all([api('/cases'), can('alerts.view') ? api(`/alerts?siteId=${S.site}&status=all&limit=50`) : { items: [] }]);
    const mine = cases.filter(c => !c.siteId || c.siteId === S.site);
    const sug = sus.items.filter(a => a.verdict === 'suspicious' && !a.cases?.length).slice(0, 6);
    const list = mine.filter(c => c.type === tab);
    view.innerHTML = `<div class="cards3" style="margin-bottom:14px">${Object.entries(T).map(([k, [l, d]]) => `<button class="card" style="text-align:left;cursor:pointer;${tab === k ? 'border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)' : ''}" data-act="case-tab" data-v="${k}"><div class="rule"><div class="ill">${ic(k === 'report' ? 'file' : k === 'suspect' ? 'user' : 'search')}</div><h3 style="margin:0">${l}</h3><div class="muted small">${d}</div><div class="small"><i class="dot idle"></i> ${mine.filter(c => c.type === k).length} ${k}${mine.filter(c => c.type === k).length === 1 ? '' : 's'}</div></div></button>`).join('')}</div>
    <div class="toolbar"><h3 style="margin:0;font-size:16px">${T[tab][0]}</h3><span class="sp"></span><button class="btn primary" data-act="case-new">${ic('plus', 'sm')} New ${tab}</button></div>
    <div class="stack">${list.map(c => `<div class="card"><div class="row"><b>${esc(c.title)}</b><span class="pill ${c.status === 'open' ? 'accent' : ''}">${esc(c.status)}</span>${c.alerts.length ? `<span class="pill" title="Alerts in this case: each is kept as evidence while the case holds it">${c.alerts.length} alert${c.alerts.length === 1 ? '' : 's'}</span>` : ''}<span class="sp"></span><span class="muted small">${fmt(c.created)}${c.by ? ` · ${esc(c.by)}` : ''}</span><button class="btn sm" data-act="case-edit" data-id="${c.id}">${ic('edit', 'sm')} Edit</button><button class="btn sm" data-act="case-close" data-id="${c.id}" data-v="${c.status === 'open' ? 'closed' : 'open'}">${c.status === 'open' ? 'Close' : 'Reopen'}</button><button class="iconbtn sm" data-act="case-del" data-id="${c.id}" aria-label="Delete">${ic('trash', 'sm')}</button></div>${evidence(c)}<p style="margin:8px 0;white-space:pre-wrap">${esc(c.notes || 'No notes.')}</p></div>`).join('') || `<div class="card empty">No ${T[tab][0].toLowerCase()} yet.${tab === 'investigation' ? ' Open an alert and use Add to case to start one with it.' : ''}</div>`}</div>
    <div class="toolbar" style="margin-top:20px"><h3 style="margin:0;font-size:16px">Suggestions</h3></div>
    ${sug.length ? `<div class="stack">${sug.map(a => `<div class="card row"><span class="pill critical">Suspicious</span><span style="flex:1">${esc(a.title)} · ${esc(camOf(a.camId)?.name || '')} · ${ago(a.time)}</span><button class="btn sm primary" data-act="case-from-alert" data-id="${a.id}">Draft report</button></div>`).join('')}</div>` : '<div class="card empty">Alerts you mark suspicious that are in no case yet show up here as report drafts.</div>'}`;
  }
};
const again = () => window.dispatchEvent(new Event('hashchange'));
onAct('case-tab', t => { tab = t.dataset.v; again(); });
const form = (c = {}) => `<form data-form="case" data-id="${c.id || ''}" class="stack"><label class="f">Type<select name="type">${Object.entries(T).map(([k, [l]]) => `<option value="${k}" ${(c.type || tab) === k ? 'selected' : ''}>${l.slice(0, -1)}</option>`).join('')}</select></label><label class="f">Title<input name="title" required value="${esc(c.title || '')}"></label><label class="f">Notes<textarea name="notes" rows="8">${esc(c.notes || '')}</textarea></label><button class="btn primary">Save</button></form>`;
onAct('case-new', () => modal('New ' + tab, form()));
onAct('case-edit', async t => { const c = (await api('/cases')).find(x => x.id === t.dataset.id); if (c) modal('Edit ' + c.type, form(c)); });
onForm('case', async (fd, f) => {
  const body = { type: fd.get('type'), title: fd.get('title'), notes: fd.get('notes'), siteId: S.site };
  if (f.dataset.id) await api('/cases/' + f.dataset.id, { method: 'PUT', body }); else await api('/cases', { body });
  closeModal(); again();
});
onAct('case-close', async t => { await api('/cases/' + t.dataset.id, { method: 'PUT', body: { status: t.dataset.v } }); again(); });
onAct('case-del', async t => { if (await confirmBox('Delete this case? Its alerts stay, and each goes after the usual days unless it is kept otherwise.', { ok: 'Delete', danger: true })) { await api('/cases/' + t.dataset.id, { method: 'DELETE' }); again(); } });
onAct('case-unlink', async t => { if (await confirmBox('Take this alert out of the case?', { ok: 'Take out' })) { await api('/cases/' + t.dataset.id, { method: 'PUT', body: { removeAlerts: [t.dataset.alert] } }); again(); } });
onAct('case-from-alert', async t => { t.disabled = true; t.innerHTML = '<span class="spin"></span> Writing…'; try { await api(`/alerts/${t.dataset.id}/report`, { body: {} }); tab = 'report'; again(); } catch (e) { toast(e.message, 'error'); } });
