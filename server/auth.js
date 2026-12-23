// Accounts and access control, the part every request goes through: password hashing, sessions, who a request is
// (req.auth), what they may do (permissions of their roles, permissions.js) and which cameras they may see (scope).
// The sign-in pages' routes are accounts.js, the Admin Panel's are admin.js; api.js checks each route against req.auth.
//
// Data (db.js): db.users [{ id, username, email, name, passwordHash, roleIds, status: 'active' | 'suspended' |
// 'invited', emailVerified, access: { all, siteIds, cameraIds }, lastLogin, failed, lockedUntil ... }],
// db.roles [{ id, name, description, permissions, system }], db.sessions { sha256(cookie token): { userId, created,
// seen, remember, ip, ua } } and db.tokens [{ h: sha256(token), kind: 'reset' | 'verify' | 'invite', userId, exp }].
// Only hashes of passwords, session tokens and emailed tokens are stored.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { db, saveDb, audit, actor, remoteCams } from './db.js';
import { ADMIN_ROLE, ALL_PERMISSIONS, allows, cleanPermissions } from './permissions.js';
import { SITE_SERVER, HUB_KEY } from './config.js';
import { verify, firstUse, HUB_HEADER } from './hub.js';
import { sameText } from './shared.js';

const scrypt = promisify(crypto.scrypt);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
export const authSettings = () => db.settings.auth;

