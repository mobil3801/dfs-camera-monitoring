// Dashboard: the AI-failure note (core.js aiTroubleNote), shortcuts, live view widget, recent open alerts, 7-day detections.
import { ic, S, api, camsOfSite, aiWatched, alertItem, areaChart, can, canPage, fmtDay, aiTroubleNote, aiOff } from '../core.js';
import { gridToolbar, renderGrid } from './grid.js';
import { noCoverage } from './analytics.js';

const SHORTCUTS = [['live', 'Live View', 'Monitor', 'live'], ['playback', 'Playback', 'Monitor', 'playback'], ['alerts', 'Alerts', 'Monitor', 'alerts'], ['search', 'AI Search', 'Investigate', 'search'], ['cases', 'Case Management', 'Investigate', 'cases'], ['devices', 'DVR / NVR', 'Devices', 'recorder'], ['analytics', 'Analytics', 'Insights', 'analytics'], ['reports', 'Reports', 'Insights', 'file']];

export default {
  title: 'Dashboard',
  async render(view) {
    const cams = camsOfSite();
    // Each widget is drawn for the users who may open its page (core.js PAGE_PERMS), and only its data is asked for.
    const [al, an] = await Promise.all([canPage('alerts') ? api(`/alerts?siteId=${S.site}&status=open&limit=8`) : null, canPage('analytics') ? api(`/analytics?siteId=${S.site}&days=7`) : null]);
    const shortcuts = SHORTCUTS.filter(([k]) => canPage(k));
    const setup = !can('cameras.create', 'ai.configure') ? '' : !S.cameras.length ? `<div class="note info" style="margin-bottom:14px"><b>Get started:</b> connect a DVR/NVR or add an IP camera in <a href="#devices">DVR / NVR & Cameras</a>, then add the API key of an AI provider (OpenRouter, OpenAI-compatible, Google or Anthropic) and pick one of its vision models in <a href="#settings/ai">Settings → AI models</a>, then tick the cameras you want watched in the <a href="#rules">alert rules</a>.</div>`
      : !S.ai.hasKey ? `<div class="note" style="margin-bottom:14px">${aiOff()} AI analysis is off until it is set up in <a href="#settings/ai">Settings → AI models</a>.</div>` : '';
    const aiOn = cams.filter(aiWatched).length;
    view.innerHTML = `${aiTroubleNote()}${setup}
    <section class="card" style="margin-bottom:14px"><div class="hd"><h3>${ic('zap', 'sm')} Shortcuts <span class="pill">${shortcuts.length}</span></h3></div>
      <div class="shortcuts">${shortcuts.map(([k, t, s, i]) => `<a href="#${k}"><i>${ic(i)}</i><span>${t}<small>${s}</small></span></a>`).join('')}</div></section>
    <div class="dgrid">
      <div class="stack">
        <section class="card flush" ${canPage('live') ? '' : 'hidden'}><div class="hd"><h3>${ic('live', 'sm')} Live View</h3><span class="sp"></span>${gridToolbar('dash')}</div>
          <div style="padding:10px" id="dashgrid"></div>
          <div class="livebar">${ic('cameras', 'sm')}<b>${cams.length} cameras</b><span class="muted">·</span><span><i class="dot"></i> ${cams.filter(c => c.live?.status !== 'error').length} online</span><span class="muted">·</span><span>${ic('ai', 'sm')} AI on ${aiOn}</span><span class="sp"></span><a class="btn sm" href="#live">Open Live View</a></div></section>
        ${an ? `<section class="card"><div class="hd"><h3>${ic('analytics', 'sm')} People seen by AI, last 7 days</h3><span class="sp"></span><a class="btn sm" href="#analytics">Analytics</a></div>${noCoverage(an) || areaChart(an.days.map(d => an.daily[d].people), an.days.map(fmtDay))}</section>` : ''}
      </div>
      <div class="stack">
        ${al ? `<section class="card"><div class="hd"><h3>${ic('alerts', 'sm')} Recent Alerts</h3><span class="sp"></span><a class="btn sm" href="#alerts">All alerts</a></div><div class="alist" id="dashalerts">${al.items.map(a => alertItem(a)).join('') || '<div class="empty">No open alerts. Alerts appear when an enabled rule matches on a camera ticked in it.</div>'}</div></section>` : ''}
      </div>
    </div>`;
    if (canPage('live')) renderGrid(view.querySelector('#dashgrid'), 'dash');
    const onAlert = e => { if (e.detail.siteId !== S.site) return; const box = view.querySelector('#dashalerts'); if (box) { box.querySelector('.empty')?.remove(); box.insertAdjacentHTML('afterbegin', alertItem(e.detail)); } };
    window.addEventListener('dfs:alert', onAlert);
    return () => window.removeEventListener('dfs:alert', onAlert);
  }
};
