// Optional single-password login. Off until a password is set (Settings → Security or APP_PASSWORD env).
import crypto from 'node:crypto';
import { db, saveDb } from './db.js';

const sessions = new Map(); // token -> expiry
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
export function isAuthed(req) {
  if (!authEnabled()) return true;
  const t = tokenOf(req), exp = t && sessions.get(t);
  return !!exp && exp > Date.now();
}

export function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'Login required' });
}

export function login(req, res) {
  const pw = String(req.body?.password || '');
  if (!authEnabled() || !check(pw)) return res.status(401).json({ error: 'Wrong password' });
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + TTL);
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${TTL / 1000}`);
  res.json({ ok: true });
}

export function logout(req, res) {
  sessions.delete(tokenOf(req));
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`);
  res.json({ ok: true });
}

export function setPassword(pw) {
  db.settings.security.passwordHash = pw ? hashPassword(pw) : '';
  if (!pw) sessions.clear();
  saveDb();
}
