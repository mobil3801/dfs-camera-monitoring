// New York time: the one clock of the whole project. Every date and time a person reads (pages, alert messages,
// emails, AI prompts, log lines) and every day boundary (rule schedules, Analytics, AI usage days, date filters)
// comes from here, whatever zone the viewer's device or the server's own clock is set to. Stored times stay what
// they are, milliseconds since 1970 (Date.now()).
// The server imports this same file (server/*.js: '../public/js/time.js') and makes ZONE its process's time zone
// (server/config.js); scripts/setup-server.sh reads ZONE from the line below for the server's own clock and the
// containers. No DOM, no imports: it runs in the browser and in Node.js alike.
export const ZONE = 'America/New_York';
export const ZONE_NAME = 'New York time';

const two = n => String(n).padStart(2, '0');
const partsFmt = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
// Minutes New York is ahead of UTC at a moment (-300 in winter, -240 in summer). The offset only ever changes on a
// full UTC hour, so one answer per hour is kept: a report over months of records asks Intl a few thousand times.
const offsets = new Map();
export function offsetOf(ms) {
  const hour = Math.floor(ms / 3600e3);
  let o = offsets.get(hour);
  if (o === undefined) {
    const p = {}; for (const { type, value } of partsFmt.formatToParts(hour * 3600e3)) p[type] = +value;
    o = (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - hour * 3600e3) / 60e3;
    if (offsets.size > 20000) offsets.clear();
    offsets.set(hour, o);
  }
  return o;
}

// The New York clock at a moment: { date: 'YYYY-MM-DD', year, month (1-12), day, hour (0-23), minute, second,
// weekday (0 = Sunday), offset (minutes ahead of UTC) }.
export function clock(ms = Date.now()) {
  ms = +ms;
  const offset = offsetOf(ms), d = new Date(ms + offset * 60e3);
  return { date: d.toISOString().slice(0, 10), year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), weekday: d.getUTCDay(), offset };
}

// Days are New York calendar days, written 'YYYY-MM-DD' (what <input type="date"> holds).
export const dayOf = (ms = Date.now()) => clock(ms).date;
export const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
// The moment a New York clock reads a day and a time ('HH:MM', what <input type="time"> holds), and the first and the
// last millisecond of a day. A day is 23 or 25 hours long when the clocks change.
export function dayTime(day, hm = '00:00') {
  const [y, m, d] = day.split('-').map(Number), [h, mi] = String(hm).split(':').map(Number), utc = Date.UTC(y, m - 1, d, h || 0, mi || 0);
  return utc - offsetOf(utc - offsetOf(utc) * 60e3) * 60e3;
}
export const dayStart = day => dayTime(day);
export const dayEnd = day => dayStart(addDays(day, 1)) - 1;
// The quick ranges of days every date filter offers (core.js quickDays), as [first day, last day] counted from
// today: a week runs from Monday, and this week and this month end today.
export const DAY_RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['lastweek', 'Last week'], ['month', 'This month']];
export function dayRange(k, today = dayOf()) {
  const [y, m, d] = today.split('-').map(Number), monday = addDays(today, -((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7)), yesterday = addDays(today, -1);
  return { today: [today, today], yesterday: [yesterday, yesterday], week: [monday, today], lastweek: [addDays(monday, -7), addDays(monday, -1)], month: [today.slice(0, 8) + '01', today] }[k];
}
// The UTC day, week (from Monday) or month a moment falls in, by its first millisecond: the periods an outside
// service counts in (OpenRouter's spend of today, this week, this month), so a page can say in New York time where
// they start and end ('since Sun, Dec 13, 7:00 PM EST').
export function utcStart(unit, ms = Date.now()) {
  const d = new Date(+ms), day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return unit === 'month' ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) : unit === 'week' ? day - (d.getUTCDay() + 6) % 7 * 864e5 : day;
}

// '2026-12-14T09:05:33-05:00': log lines. fileStamp: the same moment for a file or folder name, '2026-12-14T09-05-33'.
export function stamp(ms = Date.now()) {
  const c = clock(ms), o = Math.abs(c.offset);
  return `${c.date}T${two(c.hour)}:${two(c.minute)}:${two(c.second)}${c.offset < 0 ? '-' : '+'}${two(Math.floor(o / 60))}:${two(o % 60)}`;
}
export const fileStamp = (ms = Date.now()) => stamp(ms).slice(0, 19).replace(/:/g, '-');

// What people read. fmt 'Dec 14, 9:05 AM' · fmtT '9:05:33 AM' · fmtHM '9:05 AM' · fmtD 'Dec 14, 2026' ·
// fmtFull 'Mon, Dec 14, 2026, 9:05:33 AM EST' (messages that leave the console and AI prompts: they name the zone) ·
// fmtDay('2026-12-14') 'Dec 14' (a chart's day) · fmtWD 'Mon, Dec 14' and fmtHMZ '9:05 AM EST' (the sidebar's clock) ·
// fmtSpan(from, to) 'Dec 14, 9:05 AM – 9:40 AM' (within one day; else both in full, one moment alone as fmt) ·
// fmtDayLong('2026-12-14') 'Mon, Dec 14, 2026' (a day picked in a date field, core.js dateField).
const text = options => { const f = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, ...options }); return (ms = Date.now()) => f.format(ms); };
export const fmt = text({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const fmtT = text({ hour: 'numeric', minute: '2-digit', second: '2-digit' });
export const fmtHM = text({ hour: 'numeric', minute: '2-digit' });
export const fmtD = text({ month: 'short', day: 'numeric', year: 'numeric' });
export const fmtWD = text({ weekday: 'short', month: 'short', day: 'numeric' });
export const fmtHMZ = text({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
export const fmtFull = text({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const dayText = text({ month: 'short', day: 'numeric' });
export const fmtDay = day => dayText(dayStart(day) + 12 * 3600e3);
const dayLongText = text({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
export const fmtDayLong = day => dayLongText(dayStart(day) + 12 * 3600e3);
export const fmtSpan = (from, to) => from >= to ? fmt(to) : `${fmt(from)} – ${dayOf(from) === dayOf(to) ? fmtHM(to) : fmt(to)}`;
