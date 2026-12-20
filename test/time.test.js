// New York time (public/js/time.js), the project's one clock: the same answers whatever zone this machine is set
// to, in winter, in summer and on the two days a year the clocks change. Also the two server pieces built on it:
// an alert rule's hours and an email's Date header. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-time-test-'));
process.env.DATA_DIR = DATA;
const { ZONE, clock, offsetOf, dayOf, addDays, dayStart, dayEnd, dayTime, stamp, fileStamp, fmt, fmtT, fmtHM, fmtD, fmtFull, fmtDay, fmtWD, fmtHMZ, fmtSpan, utcStart } = await import('../public/js/time.js');
const { scheduleActive } = await import('../server/analyzer.js');
const { mailDate } = await import('../server/mail.js');

// The server modules keep timers and worker threads of their own: the test ends the process itself.
after(() => setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200));

const utc = (...a) => Date.UTC(...a);
const plain = s => s.replace(/\u202f/g, ' '); // newer ICU puts a narrow space before AM/PM
const WINTER = utc(2026, 11, 14, 14, 5, 33); // Mon Dec 14 2026, 9:05:33 AM EST
const SUMMER = utc(2026, 6, 4, 3, 30, 0);    // Fri Jul 3 2026, 11:30:00 PM EDT (already Jul 4 in UTC)

test('the server process runs in New York time', () => {
  assert.equal(ZONE, 'America/New_York');
  assert.equal(process.env.TZ, ZONE); // server/config.js
  assert.equal(new Date(WINTER).getHours(), 9);
});

test('the clock: date, hour, weekday and offset, winter and summer', () => {
  assert.deepEqual(clock(WINTER), { date: '2026-12-14', year: 2026, month: 12, day: 14, hour: 9, minute: 5, second: 33, weekday: 1, offset: -300 });
  assert.deepEqual(clock(SUMMER), { date: '2026-07-03', year: 2026, month: 7, day: 3, hour: 23, minute: 30, second: 0, weekday: 5, offset: -240 });
  assert.equal(dayOf(SUMMER), '2026-07-03');
  assert.equal(dayOf(new Date(WINTER)), '2026-12-14'); // a Date works like its milliseconds
});

test('the clocks change at 2 AM New York time', () => {
  // Spring forward, Mar 8 2026: 1:59:59 AM EST is followed by 3:00:00 AM EDT.
  assert.equal(offsetOf(utc(2026, 2, 8, 6, 59, 59)), -300);
  assert.equal(clock(utc(2026, 2, 8, 6, 59, 59)).hour, 1);
  assert.equal(clock(utc(2026, 2, 8, 7, 0, 0)).hour, 3);
  // Fall back, Nov 1 2026: 1:59:59 AM EDT is followed by 1:00:00 AM EST.
  assert.equal(stamp(utc(2026, 10, 1, 5, 59, 59)), '2026-11-01T01:59:59-04:00');
  assert.equal(stamp(utc(2026, 10, 1, 6, 0, 0)), '2026-11-01T01:00:00-05:00');
});

test('a day runs from New York midnight to midnight, also when it is 23 or 25 hours long', () => {
  assert.equal(dayStart('2026-12-14'), utc(2026, 11, 14, 5));
  assert.equal(dayEnd('2026-12-14'), utc(2026, 11, 15, 5) - 1);
  assert.equal(dayStart('2026-07-03'), utc(2026, 6, 3, 4));
  for (const [day, hours] of [['2026-03-07', 24], ['2026-03-08', 23], ['2026-03-09', 24], ['2026-10-31', 24], ['2026-11-01', 25], ['2026-11-02', 24]]) {
    assert.equal((dayEnd(day) + 1 - dayStart(day)) / 3600e3, hours, day);
    assert.equal(dayOf(dayStart(day)), day); assert.equal(dayOf(dayEnd(day)), day);
    assert.equal(clock(dayStart(day)).hour, 0);
  }
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2026-11-01', 1), '2026-11-02'); // across the 25-hour day
});

