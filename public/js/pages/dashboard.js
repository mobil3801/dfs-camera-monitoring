// Dashboard: shortcuts, live view widget, recent alerts, AI activity, 7-day detections.
import { esc, ic, S, api, camsOfSite, camOf, alertItem, areaChart, ago, frameUrl } from '../core.js';
import { gridToolbar, renderGrid } from './grid.js';

const SHORTCUTS = [['live', 'Live View', 'Monitor', 'live'], ['playback', 'Playback', 'Monitor', 'playback'], ['alerts', 'Alerts', 'Monitor', 'alerts'], ['search', 'AI Search', 'Investigate', 'search'], ['cases', 'Case Management', 'Investigate', 'cases'], ['devices', 'DVR / NVR', 'Devices', 'recorder'], ['analytics', 'Analytics', 'Insights', 'analytics']];

export default {
  title: 'Dashboard',
  async render(view) {
    const cams = camsOfSite();
    const [al, an, obs] = await Promise.all([
      api(`/alerts?siteId=${S.site}&limit=8`), api(`/analytics?siteId=${S.site}&days=7`), api(`/observations?siteId=${S.site}&limit=6&matched=1`)
    ]);
    const setup = !S.cameras.length ? `<div class="note info" style="margin-bottom:14px"><b>Get started:</b> connect a DVR/NVR or add an IP camera in <a href="#devices">DVR / NVR & Cameras</a>, then add an AI provider key (OpenRouter, OpenAI-compatible, Google or Anthropic) in <a href="#settings/ai">Settings → AI models</a> and turn AI on for the cameras you want watched.</div>`
      : !S.ai.hasKey ? `<div class="note" style="margin-bottom:14px">AI analysis is off until you add an AI provider key in <a href="#settings/ai">Settings → AI models</a>.</div>` : '';
    const aiOn = cams.filter(c => c.ai?.enabled).length;
    view.innerHTML = `${setup}
    <section class="card" style="margin-bottom:14px"><div class="hd"><h3>${ic('zap', 'sm')} Shortcuts <span class="pill">${SHORTCUTS.length}</span></h3></div>
      <div class="shortcuts">${SHORTCUTS.map(([k, t, s, i]) => `<a href="#${k}"><i>${ic(i)}</i><span>${t}<small>${s}</small></span></a>`).join('')}</div></section>
    <div class="dgrid">
      <div class="stack">
        <section class="card flush"><div class="hd"><h3>${ic('live', 'sm')} Live View</h3><span class="sp"></span>${gridToolbar('dash')}</div>
          <div style="padding:10px" id="dashgrid"></div>
          <div class="livebar">${ic('cameras', 'sm')}<b>${cams.length} cameras</b><span class="muted">·</span><span><i class="dot"></i> ${cams.filter(c => c.live?.status !== 'error').length} online</span><span class="muted">·</span><span>${ic('ai', 'sm')} AI on ${aiOn}</span><span class="sp"></span><a class="btn sm" href="#live">Open Live View</a></div></section>
        <section class="card"><div class="hd"><h3>${ic('analytics', 'sm')} People seen by AI, last 7 days</h3><span class="sp"></span><a class="btn sm" href="#analytics">Analytics</a></div>${areaChart(an.days.map(d => an.daily[d].people), an.days.map(d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })))}</section>
      </div>
      <div class="stack">
        <section class="card"><div class="hd"><h3>${ic('alerts', 'sm')} Recent Alerts</h3><span class="sp"></span><a class="btn sm" href="#alerts">All alerts</a></div><div class="alist" id="dashalerts">${al.items.map(a => alertItem(a)).join('') || '<div class="empty">No alerts yet. Alerts appear when an enabled rule matches on an AI camera.</div>'}</div></section>
        <section class="card"><div class="hd"><h3>${ic('ai', 'sm')} AI activity</h3></div><div class="stack" id="dashobs">${obs.map(obsRow).join('') || EMPTY_OBS}</div></section>
      </div>
    </div>`;
    renderGrid(view.querySelector('#dashgrid'), 'dash');
    const onAlert = e => { if (e.detail.siteId !== S.site) return; const box = view.querySelector('#dashalerts'); if (box) { box.querySelector('.empty')?.remove(); box.insertAdjacentHTML('afterbegin', alertItem(e.detail)); } };
    const onObs = e => { if (e.detail.siteId !== S.site || !ruleMet(e.detail)) return; const box = view.querySelector('#dashobs'); if (box && !box.querySelector(`[data-obs="${e.detail.id}"]`)) { box.querySelector('.empty')?.remove(); box.insertAdjacentHTML('afterbegin', obsRow(e.detail)); while (box.children.length > 6) box.lastElementChild.remove(); } };
    window.addEventListener('dfs:alert', onAlert); window.addEventListener('dfs:obs', onObs);
    return () => { window.removeEventListener('dfs:alert', onAlert); window.removeEventListener('dfs:obs', onObs); };
  }
};

// AI activity lists only the looks in which the AI found an alert rule met, with the rules it found.
const ruleMet = o => (o.rules || []).some(r => r.matched);
const EMPTY_OBS = '<div class="empty">Nothing yet. A look shows here when the AI finds an alert rule met.</div>';
const metNames = o => (o.rules || []).filter(r => r.matched).map(r => S.rules.find(x => x.id === r.id)?.name).filter(Boolean).join(', ');
const obsRow = o => `<a data-obs="${esc(o.id)}" href="#playback/${o.camId}/${o.t}" class="row" style="gap:10px;color:inherit;text-decoration:none;align-items:flex-start"><img src="${frameUrl(o.frame)}" alt="" style="width:84px;aspect-ratio:16/10;object-fit:cover;border-radius:6px;background:var(--video)" loading="lazy"><span style="flex:1;min-width:0"><b style="font-weight:550">${esc(camOf(o.camId)?.name || '')}</b> <span class="muted small">${ago(o.t)}</span><br><span class="small" style="color:var(--crit);font-weight:550">${esc(metNames(o))}</span><br><span class="small">${esc(o.description).slice(0, 140)}</span></span></a>`;
