// Server-Sent Events bus to the browser, plus outbound alert notifications (webhook, Telegram).
import { siteSettings } from './db.js';
import { sevRank, BUILD } from './config.js';

const clients = new Set();

export function sseHandler(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  // hello: the code this server runs. A page that was loaded from other code reloads itself (app.js startEvents).
  res.write(`retry: 3000\n\nevent: hello\ndata: ${JSON.stringify({ build: BUILD })}\n\n`);
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

export function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(msg);
}

// Fan an alert out to the external channels of its site's notification settings. Never throws.
// only: the channels a rule's text asked for ({ telegram, webhook }); they are used whatever the minimum severity.
// Resolves to what was tried: [{ channel: 'webhook' | 'telegram', ok, error }] (the test alert shows it).
export async function notifyAlert(alert, cam, site, jpeg, only = null) {
  const n = siteSettings(alert.siteId).notifications;
  if (!only && sevRank(alert.severity) < sevRank(n.minSeverity)) return [];
  const text = `[${alert.severity.toUpperCase()}] ${alert.title}\n${site?.name || ''} · ${cam?.name || ''}\n${new Date(alert.time).toLocaleString()}\n${alert.summary || ''}`;
  const jobs = [], channels = [];
  const send = (channel, job) => { channels.push(channel); jobs.push(job); };
  if (n.webhookUrl && (!only || only.webhook)) send('webhook', fetch(n.webhookUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ type: 'alert', text, alert, camera: cam && { id: cam.id, name: cam.name }, site: site && { id: site.id, name: site.name } })
  }));
  if (n.telegramToken && n.telegramChatId && (!only || only.telegram)) {
    const base = `https://api.telegram.org/bot${n.telegramToken}`;
    if (jpeg) {
      const fd = new FormData();
      fd.append('chat_id', n.telegramChatId); fd.append('caption', text.slice(0, 1000));
      fd.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'alert.jpg');
      send('telegram', fetch(`${base}/sendPhoto`, { method: 'POST', body: fd, signal: AbortSignal.timeout(15000) }));
    } else {
      send('telegram', fetch(`${base}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: n.telegramChatId, text }), signal: AbortSignal.timeout(15000) }));
    }
  }
  const results = (await Promise.allSettled(jobs)).map((r, i) => ({ channel: channels[i], ok: r.status === 'fulfilled' && r.value.ok, error: r.status === 'rejected' ? r.reason?.message || 'failed' : r.value.ok ? '' : `HTTP ${r.value.status}` }));
  results.filter(r => !r.ok).forEach(r => console.warn('[notify] delivery failed:', r.channel, r.error));
  return results;
}
