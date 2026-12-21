// Camera grid shared by the dashboard widget and the Live View page: layouts 1/4/9/16, paging,
// per-slot camera pickers, SD/HD switch (SD = sub stream, the default: light on the link and the server; HD = main
// stream), the Detection marks switch (marksSwitch), focus on double click or the tile's Focus button (always HD). The layout sets the columns
// (class c1-c4); app.css shows at most two on a narrow screen.
import { esc, ic, S, camOf, camsOfSite, pref, onAct, onChange } from '../core.js';
import { vidTile, sync, retryRelay } from '../video.js';

const LAYOUTS = [[1, 'grid1'], [4, 'grid4'], [9, 'grid9'], [16, 'grid16']];
const grids = new Map(); // id -> { el, opts }

function state(id) {
  const st = pref('grid.' + id) || {};
  st.n ??= id === 'dash' ? 4 : 9; st.page ??= 0; st.group ??= 'all'; st.slots ??= {}; st.hidden ??= {}; if (st.q !== 'main') st.q = 'sub'; // SD unless HD was picked
  return st;
}
const save = (id, st) => pref('grid.' + id, st);

const inGroup = (c, st) => st.group === 'all' || c.area === st.group;
const siteCams = () => camsOfSite().filter(c => c.enabled !== false); // the cameras a grid may show
const trim = slots => { while (slots.length && slots.at(-1) === '') slots.pop(); return slots; };

// The site's layout: one list shared by every group tab ('' = vacant slot), without trailing vacancies.
function layout(st) {
  const cams = siteCams(), ok = new Set(cams.map(c => c.id));
  const slots = st.slots[S.site] ? st.slots[S.site].filter(x => x === '' || ok.has(x)) : cams.map(c => c.id);
  // New cameras appear in the first free slots. Not one taken off its tile (st.hidden: grid-slot's empty choice).
  const off = new Set(st.hidden[S.site] || []);
  for (const c of cams) if (!slots.includes(c.id) && !off.has(c.id)) { const free = slots.indexOf(''); if (free >= 0) slots[free] = c.id; else slots.push(c.id); }
  return trim(slots);
}

// What the grid shows: the layout (a group tab keeps only its cameras, in layout order), padded to whole pages.
function slotsFor(id, st) {
  let slots = layout(st);
  if (st.group !== 'all') slots = slots.filter(x => x && inGroup(camOf(x), st));
  const n = st.n, need = Math.max(n, Math.ceil(slots.length / n) * n);
  while (slots.length < need) slots.push('');
  return slots;
}

