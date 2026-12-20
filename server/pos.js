// The POS feed: the store's cash register system (POS) sends its transactions here, and each one is kept with the
// cameras that see its register (Settings → POS, settings.pos.registers), so that
// - a look at such a camera is told that register's transactions just before its frame (posText, in the prompt),
//   for the rules about the register (aboutRegister): a drawer opened for a sale or a refund the POS shows is
//   register work, cash handled while the POS shows none is what to look at;
// - an exception (a no sale, a void, a refund...: settings.pos.exceptions) gets those cameras a look at once, with the
//   transaction as the look's reason (onException, set by analyzer.js). The AI decides, as at every look: an
//   exception is never an alert by itself;
// - Reports lists the exceptions, each with the look at its camera nearest in time and the alerts raised around it
//   (posReport).
// A connector (any program at the store that reads the POS's journal or its API) sends JSON:
//   POST /api/pos/transactions   Authorization: Bearer <the site's POS token>
//   { "transactions": [{ "id": "R1-1043", "time": "2026-12-19T15:41:20-05:00", "register": "1", "type": "no_sale",
//     "amount": 0, "cashier": "Sam", "payment": "cash", "items": 0, "text": "NO SALE" }] }
// One transaction alone, or a bare array of them, is taken too. time: ISO 8601 or milliseconds (or seconds) since
// 1970, none = now; type: a key of public/js/pos.js POS_TYPES, or the POS's own word for it (posType). A
// transaction whose id the site already has is taken once, so a connector may send again what it is not sure arrived.
// It costs no AI call of its own: an exception's look is one AI call, on a camera an enabled alert rule watches.
import crypto from 'node:crypto';
import { db, observations, posLog, savePos, siteSettings, uid } from './db.js';
import { ALERT_DAYS } from './config.js';
import { fmtT } from '../public/js/time.js';
import { POS_TYPES, posAmount } from '../public/js/pos.js';

export const POS_KEYS = Object.keys(POS_TYPES);
const MAX_BATCH = 2000;             // transactions in one request
const MAX_ITEMS = 100000;           // transactions kept, every site together (the oldest go first)
const AFTER_MS = 15e3;              // a look is told the transactions of up to this long after its frame too (the POS records a sale when it is paid)
const LINES = 12;                   // transactions in one look's prompt, the newest
const LOOK_FRESH_MS = 120e3;        // an exception older than this when it arrives (a batch sent late) gets no look
const LOOK_BEFORE_MS = 10e3, LOOK_AFTER_MS = 60e3; // Reports: the look at the camera that belongs to an exception
const ALERT_NEAR_MS = 120e3;        // Reports: alerts of the register's cameras this close to an exception

// The POS's own words for a type, read as the nearest key ('other' for none of them). The order matters: "no sale"
// before "sale", "voided sale" is a void.
const WORDS = [
  ['no_sale', /no[\s_-]*sale|nosale/], ['void', /void|line[\s_-]*(delete|correct)|item[\s_-]*(delete|correct)|correction/],
  ['refund', /refund|return/], ['cancel', /cancel|abort/], ['paid_out', /paid[\s_-]*out|pay[\s_-]*out/], ['paid_in', /paid[\s_-]*in|pay[\s_-]*in/],
  ['price_override', /override|price[\s_-]*change/], ['discount', /discount|coupon|markdown/], ['drawer_open', /drawer|till[\s_-]*open/],
  ['sale', /sale|sold|purchase|tender|payment|transaction/]
];
export function posType(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (POS_KEYS.includes(s)) return s;
  return (WORDS.find(([, re]) => re.test(s)) || ['other'])[0];
}
// When a transaction happened, in ms: ISO 8601, ms or s since 1970 (a number under 1e11 is seconds), none = now; NaN when unreadable.
function timeOf(v, now) {
  if (v === undefined || v === null || v === '') return now;
  const n = typeof v === 'number' ? v : /^\d+(\.\d+)?$/.test(String(v).trim()) ? Number(v) : Date.parse(String(v));
  return !Number.isFinite(n) ? NaN : n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}