// ---------- passwords ----------
// scrypt with a random salt per password; the cost is stored with the hash, so it can be raised later.
const SCRYPT_N = 32768;
const scryptOpts = n => ({ N: n, maxmem: 256 * n * 8 });
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${SCRYPT_N}$${salt}$${(await scrypt(pw, salt, 64, scryptOpts(SCRYPT_N))).toString('hex')}`;
}
let dummy = null;
// stored '' (no such user, or an invited one without a password yet): the same work is done, and the answer is no.
export async function verifyPassword(pw, stored) {
  const [kind, n, salt, hash] = String(stored || (dummy ||= await hashPassword(crypto.randomBytes(8).toString('hex')))).split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const key = await scrypt(String(pw), salt, hash.length / 2, scryptOpts(Number(n)));
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), key) && !!stored;
}
// The single login PIN or password of versions before user accounts (APP_PASSWORD, or the stored hash): proof that
// someone may set up the first administrator (accounts.js).
export const legacySecret = () => !!(process.env.APP_PASSWORD || db.settings.security.passwordHash);
export function checkLegacySecret(pw) {
  if (process.env.APP_PASSWORD) return sameText(pw, process.env.APP_PASSWORD);
  const [salt, hash] = String(db.settings.security.passwordHash).split(':');
  if (!salt || !hash) return false;
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), crypto.scryptSync(String(pw), salt, 32));
}

// The one password rule (Settings → Security sets it). policyText says it in words; passwordProblem returns that
// sentence when a new password breaks it, or '' when the password is acceptable.
export const minLength = () => Math.min(64, Math.max(8, Math.round(authSettings().passwordMinLength) || 8));
export function policyText() {
  const a = authSettings();
  const kinds = [a.passwordUpper && 'an uppercase letter', a.passwordLower && 'a lowercase letter', a.passwordDigit && 'a digit', a.passwordSymbol && 'a symbol'].filter(Boolean);
  return `At least ${minLength()} characters${kinds.length ? ', with ' + kinds.join(kinds.length > 2 ? ', ' : ' and ').replace(/, ([^,]*)$/, ' and $1') : ''}.`;
}
export function passwordProblem(pw, user = {}) {
  const a = authSettings();
  if (pw.length > 200) return 'Use a password of at most 200 characters.';
  const ok = pw.length >= minLength() && (!a.passwordUpper || /\p{Lu}/u.test(pw)) && (!a.passwordLower || /\p{Ll}/u.test(pw))
    && (!a.passwordDigit || /\d/.test(pw)) && (!a.passwordSymbol || /[^\p{L}\d\s]/u.test(pw));
  if (!ok) return `That password is too weak. ${policyText()}`;
  const low = pw.toLowerCase();
  if ([user.username, user.email].some(x => x && low === String(x).toLowerCase())) return 'The password must not be your user name or email address.';
  return '';
}

// ---------- users and roles ----------
// changed(): call after every change to a user, a role or a session's owner, so nobody keeps permissions they lost.
const principals = new Map(); // userId -> principal
export function changed() { principals.clear(); saveDb(); }
export const findUser = id => db.users.find(u => u.id === id);
export const findRole = id => db.roles.find(r => r.id === id);
export const userByLogin = name => { const n = String(name || '').trim().toLowerCase(); return n ? db.users.find(u => u.username.toLowerCase() === n || (u.email && u.email.toLowerCase() === n)) : undefined; };
export const isAdmin = u => u.roleIds.includes(ADMIN_ROLE);
export const hasAdmin = () => db.users.some(isAdmin);
export const permsOf = u => new Set(isAdmin(u) ? ALL_PERMISSIONS : u.roleIds.flatMap(id => findRole(id)?.permissions || []));

// Which cameras a user may see: all of them, or the cameras of whole sites (siteIds, cameras added later included)
// plus single cameras (cameraIds). cam(id): this camera; rec(x): a record that carries camId and siteId (an alert,
// an observation; its camera may be deleted since); site(id): the whole site, needed for what belongs to a site
// and not to one camera (its rules, settings, recorders, watchlists); sees(id): at least one camera of the site.
// A camera of a site that runs on its own server counts like any other (db.js remoteCams).
const camOf = id => db.cameras.find(x => x.id === id) || remoteCams.get(id);
function scopeOf(user, admin) {
  const a = user.access;
  if (admin || !a || a.all) return { all: true, cam: () => true, rec: () => true, site: () => true, sees: () => true };
  const sites = new Set(a.siteIds), cams = new Set(a.cameraIds);
  return {
    all: false, site: id => sites.has(id), rec: x => !!x && (sites.has(x.siteId) || cams.has(x.camId)),
    cam: id => { const c = camOf(id); return !!c && (sites.has(c.siteId) || cams.has(id)); },
    sees: id => sites.has(id) || [...cams].some(c => camOf(c)?.siteId === id)
  };
}
// A user as the checks need them: can('alerts.edit', ...) is true when a role grants any of the listed permissions.
export function principal(user) {
  let p = principals.get(user.id);
  if (!p) {
    const perms = permsOf(user), admin = isAdmin(user);
    principals.set(user.id, p = { user, admin, perms, can: (...list) => list.some(x => allows(perms, x)), scope: scopeOf(user, admin) });
  }
  return p;
}

// ---------- sessions ----------
const COOKIE = 'dfs_sid';
const tokenOf = req => (String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`)) || [])[1];
// "Keep me signed in" lasts rememberDays from the sign-in; any other sign-in ends after sessionTimeoutMin without
// activity (and with the browser: its cookie has no lifetime). Read at every check, so a new setting applies at once.
function alive(s) {
  const a = authSettings(), now = Date.now();
  return s.remember ? now - s.created < Math.max(1, a.rememberDays) * 864e5 : now - s.seen < Math.max(5, a.sessionTimeoutMin) * 60e3;
}
function sessionById(sid) {
  const s = db.sessions[sid];
  if (!s) return null;
  if (!alive(s)) { delete db.sessions[sid]; saveDb(); return null; }
  const user = findUser(s.userId);
  return user?.status === 'active' ? { sid, s, user } : null;
}
// Who a request is, or null. live(): the same question asked again later, for connections that stay open (the
// event stream, the video sockets): null once the session ended or the account was suspended.
export function authOf(req, { touch = false } = {}) {
  if (SITE_SERVER) return asserted(req);
  const t = tokenOf(req), x = t && sessionById(sha(t));
  if (!x) return null;
  if (touch && Date.now() - x.s.seen > 30e3) { x.s.seen = Date.now(); saveDb(5000); }
  return { ...principal(x.user), sid: x.sid, live: () => { const y = sessionById(x.sid); return y ? principal(y.user) : null; } };
}
// On a site server (config.js SITE_SERVER) nobody signs in: the console that installed it says who asks, signed with
// the key the two share (hub.js). The user, their permissions and their camera scope are the console's; every check
// after this one is the same code as on the console. A request without the console's word is nobody's. live(): the
// console ends the connections of a user whose session ended (forward.js), so here it stays who it was.
// A word opens one request (hub.js firstUse): the answer is kept with the request, for whoever asks of it again.
const ASSERTED = Symbol('asserted');
function asserted(req) {
  if (!(ASSERTED in req)) req[ASSERTED] = readWord(req);
  return req[ASSERTED];
}
function readWord(req) {
  const p = verify(HUB_KEY, req.headers[HUB_HEADER], req.method, req.originalUrl || req.url);
  if (!p?.u?.id || !firstUse(p)) return null;
  const admin = !!p.admin, perms = new Set(admin ? ALL_PERMISSIONS : cleanPermissions(p.perms)), ids = v => (Array.isArray(v) ? v.map(String) : []);
  const user = { id: String(p.u.id), username: String(p.u.username || ''), name: String(p.u.name || ''), email: '', emailVerified: true, roleIds: [], status: 'active',
    access: admin || p.access?.all ? { all: true, siteIds: [], cameraIds: [] } : { all: false, siteIds: ids(p.access?.siteIds), cameraIds: ids(p.access?.cameraIds) } };
  // system: the console itself (hub.js SYSTEM), the only one the site server's own routes answer (api.js /hub).
  const me = { user, admin, perms, can: (...list) => list.some(x => allows(perms, x)), scope: scopeOf(user, admin), ip: String(p.ip || ''), system: !!p.sys };
  return { ...me, sid: '', live: () => me };
}
const secureReq = req => req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
// The address a request was sent to, as its browser wrote it: where an emailed link leads when no console address is
// set (accounts.js, admin.js).
export const addressOf = req => `${secureReq(req) ? 'https' : 'http'}://${req.headers.host}`;
const cookie = (req, value, maxAge) => `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/${maxAge === undefined ? '' : `; Max-Age=${maxAge}`}${secureReq(req) ? '; Secure' : ''}`;
export function startSession(req, res, user, remember) {
  const a = authSettings(), now = Date.now(), token = crypto.randomBytes(32).toString('hex');
  remember = !!remember && a.allowRemember;
  for (const [k, s] of Object.entries(db.sessions)) if (!alive(s)) delete db.sessions[k];
  db.sessions[sha(token)] = { userId: user.id, created: now, seen: now, remember, ip: clientOf(req), ua: String(req.headers['user-agent'] || '').slice(0, 200) };
  Object.assign(user, { lastLogin: now, lastIp: clientOf(req), failed: 0, lockedUntil: 0 });
  saveDb();
  res.setHeader('Set-Cookie', cookie(req, token, remember ? Math.max(1, a.rememberDays) * 86400 : undefined));
}
export function endSession(req, res) {
  const t = tokenOf(req);
  if (t) { delete db.sessions[sha(t)]; saveDb(); }
  res.setHeader('Set-Cookie', cookie(req, '', 0));
}
// Ends a user's sessions (all, or all but one): after a password change, a suspension, a deletion.
export function endSessions(userId, exceptSid = '') {
  for (const [k, s] of Object.entries(db.sessions)) if (s.userId === userId && k !== exceptSid) delete db.sessions[k];
  saveDb();
}
export const sessionsOf = (userId, currentSid = '') => Object.entries(db.sessions).filter(([, s]) => s.userId === userId && alive(s))
  .map(([k, s]) => ({ id: k.slice(0, 16), created: s.created, seen: s.seen, remember: s.remember, ip: s.ip, ua: s.ua, current: k === currentSid })).sort((a, b) => b.seen - a.seen);