// The Detection marks switch, the one a grid's toolbar and Settings → Appearance show: on, the tiles draw what the
// AI and the server's detectors found (boxes, names, trails, zones); off, the picture is left clean. It is this
// browser's own view only (S.overlay, kept as dfs.overlay): the server detects, the AI looks and alerts are raised
// the same either way. A tile's AI tag stays.
export const marksSwitch = label => `<label class="ck small marksw" title="Draw what the AI and the server's detectors found over the live video: boxes, names, trails and zones. Off hides them on this browser only; detection, AI monitoring and alerts go on the same."><span class="sw"><input type="checkbox" data-chg="overlay" ${S.overlay ? 'checked' : ''}><span></span></span> ${label}</label>`;
export function gridToolbar(id) {
  const st = state(id);
  return `<select data-chg="grid-q" data-id="${id}" aria-label="Quality" title="SD: sub stream (faster, less bandwidth). HD: main stream.">${[['sub', 'SD'], ['main', 'HD']].map(([v, l]) => `<option value="${v}" ${st.q === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button class="iconbtn sm" data-act="grid-refresh" data-id="${id}" title="Reconnect">${ic('refresh', 'sm')}</button>
    <div class="seg">${LAYOUTS.map(([n, icn]) => `<button class="${st.n === n ? 'on' : ''}" data-act="grid-n" data-id="${id}" data-v="${n}" title="${n} cameras" aria-label="${n} cameras">${ic(icn, 'sm')}</button>`).join('')}</div>
    ${marksSwitch('Detection marks')}
    <span id="pager-${id}"></span>`;
}

export function renderGrid(el, id, { selectors = true } = {}) {
  grids.set(id, { el, selectors });
  const st = state(id);
  const slots = slotsFor(id, st);
  const pages = Math.max(1, Math.ceil(slots.length / st.n));
  st.page = Math.min(st.page, pages - 1);
  // Focus holds only for a camera this grid shows now (this site, this group, still there and switched on).
  const focus = st.focus = st.focus && slots.includes(st.focus) ? st.focus : null;
  const show = focus ? [focus] : slots.slice(st.page * st.n, st.page * st.n + st.n);
  const cols = focus ? 1 : Math.sqrt(st.n);
  const cams = siteCams().filter(c => inGroup(c, st));
  const count = document.getElementById('gridcount-' + id);
  if (count) count.textContent = slots.filter(Boolean).length;
  el.innerHTML = `<div class="camgrid c${cols}">${show.map((cid, i) => {
    const cam = camOf(cid), idx = st.page * st.n + i;
    return `<div class="slot ${cam ? '' : 'vacant'}" data-grid="${id}" data-cam="${cid}">${cam ? vidTile(cam, { profile: focus ? 'main' : st.q, under: focus ? 'sub' : '', extraTools: focus ? '' : `<button data-act="grid-focus" data-id="${id}" data-cam="${cid}" title="Focus this camera in HD">Focus</button>` }) : `<div class="vid"><span class="muted small">${ic('cameras')}</span></div>`}
      ${selectors && !focus ? `<select data-chg="grid-slot" data-id="${id}" data-i="${idx}" aria-label="Camera for slot ${idx + 1}"><option value="">Select camera</option>${cams.map(c => `<option value="${c.id}" ${c.id === cid ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : ''}</div>`;
  }).join('')}</div>${focus ? `<div class="row" style="margin-top:8px"><button class="btn sm" data-act="grid-unfocus" data-id="${id}">${ic('prev', 'sm')} Back to grid</button><span class="muted small">Double-click a tile, or use its Focus button, to focus it in HD.</span></div>` : ''}`;
  const pg = document.getElementById('pager-' + id);
  if (pg) pg.innerHTML = !focus && pages > 1 ? `<span class="row" style="gap:4px"><button class="iconbtn sm" data-act="grid-page" data-id="${id}" data-v="-1" aria-label="Previous page">${ic('prev', 'sm')}</button><span class="mono small">${st.page + 1}/${pages}</span><button class="iconbtn sm" data-act="grid-page" data-id="${id}" data-v="1" aria-label="Next page">${ic('next', 'sm')}</button></span>` : '';
  save(id, st);
  sync();
}

const redraw = id => { const g = grids.get(id); if (g?.el.isConnected) renderGrid(g.el, id, g); };
onAct('grid-n', t => { const st = state(t.dataset.id); st.n = +t.dataset.v; st.page = 0; st.focus = null; save(t.dataset.id, st); t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t)); redraw(t.dataset.id); });
onAct('grid-page', t => { const st = state(t.dataset.id); st.page = Math.max(0, st.page + +t.dataset.v); save(t.dataset.id, st); redraw(t.dataset.id); });
onAct('grid-focus', t => { const st = state(t.dataset.id); st.focus = t.dataset.cam; save(t.dataset.id, st); redraw(t.dataset.id); });
onAct('grid-unfocus', t => { const st = state(t.dataset.id); st.focus = null; save(t.dataset.id, st); redraw(t.dataset.id); });
onAct('grid-refresh', t => { const g = grids.get(t.dataset.id); if (g) { retryRelay(g.el); g.el.innerHTML = ''; sync(); setTimeout(() => redraw(t.dataset.id), 300); } });
onChange('overlay', t => { S.overlay = t.checked; pref('overlay', S.overlay); sync(); });
onChange('grid-q', t => { const st = state(t.dataset.id); st.q = t.value; save(t.dataset.id, st); redraw(t.dataset.id); });
onChange('grid-slot', t => {
  const id = t.dataset.id, st = state(id), full = layout(st), i = +t.dataset.i, old = slotsFor(id, st)[i], v = t.value;
  // Positions in the site's layout, so a change made under a group tab keeps the order of the other cameras.
  const a = old ? full.indexOf(old) : st.group === 'all' ? i : -1, b = v ? full.indexOf(v) : -1;
  if (a < 0) return redraw(id); // padding tile of a group tab: its cameras are all on screen already
  while (full.length <= a) full.push('');
  if (b >= 0) full[b] = full[a];
  full[a] = v; st.slots[S.site] = trim(full);
  // A camera taken off its tile stays off the grid until it is picked on a tile again (layout would put it back as a new one).
  const off = new Set(st.hidden[S.site] || []); if (old && !v) off.add(old); if (v) off.delete(v); st.hidden[S.site] = [...off];
  save(id, st); redraw(id);
});
export function setGroup(id, group) { const st = state(id); st.group = group; st.page = 0; st.focus = null; save(id, st); redraw(id); }
export const gridGroup = id => state(id).group;
document.addEventListener('dblclick', e => {
  const s = e.target.closest('.slot[data-grid]'); if (!s || !s.dataset.cam || e.target.closest('select,button')) return;
  const st = state(s.dataset.grid); st.focus = st.focus ? null : s.dataset.cam; save(s.dataset.grid, st); redraw(s.dataset.grid);
});
