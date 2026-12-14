// Optional single login secret (Settings → Security or APP_PASSWORD env): a PIN (4-12 digits) or a password (8+
// characters). Until one is set, only local-network requests are allowed (see isLocal). Wrong guesses are limited
// (see attempt) so a short PIN cannot be guessed through the tunnel.
import crypto from 'node:crypto';
import { db, saveDb, audit } from './db.js';

// Logins are kept in the database (SHA-256 of the cookie's token -> expiry), so a restart, such as the one after
// an update (deploy.js), signs nobody out.
const sessions = () => (db.settings.security.sessions ||= {});
const sid = token => crypto.createHash('sha256').update(token).digest('hex');
const TTL = 30 * 864e5;
const COOKIE = 'dfs_sid';

export const authEnabled = () => !!(process.env.APP_PASSWORD || db.settings.security.passwordHash);

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function check(pw) {
  if (process.env.APP_PASSWORD) return crypto.timingSafeEqual(Buffer.from(crypto.createHash('sha256').update(pw).digest()), Buffer.from(crypto.createHash('sha256').update(process.env.APP_PASSWORD).digest()));
  const [salt, hash] = String(db.settings.security.passwordHash).split(':');
  if (!salt || !hash) return false;
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), crypto.scryptSync(pw, salt, 32));
}

const tokenOf = req => (String(req.headers.cookie || '').match(new RegExp(`${COOKIE}=([a-f0-9]+)`)) || [])[1];
// Without a password only this computer and the local network may use the console. Requests through a
// tunnel or reverse proxy (they carry forwarding headers) count as remote, even though they arrive from localhost.
const PRIVATE = /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe80:)/i;
export function isLocal(req) {
  const h = req.headers;
  if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h['forwarded'] || h['x-real-ip']) return false;
  return PRIVATE.test(String(req.socket?.remoteAddress || '').replace(/^::ffff:/, ''));
}

export function isAuthed(req) {
  if (!authEnabled()) return isLocal(req);
  const t = tokenOf(req), exp = t && sessions()[sid(t)];
  return !!exp && exp > Date.now();
}

export function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'Login required' });
}

// The one rule for a new login secret. Returns an error message, or '' when it is acceptable.
export function secretProblem(pw) {
  if (/^\d+$/.test(pw)) return pw.length >= 4 && pw.length <= 12 ? '' : 'A PIN must have 4 to 12 digits.';
  return pw.length >= 8 ? '' : 'Use a PIN of 4 to 12 digits, or a password of at least 8 characters.';
}

// ---------- wrong-guess limits ----------
// Per client: 5 free tries, then a lockout that doubles (30 s, 1 min, 2 min … 1 h) until a correct sign-in.
// From the internet (tunnel) also 20 wrong tries per 10 minutes in total, so many addresses cannot share the work;
// the local network is never locked by others' guesses.
const fails = new Map(); // client -> { n, until }
let remoteFails = [];
const clientOf = req => String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '');
function blocked(req) {
  const now = Date.now(), f = fails.get(clientOf(req));
  if (f?.until > now) return Math.ceil((f.until - now) / 1000);
  if (!isLocal(req)) {
    remoteFails = remoteFails.filter(t => t > now - 10 * 60e3);
    if (remoteFails.length >= 20) return Math.ceil((remoteFails[0] + 10 * 60e3 - now) / 1000);
  }
  return 0;
}
function failed(req) {
  const key = clientOf(req), f = fails.get(key) || { n: 0, until: 0 };
  f.n++;
  if (f.n >= 5) f.until = Date.now() + Math.min(3600e3, 30e3 * 2 ** (f.n - 5));
  fails.set(key, f);
  if (!isLocal(req)) remoteFails.push(Date.now());
  if (fails.size > 5000) fails.delete(fails.keys().next().value);
  return f.n >= 5;
}
const wait = s => (s >= 90 ? `${Math.ceil(s / 60)} minutes` : `${s} seconds`);

export function login(req, res) {
  const pw = String(req.body?.password || '');
  const locked = blocked(req);
  if (locked) return res.status(429).json({ error: `Too many wrong tries. Try again in ${wait(locked)}.` });
  if (!authEnabled() || !check(pw)) {
    const nowLocked = failed(req), left = blocked(req);
    if (nowLocked) audit(`Sign-in locked after wrong tries from ${clientOf(req) || 'unknown address'}`, 'system');
    return res.status(401).json({ error: nowLocked && left ? `Wrong PIN or password. Too many wrong tries: try again in ${wait(left)}.` : 'Wrong PIN or password' });
  }
  fails.delete(clientOf(req));
  const token = crypto.randomBytes(24).toString('hex');
  const all = sessions();
  for (const k of Object.keys(all)) if (all[k] < Date.now()) delete all[k];
  all[sid(token)] = Date.now() + TTL;
  saveDb();
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TTL / 1000}`);
  res.json({ ok: true });
}

export function logout(req, res) {
  const t = tokenOf(req);
  if (t) { delete sessions()[sid(t)]; saveDb(); }
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`);
  res.json({ ok: true });
}

export function setPassword(pw) {
  db.settings.security.passwordHash = pw ? hashPassword(pw) : '';
  if (!pw) db.settings.security.sessions = {};
  saveDb();
}