export const sidByShort = (userId, short) => Object.keys(db.sessions).find(k => db.sessions[k].userId === userId && k.slice(0, 16) === short);

// ---------- one-time tokens (password reset, email verification, invitation) ----------
// The link carries the token; the database keeps its hash. A new token of a kind replaces the user's older one.
export function makeToken(kind, userId, hours) {
  const t = crypto.randomBytes(32).toString('hex'), now = Date.now();
  db.tokens = db.tokens.filter(x => x.exp > now && !(x.kind === kind && x.userId === userId));
  db.tokens.push({ h: sha(t), kind, userId, exp: now + hours * 3600e3 });
  saveDb();
  return t;
}
export function readToken(kind, t) {
  const x = /^[a-f0-9]{64}$/.test(String(t)) && db.tokens.find(k => k.h === sha(t) && k.kind === kind && k.exp > Date.now());
  const user = x && findUser(x.userId);
  return user ? { entry: x, user } : null;
}
export function dropTokens(userId, kind) { db.tokens = db.tokens.filter(x => !(x.userId === userId && (!kind || x.kind === kind))); saveDb(); }

// ---------- request checks ----------
// Requests through a tunnel or reverse proxy (they carry forwarding headers) count as remote, even though they
// arrive from localhost. Only the first administrator's setup asks this (accounts.js).
const PRIVATE = /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe80:)/i;
const peerOf = req => String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
export function isLocal(req) {
  const h = req.headers;
  if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h['forwarded'] || h['x-real-ip']) return false;
  return PRIVATE.test(peerOf(req));
}
// The address a request came from, for the wrong-password limits and the audit log. A forwarding header is a
// proxy's word, so it counts only when the request arrives from a private address (the proxy beside the app: Caddy
// in docker-compose.yml, a tunnel); sent straight from anywhere else it is the client's own claim, and the
// connection's address is used. X-Forwarded-For: its last entry, the one the nearest proxy added (the entries
// before it are whatever the client sent). CF-Connecting-IP is the client's claim as well unless Cloudflare stands
// in front, so it is read only with TRUST_CLOUDFLARE=1 (README "Security").
const TRUST_CF = process.env.TRUST_CLOUDFLARE === '1';
export function clientOf(req) {
  const peer = peerOf(req), h = req.headers;
  if (!PRIVATE.test(peer)) return peer;
  return String((TRUST_CF && h['cf-connecting-ip']) || String(h['x-forwarded-for'] || '').split(',').pop().trim() || peer).replace(/^::ffff:/, '');
}

