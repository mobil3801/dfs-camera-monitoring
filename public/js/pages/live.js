// Live View: full-page camera grid with groups (Inside / Outside), layouts, paging, focus and AI overlay.
// "Add DVR / NVR" opens the recorder form of the DVR / NVR & Cameras page (devices.js, action rec-new).
import { ic, S, camsOfSite, onAct } from '../core.js';
import { gridToolbar, renderGrid, setGroup, gridGroup } from './grid.js';
import { setTop } from '../app.js';

export default {
  title: 'Live View',
  render(view) {
    const g = gridGroup('live');
    setTop({ title: 'Live View', center: `<div class="seg">${[['all', 'All cameras'], ['Inside', 'Inside'], ['Outside', 'Outside']].map(([k, l]) => `<button class="${g === k ? 'on' : ''}" data-act="live-group" data-v="${k}">${l}</button>`).join('')}</div>` });
    const cams = camsOfSite();
    view.innerHTML = `<section class="card flush"><div class="hd"><span class="muted small">${ic('site', 'sm')} <span id="gridcount-live">${cams.length}</span> cameras · double-click a tile for HD focus</span><span class="sp"></span><button class="btn sm" data-act="rec-new">${ic('plus', 'sm')} Add DVR / NVR</button><a class="btn sm" href="#devices/cameras">${ic('plus', 'sm')} Add camera</a>${gridToolbar('live')}<button class="iconbtn sm" data-act="live-full" title="Fullscreen grid">${ic('expand', 'sm')}</button></div>
      <div style="padding:10px;background:var(--surface)" id="livegrid"></div></section>`;
    if (!cams.length) { view.querySelector('#livegrid').innerHTML = `<div class="empty"><p>No cameras at this site yet.</p><button class="btn primary" data-act="rec-new">${ic('plus', 'sm')} Add DVR / NVR</button> <a class="btn" href="#devices/cameras">Add a camera</a></div>`; return; }
    renderGrid(view.querySelector('#livegrid'), 'live');
  }
};
onAct('live-group', t => { t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t)); setGroup('live', t.dataset.v); });
// The whole card goes fullscreen, so the pager and the layout buttons stay in reach (it scrolls: app.css).
onAct('live-full', () => { const el = document.getElementById('livegrid')?.closest('section'); if (document.fullscreenElement) document.exitFullscreen(); else el?.requestFullscreen?.(); });
