// Case management: reports, investigations, suspects, plus suggestions from suspicious alerts.
import { esc, ic, S, api, camOf, fmt, ago, onAct, onForm, modal, closeModal, toast, can } from '../core.js';
import { setTop } from '../app.js';

const T = { report: ['Reports', 'Document and track individual incidents'], investigation: ['Investigations', 'Group related reports and track progress'], suspect: ['Suspects', 'Manage known individuals of interest'] };
let tab = 'report';

export default {
  title: 'Case Management',
  async render(view) {
    setTop({ title: 'Case Management' });
    const [cases, sus] = await Promise.all([api('/cases'), can('alerts.view') ? api(`/alerts?siteId=${S.site}&status=all&limit=50`) : { items: [] }]);
    const mine = cases.filter(c => !c.siteId || c.siteId === S.site);
    const sug = sus.items.filter(a => a.verdict === 'suspicious' && !cases.some(c => c.alertId === a.id)).slice(0, 6);
    const list = mine.filter(c => c.type === tab);
    view.innerHTML = `<div class="cards3" style="margin-bottom:14px">${Object.entries(T).map(([k, [l, d]]) => `<button class="card" style="text-align:left;cursor:pointer;${tab === k ? 'border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)' : ''}" data-act="case-tab" data-v="${k}"><div class="rule"><div class="ill">${ic(k === 'report' ? 'file' : k === 'suspect' ? 'user' : 'search')}</div><h3 style="margin:0">${l}</h3><div class="muted small">${d}</div><div class="small"><i class="dot idle"></i> ${mine.filter(c => c.type === k).length} ${k}${mine.filter(c => c.type === k).length === 1 ? '' : 's'}</div></div></button>`).join('')}</div>
    <div class="toolbar"><h3 style="margin:0;font-size:16px">${T[tab][0]}</h3><span class="sp"></span><button class="btn primary" data-act="case-new">${ic('plus', 'sm')} New ${tab}</button></div>
    <div class="stack">${list.map(c => `<div class="card"><div class="row"><b>${esc(c.title)}</b><span class="pill ${c.status === 'open' ? 'accent' : ''}">${esc(c.status)}</span><span class="sp"></span><span class="muted small">${fmt(c.created)}</span><button class="btn sm" data-act="case-edit" data-id="${c.id}">${ic('edit', 'sm')} Edit</button><button class="btn sm" data-act="case-close" data-id="${c.id}" data-v="${c.status === 'open' ? 'closed' : 'open'}">${c.status === 'open' ? 'Close' : 'Reopen'}</button><button class="iconbtn sm" data-act="case-del" data-id="${c.id}" aria-label="Delete">${ic('trash', 'sm')}</button></div><p style="margin:8px 0;white-space:pre-wrap">${esc(c.notes || 'No notes.')}</p>${c.alertId ? `<a class="small" href="#alerts/${c.alertId}">Open linked alert</a>` : ''}</div>`).join('') || `<div class="card empty">No ${T[tab][0].toLowerCase()} yet.</div>`}</div>
    <div class="toolbar" style="margin-top:20px"><h3 style="margin:0;font-size:16px">Suggestions</h3></div>
    ${sug.length ? `<div class="stack">${sug.map(a => `<div class="card row"><span class="pill critical">Suspicious</span><span style="flex:1">${esc(a.title)} · ${esc(camOf(a.camId)?.name || '')} · ${ago(a.time)}</span><button class="btn sm primary" data-act="case-from-alert" data-id="${a.id}">Draft report</button></div>`).join('')}</div>` : '<div class="card empty">Alerts you mark suspicious show up here as report drafts.</div>'}`;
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
onAct('case-del', async t => { if (confirm('Delete this case?')) { await api('/cases/' + t.dataset.id, { method: 'DELETE' }); again(); } });
onAct('case-from-alert', async t => { t.disabled = true; t.innerHTML = '<span class="spin"></span> Writing…'; try { await api(`/alerts/${t.dataset.id}/report`, { body: {} }); tab = 'report'; again(); } catch (e) { toast(e.message, 'error'); } });
