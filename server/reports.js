// Reports (the Reports page, GET /api/reports): how a site's alerts of a period were handled, by rule, camera, shift
// and day, with what needs attention, the POS exceptions (pos.js posReport) and, for administrators, the AI cost
// behind them. Worked out from what is already stored (the alerts and their activity, the AI usage counters, the
// POS transactions): it never makes an AI call or reads a camera. api.js keeps one answer per site, period, set of
// cameras and settings revision for a short while (shared.js once), so every user with the same cameras shares it.
// What the numbers mean:
// - reviewed: alerts someone marked Not suspicious (a false alarm) or Suspicious (confirmed). The false-alarm rate is
//   the false alarms among the reviewed ones: an alert nobody marked is not counted either way.
// - delay: from the frame the alert is about to the alert being sent (its activity's first two entries): the time
//   the AI took. response: from the alert being sent to the first person's action on it (alert.actedAt: On it, a
//   verdict, Resolve, a comment, Keep, a case; api.js acted). Medians, in seconds.
// - shifts: the site's shifts (settings.reports.shifts), each from its start to the next one's start, in New York time.
// - checks (alert.check: analyzer.js checkDue, a sure match the server's own detectors did not bear out) are left out
//   of every row above and counted apart (totals.checks, and per rule and camera in the funnel): they are not alerts
//   sent, and a check marked Not suspicious is no false alarm of the rule.
// - funnel: per rule and camera, what its looks found (openrouter.js countLook): looks, looks that saw someone, the
//   cues that asked for them (the person tracker's and, on a site whose AI looks on cues, the others: analyzer.js
//   stage 1d), the matches of a rule the server decided by itself with no AI call (local: analyzer.js localAlert), matches, theft matches the motion strip vetoed (the item was still in
//   a hand afterwards: held), theft matches with no item seen being taken by the AI or the item tracker (untaken), matches of a rule about people the person detector found no person for, or that the server's other detectors do not bear out (unseen), matches whose evidence was all outside the rule's marked zones (outside), matches in the rule's cooldown, alerts and checks; with how the alerts and checks were marked.
import { db, siteSettings, siteUsage, DEFAULTS } from './db.js';
import { heldAlerts } from './alerts.js';
import { posReport } from './pos.js';
import { clock, dayOf, addDays, dayStart } from '../public/js/time.js';

const OPEN_LONG_MS = 864e5;   // an open alert older than this is listed under what needs attention
const FALSE_RATE = 0.5, FALSE_MIN = 5; // a rule or camera with at least FALSE_MIN reviewed alerts, this share or more of them false alarms
const REVIEW_LOW = 0.25, REVIEW_MIN = 20; // too few reviewed: under this share, with at least REVIEW_MIN alerts

const median = list => { if (!list.length) return null; const s = [...list].sort((a, b) => a - b), m = s.length >> 1; return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2); };
// The shift a moment falls in (its id): the last one started by then on its New York day, or the day's last one
// before the first start (it runs past midnight). shifts: sorted by start ('HH:MM').
const minuteOf = hm => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
function shiftOf(ms, shifts) {
  const c = clock(ms), m = c.hour * 60 + c.minute;
  let s = shifts[shifts.length - 1];
  for (const x of shifts) if (minuteOf(x.start) <= m) s = x;
  return s.id;
}
// When an alert was sent, and the seconds from its frame to that (null for an alert without the two entries).
const sentAt = a => a.log?.[1]?.t || a.time;
const delayOf = a => (a.log?.[0] && a.log[1] && a.log[1].t >= a.log[0].t ? (a.log[1].t - a.log[0].t) / 1000 : null);

// One row of counts (a rule, a camera, a shift, a day, the whole period), filled alert by alert (add) and then
// finished (done: rates and medians).
function row(extra) {
  const r = { ...extra, alerts: 0, reviewed: 0, confirmed: 0, falseAlarms: 0, open: 0, acked: 0, kept: 0, delays: [], responses: [] };
  r.add = (a, held) => {
    r.alerts++;
    if (a.verdict) { r.reviewed++; if (a.verdict === 'suspicious') r.confirmed++; else r.falseAlarms++; }
    if (a.status === 'open') r.open++;
    if (a.ack) r.acked++;
    if (held.has(a.id)) r.kept++;
    const d = delayOf(a); if (d !== null) r.delays.push(d);
    if (a.actedAt) r.responses.push(Math.max(0, (a.actedAt - sentAt(a)) / 1000));
  };
  r.done = () => {
    const { add, done, delays, responses, ...out } = r;
    return { ...out, falseRate: r.reviewed ? r.falseAlarms / r.reviewed : null, delaySec: median(delays), responseSec: median(responses) };
  };
  return r;
}
const groupOf = map => (key, extra) => map.get(key) || map.set(key, row(extra)).get(key);

