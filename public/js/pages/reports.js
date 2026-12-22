// Reports: how the site's alerts of a period were handled, by rule, camera, shift and day: how many were reviewed,
// confirmed or false alarms, how fast the AI sent them and people answered them, and what needs attention; the POS
// exceptions with what the register's camera saw; for administrators the AI cost behind the alerts. The server works
// it all out from what it stores (server/reports.js), without an AI call. Export CSV saves every table. The detection
// funnel shows, per rule and camera, what the AI's looks found and what came of it (where detections are lost).
import { esc, ic, S, api, onAct, fmt, fmtDay, kpi, money, saveFile, fileStamp, siteOf, camOf, frameUrl, can } from '../core.js';
import { setTop } from '../app.js';
import { POS_TYPES, posAmount } from '../pos.js';

let days = 7, data = null;
const PERIODS = () => [[1, 'Today'], [7, '7 days'], [14, '14 days'], [S.alertDays, `${S.alertDays} days`]];
const pct = n => n == null ? '—' : `${Math.round(n * 100)}%`;
const dur = s => s == null ? '—' : s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;

// The columns of every table of counts (server reports.js row): [title, as shown, as exported].
const COLS = [
  ['Alerts', r => r.alerts, r => r.alerts], ['Reviewed', r => r.reviewed, r => r.reviewed], ['Confirmed', r => r.confirmed, r => r.confirmed],
  ['False alarms', r => r.falseAlarms, r => r.falseAlarms], ['False-alarm rate', r => pct(r.falseRate), r => r.falseRate == null ? '' : Math.round(r.falseRate * 100)],
  ['Open', r => r.open, r => r.open], ['On it', r => r.acked, r => r.acked], ['Kept', r => r.kept, r => r.kept],
  ['Alert delay', r => dur(r.delaySec), r => r.delaySec ?? ''], ['Response', r => dur(r.responseSec), r => r.responseSec ?? '']
];
const CSV_HEAD = ['Alerts', 'Reviewed', 'Confirmed', 'False alarms', 'False-alarm rate %', 'Open', 'On it', 'Kept', 'Median alert delay s', 'Median response s'];
// The tables of counts: [title, rows, the name of a row].
const shiftName = (r, i, list) => `${r.name} (${r.start}–${list[(i + 1) % list.length].start})`;
const tables = d => [
  ['By rule', d.byRule, r => r.name], ['By camera', d.byCam, r => r.name],
  ['By shift', d.byShift, (r, i, list) => shiftName(r, i, list)], ['By day', d.byDay, r => fmtDay(r.day)]
];
// The detection funnel's columns (server reports.js funnel), on screen and in the CSV: [title, value]. Cues: the
// server's reasons for a look, by kind: the person tracker's (people.js) and, where the AI looks on cues, someone or a
// vehicle arriving, a knife or bat the detector found and a part of the picture that looks like what a rule describes.
const CUE_NAMES = { left: 'left the view', conceal: 'concealment', pocket: 'cash to pocket', run: 'grab and run', dwell: 'long stay', fall: 'fall', scuffle: 'scuffle', pos: 'POS', arrive: 'someone came in', vehicle: 'vehicle arrived', object: 'knife or bat', scene: 'looks like it' };
const cueText = c => Object.entries(c).map(([k, n]) => `${n} ${CUE_NAMES[k] || k}`).join(', ') || '—';
const FUNNEL = [['Looks', f => f.looks], ['Saw someone', f => f.people], ['Asked by a cue', f => cueText(f.cues)], ['Decided on the server', f => f.local], ['Matches', f => f.matched], ['Vetoed (item still in hand)', f => f.held], ['Vetoed (no item taken)', f => f.untaken], ['Outside the zones', f => f.outside], ['Not seen by the server', f => f.unseen],
  ['In cooldown', f => f.cooled], ['Alerts', f => f.alerts], ['Checks', f => f.checks], ['Alerts confirmed', f => f.confirmed], ['Alerts false', f => f.falseAlarms], ['Checks confirmed', f => f.checksConfirmed], ['Checks false', f => f.checksFalse]];

