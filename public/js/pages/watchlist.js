// Watchlist: the plate watchlist and its findings, the alerts of watchlist plates and watchlist faces (Faces page).
import { esc, ic, S, api, fmt, onAct, onForm, alertItem, can } from '../core.js';
import { setTop } from '../app.js';

export default {
  title: 'Watchlist',
  async render(view) {
    setTop({ title: 'Watchlist' });
    const q = kind => (can('alerts.view') ? api(`/alerts?siteId=${S.site}&ruleId=${kind}&status=all&limit=30`) : { items: [] });
    const [plates, pl, fa] = await Promise.all([api('/plates'), q('plate'), q('face')]);
    const found = [...pl.items, ...fa.items].sort((a, b) => b.time - a.time).slice(0, 30);
    view.innerHTML = `<div class="note info" style="margin-bottom:14px"><b>How it works:</b> the vision model reads license plates on the cameras ticked in an alert rule about vehicles (<a href="#rules">Manage Alerts</a>; <a href="#vehicles">Vehicles</a> names them). When a plate matches this list you get a <b>critical</b> alert. Plate reading needs a camera that sees plates clearly (close, well lit). To watch for people, use <a href="#faces">Faces</a> (face recognition).</div>
    <div class="dgrid">
      <section class="card"><div class="hd"><h3>${ic('vehicles', 'sm')} Watchlist plates</h3></div>
          <form data-form="plate" class="row" style="margin-bottom:12px"><input name="plate" placeholder="Plate, e.g. ABC1234" required maxlength="12" aria-label="Plate"><input name="note" placeholder="Note (reason, vehicle)" style="flex:1" aria-label="Note"><button class="btn primary">${ic('plus', 'sm')} Add plate</button></form>
          ${plates.length ? `<div class="tablewrap"><table><thead><tr><th>Plate</th><th>Note</th><th>Added</th><th></th></tr></thead><tbody>${plates.map(p => `<tr><td class="mono"><b>${esc(p.plate)}</b></td><td>${esc(p.note)}</td><td>${fmt(p.t)}</td><td><button class="iconbtn sm" data-act="plate-del" data-id="${p.id}" aria-label="Remove">${ic('trash', 'sm')}</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No plates yet.</div>'}</section>
      <section class="card"><div class="hd"><h3>${ic('alerts', 'sm')} Watchlist findings</h3><span class="muted small">watchlist plates and faces seen</span></div><div class="alist">${found.map(a => alertItem(a)).join('') || '<div class="empty">No watchlist plate or face seen yet.</div>'}</div></section>
    </div>`;
  }
};
const again = () => window.dispatchEvent(new Event('hashchange'));
onForm('plate', async fd => { await api('/plates', { body: { plate: fd.get('plate'), note: fd.get('note') } }); again(); });
onAct('plate-del', async t => { await api('/plates/' + t.dataset.id, { method: 'DELETE' }); again(); });