// site: the site; days: how many New York days, ending today; cams: the cameras whose alerts count (null: every
// alert of the site, a deleted camera's too: someone with the whole site).
export function buildReport(site, days, cams) {
  const first = addDays(dayOf(), 1 - days), from = dayStart(first), now = Date.now();
  const dayList = Array.from({ length: days }, (_, i) => addDays(first, i));
  const shifts = siteSettings(site).reports.shifts?.length ? siteSettings(site).reports.shifts : DEFAULTS.reports.shifts, held = heldAlerts();
  const total = row({}), rules = new Map(), camRows = new Map(), shiftRows = new Map(shifts.map(s => [s.id, row({ id: s.id, name: s.name, start: s.start })]));
  const dayRows = new Map(dayList.map(d => [d, row({ day: d })]));
  const ruleRow = groupOf(rules), camRow = groupOf(camRows);
  let openLong = 0, checks = 0;
  const funnel = new Map(), funnelRow = (ruleId, camId) => funnel.get(`${ruleId}|${camId}`) || funnel.set(`${ruleId}|${camId}`, { ruleId, camId, looks: 0, people: 0, cues: {}, local: 0, matched: 0, held: 0, untaken: 0, outside: 0, unseen: 0, cooled: 0, alerts: 0, checks: 0, confirmed: 0, falseAlarms: 0, checksConfirmed: 0, checksFalse: 0 }).get(`${ruleId}|${camId}`);
  for (const a of db.alerts) {
    if (a.siteId !== site || a.time < from || (cams && !cams.has(a.camId))) continue;
    if (a.ruleId && a.verdict) { const f = funnelRow(a.ruleId, a.camId); f[a.check ? (a.verdict === 'suspicious' ? 'checksConfirmed' : 'checksFalse') : a.verdict === 'suspicious' ? 'confirmed' : 'falseAlarms']++; }
    if (a.check) { checks++; continue; }
    const rule = a.ruleId && db.rules.find(r => r.id === a.ruleId);
    const key = a.ruleId || a.kind;
    for (const r of [total, ruleRow(key, { key, name: rule?.name || (a.kind === 'face' ? 'Watchlist faces' : a.kind === 'plate' ? 'Watchlist plates' : a.title) }),
      camRow(a.camId, { camId: a.camId, name: db.cameras.find(c => c.id === a.camId)?.name || 'Deleted camera' }), shiftRows.get(shiftOf(a.time, shifts)), dayRows.get(dayOf(a.time))]) r?.add(a, held);
    if (a.status === 'open' && now - sentAt(a) > OPEN_LONG_MS) openLong++;
  }
  // The looks' counts of these days (openrouter.js countLook), of the cameras that count.
  const usage = siteUsage(site).byDay;
  for (const d of dayList) for (const [ruleId, byCam] of Object.entries(usage[d]?.funnel || {})) for (const [camId, c] of Object.entries(byCam)) {
    if (cams && !cams.has(camId)) continue;
    const f = funnelRow(ruleId, camId);
    for (const [k, n] of Object.entries(c)) if (k.startsWith('cue:')) f.cues[k.slice(4)] = (f.cues[k.slice(4)] || 0) + n; else if (k in f) f[k] += n;
  }
  const ruleName = id => db.rules.find(r => r.id === id)?.name || 'Deleted rule', camName = id => db.cameras.find(c => c.id === id)?.name || 'Deleted camera';
  const funnelRows = [...funnel.values()].filter(f => f.looks || f.local || f.alerts || f.checks).map(f => ({ ...f, name: ruleName(f.ruleId), camName: camName(f.camId) }))
    .sort((x, y) => x.name.localeCompare(y.name) || y.looks - x.looks);
  const byRule = [...rules.values()].map(r => r.done()).sort((x, y) => y.alerts - x.alerts);
  const byCam = [...camRows.values()].map(r => r.done()).sort((x, y) => y.alerts - x.alerts);
  const totals = { ...total.done(), checks };
  // What needs attention, most useful first; each says what to do about it.
  const attention = [];
  const pct = n => `${Math.round(n * 100)}%`;
  for (const r of byRule) if (r.reviewed >= FALSE_MIN && r.falseRate >= FALSE_RATE)
    attention.push({ level: 'warn', href: '#rules', text: `${r.name}: ${r.falseAlarms} of its ${r.reviewed} reviewed alerts were false alarms (${pct(r.falseRate)}). Narrow the rule's wording, its zones or its cameras in Alert Rules.` });
  for (const r of byCam) if (r.reviewed >= FALSE_MIN && r.falseRate >= FALSE_RATE)
    attention.push({ level: 'warn', text: `${r.name}: ${r.falseAlarms} of the ${r.reviewed} reviewed alerts of this camera were false alarms (${pct(r.falseRate)}). Check the zones and the rules it is ticked in.` });
  if (openLong) attention.push({ level: 'warn', href: '#alerts', text: `${openLong} alert${openLong === 1 ? ' has' : 's have'} been open for more than a day. Mark each Not suspicious or Suspicious, or resolve it.` });
  if (totals.alerts >= REVIEW_MIN && totals.reviewed / totals.alerts < REVIEW_LOW)
    attention.push({ level: 'info', text: `Only ${pct(totals.reviewed / totals.alerts)} of the alerts were marked Not suspicious or Suspicious, so the false-alarm rates are rough. An alert marked Not suspicious also tells the AI, for 7 days, that the same situation is normal on that camera for that rule.` });
  // The AI cost behind the alerts, day by day (openrouter.js counters; the page shows it to administrators only).
  const ai = dayList.map(d => { const u = usage[d] || {}, n = dayRows.get(d).alerts; return { day: d, calls: u.calls || 0, cost: u.cost || 0, alerts: n, perAlert: n ? (u.cost || 0) / n : null }; });
  return {
    from, first, days: dayList, totals, byRule, byCam, byShift: [...shiftRows.values()].map(r => r.done()), byDay: [...dayRows.values()].map(r => r.done()),
    attention, ai, funnel: funnelRows, pos: posReport(site, from, id => !cams || cams.has(id), !cams)
  };
}
