// Watchlist: the watchlist people grouped by their group (Faces page), and the findings: the alerts of watchlist
// plates (added from a plate on the Vehicles page) and watchlist faces.
import { esc, ic, S, api, alertItem, can } from '../core.js';
import { setTop } from '../app.js';
import { faceCard } from './faces.js';

const NO_GROUP = 'No group';

export default {
  title: 'Watchlist',
  async render(view) {
    setTop({ title: 'Watchlist' });
    const q = kind => (can('alerts.view') ? api(`/alerts?siteId=${S.site}&ruleId=${kind}&status=all&limit=30`) : { items: [] });
    const [people, pl, fa] = await Promise.all([api('/faces?filter=watch&limit=5000'), q('plate'), q('face')]);
    const found = [...pl.items, ...fa.items].sort((a, b) => b.time - a.time).slice(0, 30);
    view.innerHTML = `<div class="dgrid">
      <section class="card"><div class="hd"><h3>${ic('user', 'sm')} Watchlist people</h3><span class="muted small">${people.total} ${people.total === 1 ? 'person' : 'people'}</span><span class="sp"></span><button class="btn sm" data-act="face-add">${ic('plus', 'sm')} Add photo</button></div>
        ${people.items.length ? groups(people.items) : '<div class="empty">Nobody is on the watchlist yet. On <a href="#faces">Faces</a>, open a face and turn on <b>Watchlist</b>, or add a photo.</div>'}</section>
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
    <div class="facegrid">${g.people.map(p => faceCard(p)).join('')}</div></div>`).join('');
}
