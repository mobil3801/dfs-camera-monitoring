// The console's word to a site server (README "Site servers"). A site server has no user accounts: with every request
// the console sends who asks, with their permissions and the cameras they may see, signed with the key the two share
// (HMAC-SHA256). A word is good for one request: one method, path and query, for a minute, and one time (the site
// server remembers each word's number until the word is too old anyway: firstUse), so one that is overheard opens
// nothing else, nothing later and nothing again. A request's body is not in it: the console passes a browser's
// request on as it arrives (forward.js), before its body is known. auth.js reads the word on the site server
// (authOf); servers.js and forward.js write it on the console. The two servers' clocks may differ by SKEW_MS.
import crypto from 'node:crypto';
import { ALL_PERMISSIONS } from './permissions.js';

export const HUB_HEADER = 'x-hub-auth';
const TTL_MS = 60e3, SKEW_MS = 120e3;
const mac = (key, body) => crypto.createHmac('sha256', key).update(body).digest();

// An address as the word names it: its path (p) and the hash of its query (q; of '' for none), whatever its length.
const named = url => { const s = String(url), i = s.indexOf('?'), query = i < 0 ? '' : s.slice(i + 1); return { p: i < 0 ? s : s.slice(0, i), q: crypto.createHash('sha256').update(query).digest('base64url') }; };
// who: whoOf(...) or SYSTEM. url: the address asked for, with its query. n: the word's own number (firstUse).
export function sign(key, who, method, url, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ ...who, m: String(method).toUpperCase(), ...named(url), n: crypto.randomBytes(12).toString('base64url'), exp: now + TTL_MS })).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}
// The word's content when it is the key holder's, for this method, path and query, and in time; else null.
export function verify(key, word, method, url, now = Date.now()) {
  const [body, sig, more] = String(word || '').split('.');
  if (!key || !body || !sig || more !== undefined) return null;
  const given = Buffer.from(sig, 'base64url'), want = mac(key, body);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  const at = named(url);
  if (!p || typeof p !== 'object' || p.m !== String(method).toUpperCase() || p.p !== at.p || p.q !== at.q) return null;
  if (!(now < p.exp + SKEW_MS && now > p.exp - TTL_MS - SKEW_MS)) return null;
  return p;
}
// Is this the first request a verified word (p) comes with: its number is remembered until the word is too old to
// pass verify, so the same word sent again opens nothing. Kept in memory: a restart forgets the numbers of the last
// minutes' words.
const used = new Map(); // a word's number -> when it can be forgotten
let swept = 0;
export function firstUse(p, now = Date.now()) {
  if (typeof p?.n !== 'string' || !p.n || used.has(p.n)) return false;
  if (now - swept > TTL_MS) { swept = now; for (const [n, until] of used) if (until <= now) used.delete(n); }
  used.set(p.n, p.exp + SKEW_MS);
  return true;
}
// A signed-in user (a: auth.js principal) as the site server is told of them. ip: where their request came from, for
// the site server's audit log.
export const whoOf = (a, ip = '') => ({
  u: { id: a.user.id, username: a.user.username, name: a.user.name || '' }, admin: a.admin, perms: a.admin ? [] : ALL_PERMISSIONS.filter(p => a.can(p)),
  access: a.admin || a.scope.all ? { all: true } : { all: false, siteIds: a.user.access?.siteIds || [], cameraIds: a.user.access?.cameraIds || [] }, ip
});
// The console itself: its health checks, installs and the event stream it listens to.
export const SYSTEM = { u: { id: 'console', username: 'system', name: 'Console' }, admin: true, sys: true };