test('a day and a time of day are the moment a New York clock reads them, also on the days the clocks change', () => {
  assert.equal(dayTime('2026-12-20', '03:07'), utc(2026, 11, 20, 8, 7));
  assert.equal(dayTime('2026-07-03', '23:59'), utc(2026, 6, 4, 3, 59));
  assert.equal(dayTime('2026-03-08', '03:30'), utc(2026, 2, 8, 7, 30)); // just after spring forward (EDT)
  assert.equal(dayTime('2026-03-08', '01:30'), utc(2026, 2, 8, 6, 30)); // just before it (EST)
  assert.equal(dayTime('2026-12-14'), dayStart('2026-12-14'));
});

test('what people read', () => {
  assert.equal(plain(fmt(WINTER)), 'Dec 14, 9:05 AM');
  assert.equal(plain(fmtT(WINTER)), '9:05:33 AM');
  assert.equal(plain(fmtHM(SUMMER)), '11:30 PM');
  assert.equal(fmtD(SUMMER), 'Jul 3, 2026');
  assert.equal(plain(fmtFull(WINTER)), 'Mon, Dec 14, 2026, 9:05:33 AM EST');
  assert.equal(plain(fmtFull(SUMMER)), 'Fri, Jul 3, 2026, 11:30:00 PM EDT');
  assert.equal(fmtWD(SUMMER), 'Fri, Jul 3');
  assert.equal(plain(fmtHMZ(WINTER)), '9:05 AM EST');
  assert.equal(fmtDay('2026-11-01'), 'Nov 1');
  assert.equal(plain(fmtSpan(WINTER, WINTER + 35 * 60e3)), 'Dec 14, 9:05 AM – 9:40 AM');
  assert.equal(plain(fmtSpan(WINTER - 864e5, WINTER)), 'Dec 13, 9:05 AM – Dec 14, 9:05 AM');
  assert.equal(plain(fmtSpan(WINTER, WINTER)), 'Dec 14, 9:05 AM');
  assert.equal(stamp(WINTER), '2026-12-14T09:05:33-05:00');
  assert.equal(fileStamp(SUMMER), '2026-07-03T23-30-00');
});

test("OpenRouter's UTC day, week and month, said in New York time", () => {
  assert.equal(utcStart('day', WINTER), utc(2026, 11, 14));
  assert.equal(`${fmtWD(utcStart('day', WINTER))}, ${plain(fmtHMZ(utcStart('day', WINTER)))}`, 'Sun, Dec 13, 7:00 PM EST');
  assert.equal(utcStart('week', WINTER), utc(2026, 11, 14)); // a Monday
  assert.equal(utcStart('month', WINTER), utc(2026, 11, 1));
  assert.equal(utcStart('day', SUMMER), utc(2026, 6, 4)); // Jul 4 in UTC is still Jul 3, 8 PM in New York
  assert.equal(plain(fmtHMZ(utcStart('day', SUMMER))), '8:00 PM EDT');
  assert.equal(utcStart('week', SUMMER), utc(2026, 5, 29));
  assert.equal(utcStart('month', SUMMER), utc(2026, 6, 1));
});

test("an alert rule's hours are New York hours", () => {
  const night = { schedule: { mode: 'hours', start: '22:00', end: '06:00' } }, day = { schedule: { mode: 'hours', start: '09:00', end: '17:00' } };
  assert.equal(scheduleActive(night, SUMMER), true);   // 11:30 PM
  assert.equal(scheduleActive(night, WINTER), false);  // 9:05 AM
  assert.equal(scheduleActive(day, WINTER), true);
  assert.equal(scheduleActive(day, utc(2026, 11, 14, 22, 0, 0)), false); // 5:00 PM: the end is not included
  assert.equal(scheduleActive({ schedule: { mode: 'always' } }, WINTER), true);
  assert.equal(scheduleActive({}, WINTER), true);
});

test("an email's Date header", () => {
  assert.equal(mailDate(WINTER), 'Mon, 14 Dec 2026 09:05:33 -0500');
  assert.equal(mailDate(SUMMER), 'Fri, 03 Jul 2026 23:30:00 -0400');
});