const text = (v, max) => String(v ?? '').trim().slice(0, max);
// A register's name as transactions and the camera list are matched on: its own letters, case left out.
export const sameRegister = (a, b) => text(a, 40).toLowerCase() === text(b, 40).toLowerCase();
// One transaction as it is kept, or the reason it is not taken (a string).
function readTx(x, siteId, now) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return 'not a transaction (a JSON object)';
  const t = timeOf(x.time ?? x.t ?? x.timestamp, now);
  if (!Number.isFinite(t)) return `time "${text(x.time, 40)}" is not a date and time`;
  if (t < now - ALERT_DAYS * 864e5 || t > now + 864e5) return `time ${new Date(t).toISOString()} is outside the last ${ALERT_DAYS} days`;
  const amount = Number(x.amount ?? x.total), items = Math.round(Number(x.items ?? x.itemCount));
  return {
    id: uid('t_'), siteId, t, at: now, ext: text(x.id ?? x.transactionId, 80), register: text(x.register ?? x.terminal ?? x.till, 40) || '1', type: posType(x.type ?? x.kind ?? x.event),
    amount: Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0, items: Number.isFinite(items) && items > 0 ? items : 0,
    cashier: text(x.cashier ?? x.employee ?? x.operator, 60), payment: text(x.payment ?? x.tender, 30), text: text(x.text ?? x.description, 200)
  };
}
// A token compared without telling how much of it matched.
const sameToken = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// A new POS token for a site (api.js PUT /settings, pos.newToken).
export const newPosToken = () => 'pos_' + crypto.randomBytes(24).toString('base64url');

// What an exception asks of the analyzer (analyzer.js sets it with onException), so this module needs nothing from it.
let lookFor = () => false;
export const onException = fn => { lookFor = fn; };
// The cameras that see a register of a site (its settings' registers).
export const registerCams = (siteId, register) => [...new Set(siteSettings(siteId).pos.registers.filter(r => sameRegister(r.name, register)).map(r => r.camId))];
const isException = (tx, p = siteSettings(tx.siteId).pos) => p.exceptions.includes(tx.type);
const said = tx => `${POS_TYPES[tx.type]}${tx.amount ? ` of ${posAmount(tx.amount)}` : ''}${tx.payment ? ` (${tx.payment})` : ''} at register ${tx.register}${tx.cashier ? `, cashier ${tx.cashier}` : ''}, at ${fmtT(tx.t)}`;

// POST /api/pos/transactions (api.js, before the sign-in check: a connector has the site's token, not a session).
export function posIngest(req, res) {
  const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const site = token && db.sites.find(s => { const p = siteSettings(s.id).pos; return p.enabled && p.token && sameToken(p.token, token); });
  if (!site) return res.status(401).json({ error: 'Unknown POS token, or the POS feed of its site is off. Copy the token from Settings → POS of the site, with the feed on.' });
  const b = req.body, list = Array.isArray(b) ? b : Array.isArray(b?.transactions) ? b.transactions : [b];
  if (list.length > MAX_BATCH) return res.status(413).json({ error: `At most ${MAX_BATCH} transactions in one request.` });
  const now = Date.now(), have = new Set(posLog.items.filter(x => x.siteId === site.id && x.ext).map(x => x.ext)), taken = [], refused = [];
  let duplicates = 0;
  for (const [i, x] of list.entries()) {
    const tx = readTx(x, site.id, now);
    if (typeof tx === 'string') { refused.push(`#${i + 1}: ${tx}`); continue; }
    if (tx.ext && have.has(tx.ext)) { duplicates++; continue; }
    if (tx.ext) have.add(tx.ext);
    taken.push(tx);
  }
  if (taken.length) {
    // Newest first, also when a batch brings older transactions than the ones kept.
    posLog.items = [...taken, ...posLog.items].sort((x, y) => y.t - x.t);
    if (posLog.items.length > MAX_ITEMS) posLog.items.length = MAX_ITEMS;
    savePos();
    notifyPosExceptions(site.id, taken, now);
  }
  res.json({ ok: true, taken: taken.length, duplicates, refused: refused.slice(0, 20) });
}

