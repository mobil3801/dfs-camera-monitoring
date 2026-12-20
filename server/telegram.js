// Telegram, beyond the alert message itself (events.js notifyAlert sends that, with its snapshot):
// - buttons under each alert's message (alertButtons): Suspicious, Not suspicious and On it. A press marks the alert
//   exactly as the Alerts page does (alerts.js setVerdict, setAck), in its activity as "Telegram: <who pressed>", and
//   every open console shows it at once. Only presses in the site's own chat (its notifications' telegramChatId)
//   count: anyone in that chat can answer the store's alerts, as anyone at its consoles can.
// - the alert's video clip, as a reply to its message once the clip is saved (sendClip, clips.js), without a ring:
//   a phone shows what happened in the seconds around the alert without opening the console.
// The presses are read by asking Telegram for them (getUpdates, long polling: one open request per bot), so no
// public address or webhook needs to be set up. A bot that has a webhook set elsewhere answers 409: it is then asked
// again every minute, and the alerts are still sent with their buttons. Never throws.
import fs from 'node:fs';
import path from 'node:path';
import { db, saveDb, siteSettings } from './db.js';
import { VIDEOS_DIR } from './config.js';
import { broadcast } from './events.js';
import { fmtT } from '../public/js/time.js';

const API = 'https://api.telegram.org/bot';
const POLL_SEC = 50, RETRY_MS = 10e3, CONFLICT_MS = 60e3, CLIP_MAX_BYTES = 45e6; // Telegram takes videos up to 50 MB from a bot
const VERDICTS = { s: ['suspicious', 'Marked suspicious'], n: ['safe', 'Marked not suspicious'] };

const call = (token, method, body, timeoutMs = 15000) => fetch(API + token + '/' + method, body instanceof FormData
  ? { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs) }
  : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });

// The buttons under an alert's message (callback data: 'v:s:<id>', 'v:n:<id>', 'ack:<id>'; at most 64 bytes).
export const alertButtons = a => ({ inline_keyboard: [[{ text: 'Suspicious', callback_data: `v:s:${a.id}` }, { text: 'Not suspicious', callback_data: `v:n:${a.id}` }], [{ text: 'On it', callback_data: `ack:${a.id}` }]] });
// The message Telegram stored for an alert (its answer to sendPhoto / sendMessage): kept on the alert (alert.tg:
// { chat, msg }), for its buttons and its clip.
export function noteSent(a, chat, reply) {
  const msg = reply?.result?.message_id;
  if (!msg || !db.alerts.includes(a)) return;
  a.tg = { chat: String(chat), msg };
  saveDb();
  // A clip that was saved before Telegram answered (a late alert's is cut at once) follows its message now.
  if (a.clip?.status === 'saved') sendClip(a);
}

// The alert's video clip, as a reply to its message (once). Called when the clip is saved (clips.js).
export async function sendClip(a) {
  try {
    const n = siteSettings(a.siteId).notifications;
    if (!a.tg || a.tg.clip || a.clip?.status !== 'saved' || !n.telegramToken || String(n.telegramChatId) !== a.tg.chat) return;
    const file = path.join(VIDEOS_DIR, a.clip.file);
    if (!fs.existsSync(file) || fs.statSync(file).size > CLIP_MAX_BYTES) return;
    a.tg.clip = true; saveDb();
    const cam = db.cameras.find(c => c.id === a.camId), fd = new FormData();
    fd.append('chat_id', a.tg.chat); fd.append('reply_to_message_id', String(a.tg.msg)); fd.append('disable_notification', 'true'); fd.append('supports_streaming', 'true');
    fd.append('caption', `Video clip · ${cam?.name || ''} · ${fmtT(a.time)} (${a.clip.seconds} s)`);
    fd.append('video', new Blob([fs.readFileSync(file)], { type: 'video/mp4' }), 'alert.mp4');
    const r = await call(n.telegramToken, 'sendVideo', fd, 60e3);
    if (!r.ok) console.warn('[telegram] clip not sent:', `HTTP ${r.status}`);
  } catch (e) { console.warn('[telegram] clip not sent:', e.message); }
}