export default {
  title: 'Reports',
  async render(view) {
    setTop({ title: 'Reports', actions: `<button class="btn" data-act="rep-csv">${ic('download', 'sm')} Export CSV</button>` });
    data = await api(`/reports?days=${days}`); // api() adds the selected site
    const d = data, t = d.totals;
    const table = ([title, rows, name]) => `<section class="card" style="margin-top:14px"><div class="hd"><h3>${title}</h3></div><div class="tablewrap"><table><thead><tr><th>${title.replace('By ', '').replace(/^./, c => c.toUpperCase())}</th>${COLS.map(([h]) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r, i, list) => `<tr><td>${esc(name(r, i, list))}</td>${COLS.map(([, show]) => `<td class="mono">${show(r)}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${COLS.length + 1}" class="empty">No alerts in this period.</td></tr>`}</tbody></table></div></section>`;
    view.innerHTML = `<div class="toolbar"><div class="seg">${PERIODS().map(([n, l]) => `<button class="${days === n ? 'on' : ''}" data-act="rep-days" data-v="${n}">${l}</button>`).join('')}</div><span class="sp"></span><span class="muted small">${esc(siteOf(S.site)?.name || '')} · since ${fmtDay(d.first)}${d.byCam.length ? '' : ' · no alerts'}</span></div>
    ${d.attention.map(a => `<div class="note ${a.level === 'warn' ? '' : 'info'}" style="margin-bottom:10px">${esc(a.text)}${a.href ? ` <a href="${a.href}">Open</a>` : ''}</div>`).join('')}
    <div class="kpis">
      ${kpi('Alerts', t.alerts, `${t.open} still open`, { icon: 'alerts' })}
      ${kpi('Reviewed', t.alerts ? pct(t.reviewed / t.alerts) : '—', `${t.reviewed} marked Not suspicious or Suspicious`, { icon: 'check' })}
      ${kpi('Confirmed', t.confirmed, 'marked Suspicious', { icon: 'shield' })}
      ${kpi('False alarms', t.falseAlarms, t.falseRate == null ? 'none reviewed yet' : `${pct(t.falseRate)} of the reviewed`, { icon: 'x', bad: t.falseRate >= 0.5 })}
      ${kpi('Alert delay', dur(t.delaySec), 'median, frame to alert sent', { icon: 'zap' })}
      ${kpi('Response', dur(t.responseSec), 'median, alert to first action', { icon: 'user' })}
      ${kpi('Kept as evidence', t.kept, 'with snapshot and video', { icon: 'cases' })}
      ${kpi('Checks', t.checks, 'quiet alerts to look at (not counted above)', { icon: 'search' })}
    </div>
    <p class="muted small" style="margin:6px 0 0">Reviewed: marked Not suspicious (a false alarm) or Suspicious (confirmed) in the alert's popup; an alert nobody marked counts for neither. Alert delay: the time the AI took from the camera frame to the alert. Response: from the alert to the first person's action on it (On it, a verdict, Resolve, a comment, Keep, a case). Shifts are set in <a href="#settings/reports">Settings → Reports</a>.</p>
    ${tables(d).map(table).join('')}
    ${funnelBlock(d.funnel)}
    ${posBlock(d.pos)}
    ${aiBlock(d.ai)}`;
  }
};

// The POS feed (server pos.js posReport): counts by type and the latest exceptions, each with the look at its
// register's camera nearest it and the alerts around it. Nothing when the site never had the feed on.
function posBlock(p) {
  if (!p) return '';
  const types = Object.entries(p.byType).sort((x, y) => y[1] - x[1]), cashiers = Object.entries(p.byCashier).sort((x, y) => y[1] - x[1]);
  return `<section class="card" style="margin-top:14px"><div class="hd"><h3>${ic('cash', 'sm')} POS exceptions</h3><span class="sp"></span><span class="muted small">${p.total} transactions${p.enabled ? '' : ' · the feed is off'}${can('ai.configure') ? ' · <a href="#settings/pos">Settings → POS</a>' : ''}</span></div>
    ${!p.registers ? '<p class="note info">No register is linked to a camera yet, so no transaction is matched to video.</p>' : ''}
    <div class="row" style="flex-wrap:wrap;gap:6px;margin-bottom:10px">${types.map(([k, n]) => `<span class="pill">${esc(POS_TYPES[k] || k)}: ${n}</span>`).join('') || '<span class="muted small">No transaction in this period.</span>'}</div>
    ${cashiers.length ? `<p class="small" style="margin:0 0 10px"><b>Exceptions by cashier:</b> ${cashiers.map(([k, n]) => `${esc(k)} ${n}`).join(' · ')}</p>` : ''}
    <div class="tablewrap"><table><thead><tr><th>Time</th><th>Register</th><th>Type</th><th>Amount</th><th>Cashier</th><th>What the camera saw</th><th>Alerts around it</th></tr></thead><tbody>${p.exceptions.map(x => `<tr>
      <td style="white-space:nowrap">${fmt(x.t)}</td><td>${esc(x.register)}</td><td>${esc(POS_TYPES[x.type] || x.type)}</td><td class="mono">${posAmount(x.amount)}</td><td>${esc(x.cashier || '—')}</td>
      <td>${x.look ? `<div class="row" style="gap:8px;align-items:flex-start"><img src="${frameUrl(x.look.frame)}" alt="" loading="lazy" style="width:96px;height:54px;object-fit:cover;border-radius:6px"><span class="small">${esc(camOf(x.look.camId)?.name || '')}: ${esc(x.look.description)}</span></div>` : `<span class="muted small">${x.cams.length ? 'No look near it' : 'No camera sees this register'}</span>`}</td>
      <td>${x.alerts.map(a => `<a href="#alerts/${a.id}">${esc(a.title)}</a>${a.verdict ? ` (${a.verdict === 'safe' ? 'not suspicious' : 'suspicious'})` : ''}`).join('<br>') || '<span class="muted small">None</span>'}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No exceptions in this period.</td></tr>'}</tbody></table></div></section>`;
}

// The detection funnel (server reports.js funnel), one row per rule and camera.
function funnelBlock(rows) {
  return `<section class="card" style="margin-top:14px"><div class="hd"><h3>${ic('ai', 'sm')} Detection funnel</h3></div>
    <p class="muted small" style="margin:0 0 8px">What the AI's looks found, per rule and camera: how many saw someone, how many a cue of the server asked for (a hand to the body, cash to a pocket, someone running off with an item, someone or a vehicle arriving...), how often the server decided the rule by itself with no AI call (a count of people, a person in a marked zone, a customer waiting, a bag left, a fall: <i>Decided on the server</i>, and its alerts are in <i>Alerts</i>), how many looks matched the rule, how many matches the motion strip vetoed because the item was still in a hand, how many matches of a rule about people the server's own person detector found no person for (sent as checks), and what became alerts or checks (a match the AI was less sure of than the rule's minimum confidence: a quiet alert in <i>To check</i>), with how they were marked. Counted from the release that added it.</p>
    <div class="tablewrap"><table><thead><tr><th>Rule</th><th>Camera</th>${FUNNEL.map(([h]) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${(rows || []).map(f => `<tr><td>${esc(f.name)}</td><td>${esc(f.camName)}</td>${FUNNEL.map(([, v]) => `<td class="mono">${esc(String(v(f)))}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${FUNNEL.length + 2}" class="empty">No looks counted in this period.</td></tr>`}</tbody></table></div></section>`;
}

// The AI cost behind the alerts, day by day (administrators only: null for everyone else).
function aiBlock(ai) {
  if (!ai) return '';
  const calls = ai.reduce((n, x) => n + x.calls, 0), cost = ai.reduce((n, x) => n + x.cost, 0), alerts = ai.reduce((n, x) => n + x.alerts, 0);
  return `<section class="card" style="margin-top:14px"><div class="hd"><h3>${ic('ai', 'sm')} AI cost behind the alerts</h3><span class="sp"></span><span class="muted small">${calls.toLocaleString()} AI calls · ${money(cost)} · ${alerts ? `${money(cost / alerts)} an alert` : 'no alerts'}</span></div>
    <div class="tablewrap"><table><thead><tr><th>Day</th><th>AI calls</th><th>Cost</th><th>Alerts</th><th>Cost an alert</th></tr></thead><tbody>${ai.map(x => `<tr><td>${fmtDay(x.day)}</td><td class="mono">${x.calls.toLocaleString()}</td><td class="mono">${money(x.cost)}</td><td class="mono">${x.alerts}</td><td class="mono">${x.perAlert == null ? '—' : money(x.perAlert)}</td></tr>`).join('')}</tbody></table></div></section>`;
}

onAct('rep-days', t => { days = +t.dataset.v; window.dispatchEvent(new Event('hashchange')); });
// Every table of the report on screen, one after the other, as a CSV file (opens in Excel or Google Sheets).
// A text that starts like a formula (=, +, -, @: a name from the POS feed, a title the AI wrote) gets a ' in front, so
// a spreadsheet shows it and never runs it; a number stays a number.
const cell = v => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
onAct('rep-csv', () => {
  if (!data) return;
  const lines = [[`Reports of ${siteOf(S.site)?.name || ''}, since ${data.first}`]];
  for (const [title, rows, name] of tables(data)) {
    lines.push([], [title, ...CSV_HEAD]);
    rows.forEach((r, i, list) => lines.push([name(r, i, list), ...COLS.map(([, , out]) => out(r))]));
  }
  lines.push([], ['Detection funnel', 'Camera', ...FUNNEL.map(([h]) => h)]);
  for (const f of data.funnel || []) lines.push([f.name, f.camName, ...FUNNEL.map(([, v]) => v(f))]);
  if (data.pos) {
    lines.push([], ['POS exceptions', 'Register', 'Type', 'Amount', 'Cashier', 'Camera saw', 'Alerts around it']);
    for (const x of data.pos.exceptions) lines.push([fmt(x.t), x.register, POS_TYPES[x.type] || x.type, x.amount, x.cashier, x.look?.description || '', x.alerts.map(a => a.title).join('; ')]);
  }
  if (data.ai) {
    lines.push([], ['AI cost by day', 'AI calls', 'Cost $', 'Alerts', 'Cost an alert $']);
    for (const x of data.ai) lines.push([x.day, x.calls, x.cost.toFixed(4), x.alerts, x.perAlert == null ? '' : x.perAlert.toFixed(4)]);
  }
  saveFile(new Blob(['\ufeff' + lines.map(l => l.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }), `report-${(siteOf(S.site)?.name || 'site').replace(/[^\w-]+/g, '-')}-${fileStamp()}.csv`);
});
