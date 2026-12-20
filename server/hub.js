// The console's word to a site server (README "Site servers"). A site server has no user accounts: with every request
// the console sends who asks, with their permissions and the cameras they may see, signed with the key the two share
// (HMAC-SHA256). A word is good for one method and path and for a minute, so one that is overheard opens nothing
// else and nothing later. auth.js reads it on the site server (authOf); servers.js and forward.js write it on the
// console. The two servers' clocks may differ by SKEW_MS.
import crypto from 'node:crypto';
import { ALL_PERMISSIONS } from './permissions.js';

export const HUB_HEADER = 'x-hub-auth';
const TTL_MS = 60e3, SKEW_MS = 120e3;
const mac = (key, body) => crypto.createHmac('sha256', key).update(body).digest();

// who: whoOf(...) or SYSTEM. path: the address without its query.
export function sign(key, who, method, path, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ ...who, m: String(method).toUpperCase(), p: path, exp: now + TTL_MS })).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}
// The word's content when it is the key holder's, for this method and path, and in time; else null.
export function verify(key, word, method, path, now = Date.now()) {
  const [body, sig, more] = String(word || '').split('.');
  if (!key || !body || !sig || more !== undefined) return null;
  const given = Buffer.from(sig, 'base64url'), want = mac(key, body);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!p || typeof p !== 'object' || p.m !== String(method).toUpperCase() || p.p !== path) return null;
  if (!(now < p.exp + SKEW_MS && now > p.exp - TTL_MS - SKEW_MS)) return null;
  return p;
}
// A signed-in user (a: auth.js principal) as the site server is told of them. ip: where their request came from, for
// the site server's audit log.
export const whoOf = (a, ip = '') => ({
  u: { id: a.user.id, username: a.user.username, name: a.user.name || '' }, admin: a.admin, perms: a.admin ? [] : ALL_PERMISSIONS.filter(p => a.can(p)),
  access: a.admin || a.scope.all ? { all: true } : { all: false, siteIds: a.user.access?.siteIds || [], cameraIds: a.user.access?.cameraIds || [] }, ip
});
// The console itself: its health checks, installs and the event stream it listens to.
export const SYSTEM = { u: { id: 'console', username: 'system', name: 'Console' }, admin: true, sys: true };