// Shared by the POS ingest route and a dedicated site's configuration feed.
export function notifyPosExceptions(siteId, transactions, now = Date.now()) {
  const p = siteSettings(siteId).pos;
  for (const tx of transactions) {
    if (!isException(tx, p) || now - tx.t > LOOK_FRESH_MS) continue;
    for (const camId of registerCams(siteId, tx.register)) lookFor(camId, `the store's POS system just recorded: ${said(tx)}`);
  }
}
// The rules a register's transactions say something about: the cash rule, and every rule whose words are about the
// register (cash, the drawer, the till, sales, refunds, voids).
const REGISTER_WORDS = /\b(cash|money|register|drawer|till|sales?|refunds?|voids?|pos|cashiers?|transactions?)\b/i;
export const aboutRegister = rule => rule?.key === 'cash' || REGISTER_WORDS.test(rule?.prompt || '');
// What a look at a camera is told about the POS ('' for nothing): the transactions of the registers the camera sees,
// of the windowSec before the frame (and AFTER_MS after it), oldest first, or that there were none, when the
// site's feed is on and a rule of the look is about the register.
export function posText(cam, rules, t) {
  const p = siteSettings(cam.siteId).pos;
  if (!p.enabled || !rules.some(aboutRegister)) return '';
  const regs = [...new Set(p.registers.filter(r => r.camId === cam.id).map(r => r.name))];
  if (!regs.length) return '';
  const from = t - p.windowSec * 1000, to = t + AFTER_MS, out = [];
  for (const x of posLog.items) { // newest first
    if (x.t < from) break;
    if (x.t <= to && x.siteId === cam.siteId && regs.some(r => sameRegister(r, x.register))) { out.push(x); if (out.length >= LINES) break; }
  }
  const secs = x => { const s = Math.round((x.t - t) / 1000); return s >= 0 ? `${s} s after the frame` : `${-s} s before`; };
  const lines = out.reverse().map(x => `${fmtT(x.t)} (${secs(x)}): ${POS_TYPES[x.type]}${x.amount ? ` ${posAmount(x.amount)}` : ''}${x.payment ? ` ${x.payment}` : ''}${x.cashier ? `, cashier ${x.cashier}` : ''}`);
  return `The store's POS system (cash register records; facts, not guesses) for register ${regs.join(', ')} in the ${Math.round(p.windowSec / 60 * 10) / 10} minutes up to this frame: ${lines.length ? lines.join('; ') : 'no transaction at all'}. A drawer opened for a sale, a refund or a paid out the POS shows is register work; cash handled while the POS shows no such transaction, or right after a no sale or a void, is what to look at closely. The POS record is context, never evidence by itself: judge each rule by what this frame shows.`;
}

// Reports (reports.js): the site's transactions since `from` that the user may see (seesCam: their camera scope; a
// transaction of a register no camera of theirs sees is left out for a user without the whole site: whole), counted
// by type and cashier, and the latest exceptions, each with the cameras of its register, the look at one of them
// nearest after it (its frame and description; the look an exception asked for is one) and the alerts of those
// cameras around it. null when the site has never had the feed on.
export function posReport(siteId, from, seesCam, whole) {
  const p = siteSettings(siteId).pos;
  if (!p.enabled && !p.token) return null;
  const items = posLog.items.filter(x => x.siteId === siteId && x.t >= from && (whole || registerCams(siteId, x.register).some(seesCam)));
  const byType = {}, byCashier = {};
  for (const x of items) {
    byType[x.type] = (byType[x.type] || 0) + 1;
    if (!isException(x, p)) continue;
    const k = x.cashier || '(none given)';
    byCashier[k] = (byCashier[k] || 0) + 1;
  }
  const exceptions = items.filter(x => isException(x, p)).slice(0, 100).map(x => {
    const cams = registerCams(siteId, x.register).filter(seesCam);
    let after = null, before = null;
    // Newest first by when each look was made, which can be a look's time behind another's (the AI call of a second
    // camera of the register): the search ends a minute past the window, and the nearest is picked by time.
    for (const o of observations.items) {
      if (o.t < x.t - LOOK_BEFORE_MS - 60e3) break;
      if (o.t < x.t - LOOK_BEFORE_MS || o.t > x.t + LOOK_AFTER_MS || !cams.includes(o.camId)) continue;
      if (o.t >= x.t) { if (!after || o.t < after.t) after = o; } // the one nearest after it
      else if (!before || o.t > before.t) before = o;              // the one nearest before it
    }
    const look = after || before;
    const alerts = db.alerts.filter(a => cams.includes(a.camId) && Math.abs(a.time - x.t) <= ALERT_NEAR_MS).map(a => ({ id: a.id, title: a.title, time: a.time, verdict: a.verdict }));
    return { ...pick(x), cams, look: look && { id: look.id, t: look.t, camId: look.camId, frame: look.frame, description: look.description, cue: look.cue || '' }, alerts };
  });
  return { enabled: p.enabled, total: items.length, byType, byCashier, exceptions, registers: p.registers.length };
}
const pick = x => ({ id: x.id, t: x.t, register: x.register, type: x.type, amount: x.amount, cashier: x.cashier, payment: x.payment, text: x.text });

// Hourly: transactions older than ALERT_DAYS go, and those of a site that no longer exists (purge.js forgets them at once).
export function cleanupPos() {
  const cut = Date.now() - ALERT_DAYS * 864e5, sites = new Set(db.sites.map(s => s.id)), n = posLog.items.length;
  posLog.items = posLog.items.filter(x => x.t >= cut && sites.has(x.siteId));
  if (posLog.items.length !== n) { savePos(); console.log(`[pos] Deleted ${n - posLog.items.length} transactions older than ${ALERT_DAYS} days or of deleted sites.`); }
}
export function startPos() {
  cleanupPos();
  setInterval(cleanupPos, 3600e3).unref();
}

