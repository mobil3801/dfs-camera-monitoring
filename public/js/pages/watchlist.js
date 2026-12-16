// Watchlist: the watchlist people grouped by their group (Faces page), the plate watchlist, and their findings: the
// alerts of watchlist plates and watchlist faces.
import { esc, ic, S, api, fmt, onAct, onForm, alertItem, can } from '../core.js';
import { setTop } from '../app.js';
import { faceCard } from './faces.js';

const NO_GROUP = 'No group';

export default {
  title: 'Watchlist',
  async render(view) {
    setTop({ title: 'Watchlist' });
    const q = kind => (can('alerts.view') ? api(`/alerts?siteId=${S.site}&ruleId=${kind}&status=all&limit=30`) : { items: [] });
    const [plates, people, pl, fa] = await Promise.all([api('/plates'), api('/faces?filter=watch&limit=5000'), q('plate'), q('face')]);
    const found = [...pl.items, ...fa.items].sort((a, b) => b.time - a.time).slice(0, 30);
    view.innerHTML = `<div class="note info" style="margin-bottom:14px"><b>How it works:</b> the vision model reads license plates on the cameras ticked in an alert rule about vehicles (<a href="#rules">Manage Alerts</a>; <a href="#vehicles">Vehicles</a> names them). When a plate matches this list you get a <b>critical</b> alert. Plate reading needs a camera that sees plates clearly (close, well lit). People are watched by face recognition (<a href="#faces">Faces</a>): open a person to change their group, or take them off the watchlist.</div>
    <div class="dgrid"><div class="stack">
      <section class="card"><div class="hd"><h3>${ic('user', 'sm')} Watchlist people</h3><span class="muted small">${people.total} ${people.total === 1 ? 'person' : 'people'}</span><span class="sp"></span><button class="btn sm" data-act="face-add">${ic('plus', 'sm')} Add photo</button></div>
        ${people.items.length ? groups(people.items) : '<div class="empty">Nobody is on the watchlist yet. On <a href="#faces">Faces</a>, open a face and turn on <b>Watchlist</b>, or add a photo.</div>'}</section>
      <section class="card"><div class="hd"><h3>${ic('vehicles', 'sm')} Watchlist plates</h3></div>
          <form data-form="plate" class="row" style="margin-bottom:12px"><input name="plate" placeholder="Plate, e.g. ABC1234" required maxlength="12" aria-label="Plate"><input name="note" placeholder="Note (reason, vehicle)" style="flex:1;min-width:180px" aria-label="Note"><button class="btn primary">${ic('plus', 'sm')} Add plate</button></form>
          ${plates.length ? `<div class="tablewrap"><table><thead><tr><th>Plate</th><th>Note</th><th>Added</th><th></th></tr></thead><tbody>${plates.map(p => `<tr><td class="mono"><b>${esc(p.plate)}</b></td><td>${esc(p.note)}</td><td>${fmt(p.t)}</td><td><button class="iconbtn sm" data-act="plate-del" data-id="${p.id}" aria-label="Remove">${ic('trash', 'sm')}</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No plates yet.</div>'}</section></div>
      <section class="card"><div class="hd"><h3>${ic('alerts', 'sm')} Watchlist findings</h3><span class="muted small">watchlist plates and faces seen</span></div><div class="alist">${found.map(a => alertItem(a)).join('') || '<div class="empty">No watchlist plate or face seen yet.</div>'}</div></section>
    </div>`;
  }
};

// The watchlist people by group (Employee, Blacklisted…: a person's group, set on Faces), groups A to Z (the same
// group typed in other letter case is one), those with no group last.
function groups(items) {
  const by = new Map();
  for (const p of items) {
    const name = p.list?.trim() || NO_GROUP, key = name.toLowerCase();
    if (!by.has(key)) by.set(key, { name, people: [] });
    by.get(key).people.push(p);
  }
  const list = [...by.values()].sort((a, b) => (a.name === NO_GROUP) - (b.name === NO_GROUP) || a.name.localeCompare(b.name));
  return list.map(g => `<div class="wgroup"><h4>${esc(g.name)} <span class="muted small">${g.people.length}</span></h4>
    <div class="facegrid">${g.people.map(faceCard).join('')}</div></div>`).join('');
}

const again = () => window.dispatchEvent(new Event('hashchange'));
onForm('plate', async fd => { await api('/plates', { body: { plate: fd.get('plate'), note: fd.get('note') } }); again(); });
onAct('plate-del', async t => { await api('/plates/' + t.dataset.id, { method: 'DELETE' }); again(); });