// A change may only be asked for by the console's own pages: the session cookie is SameSite=Lax, and a request
// that names another site as its origin is refused whatever it carries.
export function sameOrigin(req, res, next) {
  const o = req.headers.origin;
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !o) return next();
  let host = ''; try { host = new URL(o).host; } catch { /* "null" or malformed: refused */ }
  if (host && (host === req.headers.host || host === String(req.headers['x-forwarded-host'] || '').split(',')[0].trim())) return next();
  res.status(403).json({ error: 'This request did not come from the console.' });
}

// The page's own polling is not the user's activity: it must not keep an idle sign-in alive.
const BACKGROUND = new Set(['/api/status', '/api/events', '/api/session', '/api/client-report', '/api/admin/system', '/api/ai/usage']);
// Signed-in requests only. Sets req.auth and, for the request's length, who audit() names (db.js actor).
export function requireAuth(req, res, next) {
  const path = req.originalUrl.split('?')[0];
  const a = authOf(req, { touch: path.startsWith('/api/') && !BACKGROUND.has(path) });
  if (!a) return res.status(401).json({ error: 'Login required' });
  req.auth = a;
  actor.run({ username: a.user.username, userId: a.user.id, ip: a.ip || clientOf(req) }, next); // a.ip: on a site server, the address the console saw
}
// An error answer, as every route of the API gives it.
export const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
export const denied = res => bad(res, 'You do not have permission to do this.', 403);
// Route guard: any one of the listed permissions.
export const need = (...perms) => (req, res, next) => (req.auth.can(...perms) ? next() : denied(res));