// A press of an alert's button (cq: Telegram's callback_query) in the chat of a site that sends with this bot.
// alerts.js is loaded here, when a button is pressed: events.js imports this module, and alerts.js imports events.js.
async function onPress(token, cq) {
  const [kind, v, id] = String(cq.data || '').split(':'), alertId = kind === 'ack' ? v : id;
  if (kind === 'done') return call(token, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {}); // the decided alert's label
  const { alertOut, setAck, setVerdict } = await import('./alerts.js');
  const a = db.alerts.find(x => x.id === alertId), n = a && siteSettings(a.siteId).notifications;
  const answer = text => call(token, 'answerCallbackQuery', { callback_query_id: cq.id, text }).catch(() => {});
  if (!a || n.telegramToken !== token || String(cq.message?.chat?.id) !== String(n.telegramChatId)) return answer('This alert is no longer here.');
  const who = `Telegram: ${cq.from?.username ? '@' + cq.from.username : [cq.from?.first_name, cq.from?.last_name].filter(Boolean).join(' ') || 'someone'}`;
  let done = '';
  if (kind === 'v' && VERDICTS[v]) { if (a.verdict !== VERDICTS[v][0]) setVerdict(a, VERDICTS[v][0], who); done = VERDICTS[v][1]; }
  else if (kind === 'ack') { setAck(a, true, who); done = `${a.ack?.by || who} is on it`; }
  if (!done) return answer('');
  saveDb(); broadcast('alert-update', alertOut(a));
  await answer(done);
  // A verdict closes the alert: its buttons give way to what was decided, and by whom.
  if (kind === 'v') call(token, 'editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [[{ text: `${done} · ${who.replace('Telegram: ', '')}`, callback_data: 'done' }]] } }).catch(() => {});
}

// One long-polling loop per bot token that a site sends alerts with (bots: token -> { offset, stop }), started and
// stopped as the sites' notification settings change (looked at every minute).
const bots = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms).unref?.());
async function poll(token, bot) {
  while (!bot.stop) {
    try {
      const r = await call(token, 'getUpdates', { offset: bot.offset, timeout: POLL_SEC, allowed_updates: ['callback_query'] }, (POLL_SEC + 10) * 1000);
      if (r.status === 409 || r.status === 401 || r.status === 404) { if (!bot.warned) console.warn(`[telegram] presses of the alert buttons cannot be read (HTTP ${r.status}${r.status === 409 ? ': the bot has a webhook set elsewhere' : ''}); asked again every minute`); bot.warned = true; await sleep(CONFLICT_MS); continue; }
      const j = await r.json();
      // Refused or failing (a flood limit, Telegram's own trouble): asked again after the pause it names, never at once.
      if (!r.ok || !j.ok) { await sleep(Math.min(CONFLICT_MS, Number(j.parameters?.retry_after) * 1000 || RETRY_MS)); continue; }
      bot.warned = false;
      for (const u of j.result || []) { bot.offset = u.update_id + 1; if (u.callback_query) await onPress(token, u.callback_query).catch(e => console.warn('[telegram] button:', e.message)); }
    } catch { await sleep(RETRY_MS); }
  }
}
function reconcileBots() {
  const want = new Set(db.sites.map(s => siteSettings(s.id).notifications).filter(n => n.telegramToken && n.telegramChatId).map(n => n.telegramToken));
  for (const [token, bot] of bots) if (!want.has(token)) { bot.stop = true; bots.delete(token); }
  for (const token of want) if (!bots.has(token)) { const bot = { offset: 0, stop: false }; bots.set(token, bot); poll(token, bot); }
}
export function startTelegram() {
  reconcileBots();
  setInterval(reconcileBots, 60e3).unref();
}
