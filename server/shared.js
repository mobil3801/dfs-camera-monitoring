// One piece of work per key, whoever asks for it: the server's one guard against doing (and paying for) the same
// thing twice because several users, tabs or devices asked at the same moment. once(key, fn, ttlMs):
//  - while fn runs for a key, every further caller gets that same promise (joined), and
//  - for ttlMs after it resolved, callers get its result without running anything (reused; 0 = not kept).
// A failure is never kept: the next caller tries again. The result is shared, so callers must not change it.
// Used by every AI call (openrouter.js chat), Analyze now and the rule reader (analyzer.js), AI Search, incident
// reports and Analytics (api.js), the model list (openrouter.js) and one-off frame grabs (stream.js latestFrame).
import crypto from 'node:crypto';

const flights = new Map(); // key -> the promise of the work that is running
const kept = new Map();    // key -> { until, value }
// Since the server started: callers that got a running call's result, and callers that got a kept one.
export const sharedStats = { joined: 0, reused: 0 };

export function once(key, fn, ttlMs = 0) {
  const hit = kept.get(key);
  if (hit) { if (hit.until > Date.now()) { sharedStats.reused++; return Promise.resolve(hit.value); } kept.delete(key); }
  const running = flights.get(key);
  if (running) { sharedStats.joined++; return running; }
  const p = (async () => fn())().then(value => {
    if (ttlMs > 0) {
      if (kept.size > 500) { const now = Date.now(); for (const [k, v] of kept) if (v.until <= now) kept.delete(k); }
      kept.set(key, { until: Date.now() + ttlMs, value });
    }
    return value;
  }).finally(() => flights.delete(key));
  flights.set(key, p);
  return p;
}

// A short key for any values (texts, numbers, objects, image buffers): equal values give the same key.
export function digest(...parts) {
  const h = crypto.createHash('sha1');
  for (const p of parts) { h.update(Buffer.isBuffer(p) ? p : JSON.stringify(p) ?? ''); h.update('\0'); }
  return h.digest('hex');
}

// The host an address names, lower case: "rtsp://user:pw@10.0.0.5:554/s1", "10.0.0.5:554" and "10.0.0.5" all give
// "10.0.0.5" ('' when there is no address). The user and password end at the last @ before the path, the query or the
// fragment, as fetch and ffmpeg read an address: "https://other.example#@api.example.com" names other.example.
export function hostOf(address) {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/?#\\]*@)?(\[[^\]]*\]|[^:/?#\\]*)/i.exec(String(address ?? '').trim());
  return (m?.[1] || '').toLowerCase();
}
// A stored secret (a password, an API key) belongs to the host it was saved for. A form keeps it by sending its
// field back blank or masked; that holds only while the host stays the same, so nobody who may change an address
// can have the secret sent to a server of their own. Asked by every place that keeps one: camera URLs (brands.js
// unmaskUrl), recorders and AI providers (api.js, providers.js) and the mail server (admin.js).
export const sameHost = (oldAddress, newAddress) => hostOf(oldAddress) === hostOf(newAddress);
// A stored key as the pages see it: masked, with its last 4 characters ('' = none saved). A form that sends it back
// so (or blank) keeps the saved one (sameHost).
export const masked = key => key ? '********' + String(key).slice(-4) : '';
export const isMasked = v => String(v ?? '').startsWith('********');

// A text field of a request, whatever type was sent, without the spaces around it (text), and at most max characters
// of it (str). The one way the routes read one (accounts.js, admin.js, api.js, pos.js, servers.js).
export const text = v => String(v ?? '').trim();
export const str = (v, max = 200) => text(v).slice(0, max);
// Are two secrets the same text: compared by their hashes in constant time, so the answer's timing tells nothing of
// where they differ (the setup code and the old single login: accounts.js, auth.js).
const sha256 = v => crypto.createHash('sha256').update(String(v)).digest();
export const sameText = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

// fn over every item, at most n at a time; the results in the items' order.
export async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
// A whole number from a request or a setting, within lo-hi (lo when it is not a number).
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v)) || lo));
// One page of a list, the one way the server pages a list (the Admin Panel's users and logs, Vehicles; the page's
// side is core.js pager): q.page (from 1, kept within the pages there are) and q.limit (default def, at most max).
export const paged = (list, q, def = 25, max = 200) => {
  const limit = clamp(q.limit || def, 1, max), pages = Math.max(1, Math.ceil(list.length / limit)), page = clamp(q.page || 1, 1, pages);
  return { total: list.length, page, pages, limit, items: list.slice((page - 1) * limit, page * limit) };
};