// ---------- wrong-password limits ----------
// Per account: maxFailedAttempts wrong passwords in a row lock it for lockoutMin (authSettings). Names that are
// no account are counted the same way, so a lock tells nobody whether an account exists.
// Per client address, whatever the account: 5 free tries, then a pause that doubles (30 s, 1 min … 1 h) until a
// correct sign-in. No limit is shared by all addresses: a stranger could fill it and keep everyone out. The
// address limits reset when the app restarts; an account's lock is stored.
// Emails asked for by someone not signed in (a reset link, the confirmation again) have the same limit per address,
// counted apart: asking for a link is no wrong password, so it never blocks a sign-in from that address (a store's
// devices share one). That count starts over an hour after the last ask.
// One such count: blocked(req) the seconds left to wait (0 = none), count(req) one more, clear(req) starts over.
// forgetMs: a count whose last one is older than this starts over by itself.
function limit(forgetMs = Infinity) {
  const map = new Map(); // client -> { n, until, last }
  return {
    blocked(req) { const now = Date.now(), f = map.get(clientOf(req)); return f?.until > now ? Math.ceil((f.until - now) / 1000) : 0; },
    count(req) {
      const key = clientOf(req), now = Date.now(), f = map.get(key) || { n: 0, until: 0, last: 0 };
      if (now - f.last > forgetMs) f.n = 0;
      f.n++; f.last = now;
      if (f.n >= 5) f.until = now + Math.min(3600e3, 30e3 * 2 ** (f.n - 5));
      map.set(key, f);
      if (map.size > 5000) map.delete(map.keys().next().value);
    },
    clear: req => map.delete(clientOf(req))
  };
}
const fails = limit(), mails = limit(3600e3);
const ghosts = new Map(); // login name that is no account -> { failed, lockedUntil }
export const clientBlocked = fails.blocked, clientFailed = fails.count, clientCleared = fails.clear;
export const mailBlocked = mails.blocked, mailAsked = mails.count;
// One password check at a time per client address: the limits above are read before the (slow) check and counted
// after it, so checks made side by side would all pass them. fn: the check, its limits included.
const checking = new Map(); // client -> the end of its last check
export function inTurn(req, fn) {
  const key = clientOf(req), run = (checking.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {}).finally(() => { if (checking.get(key) === tail) checking.delete(key); });
  checking.set(key, tail);
  return run;
}
// The lock record of a login name: the user's own, or a stand-in for a name that is no account.
export function lockOf(name, user) {
  if (user) return user;
  const key = String(name || '').trim().toLowerCase().slice(0, 120);
  if (!ghosts.has(key)) { if (ghosts.size > 5000) ghosts.delete(ghosts.keys().next().value); ghosts.set(key, { failed: 0, lockedUntil: 0 }); }
  return ghosts.get(key);
}
// Seconds an account stays locked (0 = not locked).
export const lockedFor = rec => Math.max(0, Math.ceil(((rec.lockedUntil || 0) - Date.now()) / 1000));
// Counts a wrong password; true when it locked the account.
export function wrongPassword(rec, req) {
  const a = authSettings();
  rec.failed = (rec.failed || 0) + 1;
  const lock = rec.failed >= Math.max(1, a.maxFailedAttempts);
  if (lock) { rec.lockedUntil = Date.now() + Math.max(1, a.lockoutMin) * 60e3; rec.failed = 0; }
  if (rec.id) saveDb();
  clientFailed(req);
  return lock;
}
export const waitText = s => (s >= 90 ? `${Math.ceil(s / 60)} minutes` : `${s} seconds`);
// A security event in the audit log, with the address it came from.
export const secLog = (type, msg, req, user) => audit(msg, user, { type, ip: req ? clientOf(req) : undefined });
