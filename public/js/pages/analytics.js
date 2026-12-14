// Analytics computed from AI observations: people/vehicle trends, busiest hours, alerts by type,
// per-camera table (with the AI calls made for each camera) and AI usage; those two are for administrators only:
// the server sends a.perCam and a.usage to no one else. It covers the cameras face recognition watches and no
// others: the server decides which (a.cameras; server/faces.js watchesFaces).
import { esc, ic, S, api, camOf, siteOf, areaChart, onAct, canPage } from '../core.js';
import { setTop } from '../app.js';

let days = 7, metric = 'people', data = null, root = null;

// The note for a site where face recognition watches none of the user's cameras, so Analytics has nothing to
// cover ('' otherwise). The Dashboard shows it in place of its chart.
export const noCoverage = a => a.cameras.length ? '' : `<div class="note info">Analytics covers only the cameras face recognition watches. ${S.settings.faces?.enabled ? 'It watches none of the cameras you can see here' : 'Face recognition is off for this site'}: ${canPage('faces') ? 'set it up in <a href="#faces">Faces → Settings</a>' : 'it is set up under Faces → Settings'}.</div>`;

export default {
  title: 'Analytics',
  async render(view) {
    setTop({ title: 'Visitor Analytics', crumb: 'Analytics' });
    data = await api(`/analytics?siteId=${S.site}&days=${days}`);
    draw(root = view);
  }
};
// Draws the loaded answer: picking another metric shows other numbers of the same answer, without asking again.
function draw(view) {
  const a = data, none = noCoverage(a);
  const vals = a.days.map(d => metric === 'alerts' ? a.daily[d].alerts : metric === 'vehicles' ? a.daily[d].vehicles : a.daily[d].people);
  const labels = a.days.map(d => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
  const tot = vals.reduce((x, y) => x + y, 0), pk = vals.indexOf(Math.max(...vals));
  const hourAvg = a.hourly.map(h => h.frames ? h.people / h.frames : 0), peakH = hourAvg.indexOf(Math.max(...hourAvg));
  const maxHeat = Math.max(0.01, ...a.heat.flat().map(c => c.frames ? c.people / c.frames : 0));
  const rules = Object.entries(a.byRule).sort((x, y) => y[1] - x[1]), maxR = Math.max(1, ...rules.map(r => r[1]));
  // usage (the whole site's AI calls and cost) and perCam are null for a user who is not an administrator, who
  // gets no AI usage card and no Cameras table.
  const u = a.usage, today = u?.byDay[new Date().toISOString().slice(0, 10)] || { calls: 0, cost: 0, tokens: 0 };
  view.innerHTML = `${none && `<div style="margin-bottom:12px">${none}</div>`}<div class="toolbar"><div class="seg">${[7, 14, 30].map(d => `<button class="${days === d ? 'on' : ''}" data-act="an-days" data-v="${d}">Last ${d}d</button>`).join('')}</div><div class="seg">${[['people', 'People'], ['vehicles', 'Vehicles'], ['alerts', 'Alerts']].map(([k, l]) => `<button class="${metric === k ? 'on' : ''}" data-act="an-metric" data-v="${k}">${l}</button>`).join('')}</div><span class="sp"></span>${none ? '' : `<span class="muted small">The ${a.cameras.length === 1 ? 'camera' : `${a.cameras.length} cameras`} face recognition watches</span>`}</div>
    <div class="kpis">
      <div class="kpi"><div><small>Total ${metric}</small><b>${tot.toLocaleString()}</b><span>Summed over AI frames, last ${days} days</span></div><i>${ic('watchlist', 'sm')}</i></div>
      <div class="kpi"><div><small>Average per day</small><b>${Math.round(tot / days).toLocaleString()}</b><span>${a.totals.frames.toLocaleString()} frames analyzed</span></div><i>${ic('analytics', 'sm')}</i></div>
      <div class="kpi"><div><small>Peak day</small><b>${tot ? vals[pk] : 0}</b><span>${tot ? labels[pk] : '—'}</span></div><i>${ic('zap', 'sm')}</i></div>
      <div class="kpi"><div><small>Busiest hour</small><b>${hourAvg[peakH] ? String(peakH).padStart(2, '0') + ':00' : '—'}</b><span>${hourAvg[peakH] ? hourAvg[peakH].toFixed(1) + ' people in view on average' : 'No data yet'}</span></div><i>${ic('calendar', 'sm')}</i></div>
    </div>
    <section class="card"><div class="hd"><h3>${metric === 'alerts' ? 'Alert' : metric === 'vehicles' ? 'Vehicle' : 'Visitor'} trends</h3><span class="muted small">Daily · avg ${Math.round(tot / days)} · peak ${tot ? vals[pk] : 0}</span></div>${areaChart(vals, labels)}<p class="muted small" style="margin:6px 0 0">Counts come from people/vehicles the AI saw in each analyzed frame, so a person seen in several frames counts several times. Use them for trends, not exact visitor numbers.</p></section>
    <div class="dgrid" style="margin-top:14px">
      <section class="card"><div class="hd"><h3>Busiest hours by weekday</h3><span class="muted small">average people in view</span></div><div class="tablewrap"><div class="heat" style="min-width:560px"><span></span>${Array.from({ length: 24 }, (_, h) => `<span>${h % 3 === 0 ? h : ''}</span>`).join('')}${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d, di) => `<span>${d}</span>` + a.heat[di].map((c, h) => { const v = c.frames ? c.people / c.frames : 0; return `<i style="opacity:${(0.06 + v / maxHeat * 0.94).toFixed(2)}" title="${d} ${h}:00 · ${v.toFixed(1)} avg people · ${c.frames} frames"></i>`; }).join('')).join('')}</div></div></section>
      <section class="card"><div class="hd"><h3>Alerts by type</h3><span class="muted small">${a.totals.alerts} total · ${a.totals.suspicious} suspicious</span></div><div class="bars">${rules.map(([n, v]) => `<div><span>${esc(n)}</span><span class="b" style="width:${v / maxR * 100}%"></span><span class="mono">${v}</span></div>`).join('') || '<div class="empty">No alerts in this period.</div>'}</div></section>
    </div>
    ${!a.perCam ? '' : `<section class="card" style="margin-top:14px"><div class="hd"><h3>Cameras</h3></div><div class="tablewrap"><table><thead><tr><th>Camera</th><th>AI frames</th><th>Avg people</th><th>Peak people</th><th>Vehicles seen</th><th>Alerts</th><th>AI calls</th><th>Tokens</th><th>Cost</th></tr></thead><tbody>${Object.entries(a.perCam).map(([id, c]) => `<tr><td>${esc(camOf(id)?.name || 'Deleted camera')}</td><td class="mono">${c.frames}</td><td class="mono">${c.frames ? (c.people / c.frames).toFixed(1) : 0}</td><td class="mono">${c.peak}</td><td class="mono">${c.vehicles}</td><td class="mono">${c.alerts}</td><td class="mono">${(c.calls || 0).toLocaleString()}</td><td class="mono">${(c.tokens || 0).toLocaleString()}</td><td class="mono">$${(c.cost || 0).toFixed(3)}</td></tr>`).join('') || '<tr><td colspan="9" class="empty">No data yet.</td></tr>'}</tbody></table></div></section>`}
    ${u ? `<section class="card" style="margin-top:14px"><div class="hd"><h3>${ic('ai', 'sm')} AI usage</h3><span class="muted small">${esc(siteOf(S.site)?.name || '')}: calls made with this site's AI keys</span></div><div class="kpis" style="margin:0">
      <div class="kpi"><div><small>AI calls today</small><b>${today.calls}</b><span>${today.errors || 0} errors</span></div></div>
      <div class="kpi"><div><small>Cost today</small><b>$${(today.cost || 0).toFixed(3)}</b><span>${(today.tokens || 0).toLocaleString()} tokens</span></div></div>
      <div class="kpi"><div><small>All-time calls</small><b>${u.calls.toLocaleString()}</b><span>${u.errors} errors</span></div></div>
      <div class="kpi"><div><small>All-time cost</small><b>$${u.cost.toFixed(2)}</b><span>${(u.promptTokens + u.completionTokens).toLocaleString()} tokens</span></div></div></div></section>` : ''}`;
}
onAct('an-days', t => { days = +t.dataset.v; window.dispatchEvent(new Event('hashchange')); });
onAct('an-metric', t => { metric = t.dataset.v; draw(root); });
