// Camera grid shared by the dashboard widget and the Live View page: layouts 1/4/9/16, paging,
// per-slot camera pickers, SD/HD switch (SD = sub stream, the default: light on the link and the PC; HD = main
// stream), AI overlay, focus on double click (always HD).
import { esc, ic, S, camOf, camsOfSite, pref, onAct, onChange } from '../core.js';
import { vidTile, sync } from '../video.js';

const LAYOUTS = [[1, 'grid1'], [4, 'grid4'], [9, 'grid9'], [16, 'grid16']];
const grids = new Map(); // id -> { el, opts }

function state(id) {
  const st = pref('grid.' + id) || {};
  st.n ??= id === 'dash' ? 4 : 9; st.page ??= 0; st.group ??= 'all'; st.slots ??= {}; if (st.q !== 'main') st.q = 'sub'; // SD unless HD was picked
  return st;
}
const save = (id, st) => pref('grid.' + id, st);

function slotsFor(id, st) {
  const cams = camsOfSite().filter(c => c.enabled !== false && (st.group === 'all' || c.area === st.group));
  let slots = (st.slots[S.site] || []).filter(x => x === '' || camOf(x));
  if (!st.slots[S.site]) slots = cams.map(c => c.id);
  // New cameras appear in the first free slots.
  for (const c of cams) if (!slots.includes(c.id)) { const free = slots.indexOf(''); if (free >= 0) slots[free] = c.id; else slots.push(c.id); }
  const n = st.n, need = Math.max(n, Math.ceil(slots.length / n) * n);
  while (slots.length < need) slots.push('');
  return slots;
}

export function gridToolbar(id) {
  const st = state(id);
  return `<select data-chg="grid-q" data-id="${id}" aria-label="Quality" title="SD: sub stream (faster, less bandwidth). HD: main stream.">${[['sub', 'SD'], ['main', 'HD']].map(([v, l]) => `<option value="${v}" ${st.q === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button class="iconbtn sm" data-act="grid-refresh" data-id="${id}" title="Reconnect">${ic('refresh', 'sm')}</button>
    <div class="seg">${LAYOUTS.map(([n, icn]) => `<button class="${st.n === n ? 'on' : ''}" data-act="grid-n" data-id="${id}" data-v="${n}" title="${n} cameras" aria-label="${n} cameras">${ic(icn, 'sm')}</button>`).join('')}</div>
    <button class="iconbtn sm ${S.overlay ? 'on' : ''}" data-act="overlay" title="AI overlay (boxes from the last AI analysis)">${ic('ai', 'sm')}</button>
    <span id="pager-${id}"></span>`;
}

export function renderGrid(el, id, { selectors = true } = {}) {
  grids.set(id, { el, selectors });
  const st = state(id);
  const slots = slotsFor(id, st);
  const pages = Math.max(1, Math.ceil(slots.length / st.n));
  st.page = Math.min(st.page, pages - 1);
  const focus = st.focus && camOf(st.focus) ? st.focus : null;
  const show = focus ? [focus] : slots.slice(st.page * st.n, st.page * st.n + st.n);
  const cols = focus ? 1 : Math.sqrt(st.n);
  const cams = camsOfSite();
  el.innerHTML = `<div class="camgrid" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">${show.map((cid, i) => {
    const cam = camOf(cid), idx = st.page * st.n + i;
    return `<div class="slot ${cam ? '' : 'vacant'}" data-grid="${id}" data-cam="${cid}">${cam ? vidTile(cam, { profile: focus ? 'main' : st.q }) : `<div class="vid"><span class="muted small">${ic('cameras')}</span></div>`}
      ${selectors && !focus ? `<select data-chg="grid-slot" data-id="${id}" data-i="${idx}" aria-label="Camera for slot ${idx + 1}"><option value="">Select camera</option>${cams.map(c => `<option value="${c.id}" ${c.id === cid ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : ''}</div>`;
  }).join('')}</div>${focus ? `<div class="row" style="margin-top:8px"><button class="btn sm" data-act="grid-unfocus" data-id="${id}">${ic('prev', 'sm')} Back to grid</button><span class="muted small">Double-click a tile to focus it in HD.</span></div>` : ''}`;
  const pg = document.getElementById('pager-' + id);
  if (pg) pg.innerHTML = !focus && pages > 1 ? `<span class="row" style="gap:4px"><button class="iconbtn sm" data-act="grid-page" data-id="${id}" data-v="-1" aria-label="Previous page">${ic('prev', 'sm')}</button><span class="mono small">${st.page + 1}/${pages}</span><button class="iconbtn sm" data-act="grid-page" data-id="${id}" data-v="1" aria-label="Next page">${ic('next', 'sm')}</button></span>` : '';
  save(id, st);
  sync();
}

const redraw = id => { const g = grids.get(id); if (g?.el.isConnected) renderGrid(g.el, id, g); };
onAct('grid-n', t => { const st = state(t.dataset.id); st.n = +t.dataset.v; st.page = 0; st.focus = null; save(t.dataset.id, st); t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t)); redraw(t.dataset.id); });
onAct('grid-page', t => { const st = state(t.dataset.id); st.page = Math.max(0, st.page + +t.dataset.v); save(t.dataset.id, st); redraw(t.dataset.id); });
onAct('grid-unfocus', t => { const st = state(t.dataset.id); st.focus = null; save(t.dataset.id, st); redraw(t.dataset.id); });
onAct('grid-refresh', t => { const g = grids.get(t.dataset.id); if (g) { g.el.innerHTML = ''; sync(); setTimeout(() => redraw(t.dataset.id), 300); } });
onAct('overlay', t => { S.overlay = !S.overlay; pref('overlay', S.overlay); t.classList.toggle('on', S.overlay); sync(); });
onChange('grid-q', t => { const st = state(t.dataset.id); st.q = t.value; save(t.dataset.id, st); redraw(t.dataset.id); });
onChange('grid-slot', t => {
  const id = t.dataset.id, st = state(id), slots = slotsFor(id, st), i = +t.dataset.i;
  const prev = slots.indexOf(t.value); if (t.value && prev >= 0) slots[prev] = slots[i];
  slots[i] = t.value; st.slots[S.site] = slots; save(id, st); redraw(id);
});
export function setGroup(id, group) { const st = state(id); st.group = group; st.page = 0; st.focus = null; save(id, st); redraw(id); }
export const gridGroup = id => state(id).group;
document.addEventListener('dblclick', e => {
  const s = e.target.closest('.slot[data-grid]'); if (!s || !s.dataset.cam || e.target.closest('select,button')) return;
  const st = state(s.dataset.grid); st.focus = st.focus ? null : s.dataset.cam; save(s.dataset.grid, st); redraw(s.dataset.grid);
});
