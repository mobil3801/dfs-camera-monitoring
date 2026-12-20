// The routes of the sign-in pages and of a user's own account: first administrator setup, sign in and out,
// registration, forgotten password, email verification, invitations, and "My account" (profile, password,
// sessions). Mounted by api.js before its sign-in check; the /me routes check it themselves.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, saveDb, uid } from './db.js';
import { DATA_DIR } from './config.js';
import { ADMIN_ROLE, ALL_PERMISSIONS } from './permissions.js';
import { sendMail, mailReady, validEmail } from './mail.js';
import {
  authSettings, hashPassword, verifyPassword, passwordProblem, policyText, legacySecret, checkLegacySecret, changed, findRole,
  userByLogin, isAdmin, hasAdmin, authOf, startSession, endSession, endSessions, sessionsOf, sidByShort, makeToken, readToken, dropTokens,
  isLocal, requireAuth, bad, clientBlocked, clientFailed, clientCleared, inTurn, lockOf, lockedFor, wrongPassword, waitText, secLog
} from './auth.js';

export const accounts = express.Router();
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);

// ---------- account records ----------
// The one check of a user name and email address (setup, registration, the Admin Panel's user form).
export function accountProblem({ username, email }, self) {
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) return 'A user name has 3 to 32 letters, digits, dots, dashes or underscores.';
  if (!validEmail(email)) return 'Enter a valid email address.';
  if (db.users.some(u => u !== self && u.username.toLowerCase() === username.toLowerCase())) return 'That user name is taken.';
  if (db.users.some(u => u !== self && u.email.toLowerCase() === email.toLowerCase())) return 'That email address belongs to another account.';
  return '';
}
export const newUser = fields => ({
  id: uid('u_'), username: '', email: '', name: '', passwordHash: '', roleIds: [], status: 'active', emailVerified: false,
  access: { all: true, siteIds: [], cameraIds: [] }, createdAt: Date.now(), createdBy: '', lastLogin: 0, lastIp: '', failed: 0, lockedUntil: 0, passwordChangedAt: 0, ...fields
});
// A new password from a form: checked against its confirmation and the password rule, then hashed.
// Returns { hash } or { error }.
export async function newPassword(b, user) {
  const pw = String(b.password ?? '');
  if (pw !== String(b.confirm ?? '')) return { error: 'The two passwords are not the same.' };
  const problem = passwordProblem(pw, user);
  return problem ? { error: problem } : { hash: await hashPassword(pw) };
}

// ---------- account emails ----------
// The console's address in a link: the one set in Settings → Security, else (for a signed-in user only) the address
// they are using. A request from someone not signed in never decides it: a forged Host header would put another
// site's address into the email.
const baseUrl = req => (authSettings().publicUrl || (req.auth ? `${req.secure || String(req.headers['x-forwarded-proto'] || '').startsWith('https') ? 'https' : 'http'}://${req.headers.host}` : '')).replace(/\/+$/, '');
const MAILS = {
  reset: { hours: () => 1, page: 'reset', subject: 'Reset your password', text: (u, link) => `Hello ${u.name || u.username},\n\nSomeone asked to reset the password of your DFS Camera Monitoring account (${u.username}). Open this link within one hour to choose a new password:\n\n${link}\n\nIf it was not you, ignore this email: your password stays as it is.` },
  verify: { hours: () => 48, page: 'verify', subject: 'Confirm your email address', text: (u, link) => `Hello ${u.name || u.username},\n\nConfirm the email address of your DFS Camera Monitoring account (${u.username}) by opening this link:\n\n${link}\n\nIf you did not create this account, ignore this email.` },
  invite: { hours: () => Math.max(1, authSettings().inviteExpiryHours), page: 'invite', subject: 'You are invited to DFS Camera Monitoring', text: (u, link) => `Hello ${u.name || u.username},\n\nAn account was made for you on DFS Camera Monitoring. Your user name is ${u.username}. Open this link to choose your password and sign in:\n\n${link}\n\nThe link works for ${Math.max(1, authSettings().inviteExpiryHours)} hours.` }
};
// Makes the one-time link of a kind for a user and emails it. Returns { sent, link, error }: link is the address
// itself, for an administrator to hand over when the email could not go out (never shown to anyone else).
export async function accountMail(kind, user, req) {
  const m = MAILS[kind], base = baseUrl(req);
  if (!base) return { sent: false, error: 'Set the console address in Settings → Security first.' };
  const link = `${base}/#${m.page}/${makeToken(kind, user.id, m.hours())}`;
  if (!mailReady(authSettings())) return { sent: false, link, error: 'Outgoing email is not set up.' };
  try { await sendMail(authSettings(), { to: user.email, subject: m.subject, text: m.text(user, link) }); return { sent: true }; } // the link itself is for its reader only: it goes back to the page only when no email could carry it
  catch (e) { console.warn(`[mail] ${kind} email to ${user.username} failed: ${e.message}`); return { sent: false, link, error: e.message }; }
}

// ---------- first administrator ----------
// Setup is open only while no administrator account exists, and asks for proof that the person is the owner:
//   'secret' the login PIN or password this server had before user accounts (or APP_PASSWORD);
//   'none'   a new install opened from this computer or the local network;
//   'code'   from anywhere else, the setup code this server prints in its log when it starts.
// Recovery, when every administrator is locked out: someone with access to the server's files creates
// reset-admin.txt in its data folder. The server then removes the file, prints a new code and for 30 minutes
// accepts setup again with that code only: it makes a new administrator, or gives an existing user (same user name)
// a new password and the Administrator role.
const RECOVERY_FILE = path.join(DATA_DIR, 'reset-admin.txt');
let setupCode = '', recoveryUntil = 0;
const newCode = () => (setupCode = crypto.randomBytes(6).toString('hex').toUpperCase().replace(/(.{4})(?=.)/g, '$1-'));
function checkRecovery() {
  if (!fs.existsSync(RECOVERY_FILE)) return;
  try { fs.unlinkSync(RECOVERY_FILE); } catch { return; } // a file that cannot be removed would reopen recovery forever
  recoveryUntil = Date.now() + 30 * 60e3;
  console.log(`[setup] Administrator recovery asked for with reset-admin.txt. For 30 minutes, open the console and use the setup code ${newCode()}`);
  secLog('recovery', 'Administrator recovery started with reset-admin.txt', null, 'system');
}
function setupState(req) {
  checkRecovery();
  const recovery = Date.now() < recoveryUntil;
  if (hasAdmin() && !recovery) return null;
  return { recovery, proof: recovery ? 'code' : legacySecret() ? 'secret' : isLocal(req) ? 'none' : 'code' };
}
// At start (index.js): says in the log how the first administrator is made.
export function announceSetup() {
  checkRecovery();
  if (hasAdmin()) return;
  console.log(legacySecret()
    ? '[setup] No administrator account yet. Open the console and create it: it asks for the current login PIN or password.'
    : `[setup] No administrator account yet. Open the console on this computer or your local network and create it. From anywhere else it asks for the setup code ${setupCode || newCode()}`);
}
const sameText = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

accounts.post('/auth/setup', async (req, res) => {
  const b = req.body || {}, st = setupState(req);
  if (!st) return bad(res, 'Setup is already done. Sign in instead.', 403);
  const wait = clientBlocked(req);
  if (wait) return bad(res, `Too many wrong tries. Try again in ${waitText(wait)}.`, 429);
  const proven = st.proof === 'none' || (st.proof === 'secret' ? checkLegacySecret(b.proof ?? '') : !!setupCode && sameText(String(b.proof ?? '').trim().toUpperCase(), setupCode));
  if (!proven) { clientFailed(req); secLog('setup-failed', 'Administrator setup refused: wrong proof', req, 'unknown'); return bad(res, st.proof === 'secret' ? 'Wrong current PIN or password.' : 'Wrong setup code. It is in the server log.', 401); }
  const f = { username: str(b.username, 40), email: str(b.email, 254), name: str(b.name, 80) };
  const existing = st.recovery ? db.users.find(u => u.username.toLowerCase() === f.username.toLowerCase()) : undefined;
  const problem = accountProblem(f, existing);
  if (problem) return bad(res, problem);
  const pw = await newPassword(b, f);
  if (pw.error) return bad(res, pw.error);
  if (!setupState(req)) return bad(res, 'Setup is already done. Sign in instead.', 403); // someone finished it meanwhile
  const user = existing || newUser({ ...f, createdBy: 'setup' });
  Object.assign(user, existing ? { email: f.email, name: f.name || user.name } : {}, { passwordHash: pw.hash, passwordChangedAt: Date.now(), status: 'active', emailVerified: true, failed: 0, lockedUntil: 0 });
  if (!isAdmin(user)) user.roleIds = [ADMIN_ROLE, ...user.roleIds];
  if (!existing) db.users.push(user);
  db.settings.security.passwordHash = ''; // the single login is replaced for good
  setupCode = ''; recoveryUntil = 0;
  endSessions(user.id); changed(); clientCleared(req);
  secLog('setup', st.recovery ? `Administrator recovered: ${user.username}` : `First administrator created: ${user.username}`, req, user.username);
  startSession(req, res, user, false);
  res.json({ ok: true });
});

// ---------- session ----------
// The signed-in user as the browser gets them: perms lists every permission they have, "manage" spelled out, so the
// pages need no rule of their own (public/js/core.js can).
export const meView = a => ({ id: a.user.id, username: a.user.username, name: a.user.name, email: a.user.email, emailVerified: a.user.emailVerified, admin: a.admin,
  roles: a.user.roleIds.map(id => findRole(id)?.name).filter(Boolean), perms: ALL_PERMISSIONS.filter(p => a.can(p)), allCameras: a.scope.all });
// What the page needs before anyone is signed in: which screen to show, and the options of the sign-in pages.
accounts.get('/session', (req, res) => {
  const a = authOf(req), st = a ? null : setupState(req), s = authSettings();
  res.json({
    authed: !!a, me: a ? meView(a) : undefined, setup: st || undefined,
    registration: s.registration, remember: s.allowRemember, passwordPolicy: policyText(), mail: mailReady(s) && !!s.publicUrl
  });
});

// One sign-in at a time per client address (auth.js inTurn): the limits are read before the password check and
// counted after it.
accounts.post('/login', (req, res) => inTurn(req, async () => {
  const b = req.body || {}, name = str(b.username, 254), a = authSettings();
  const wait = clientBlocked(req);
  if (wait) return bad(res, `Too many wrong tries. Try again in ${waitText(wait)}.`, 429);
  const user = userByLogin(name), rec = lockOf(name, user);
  const lockMsg = s => `This account is locked after too many wrong passwords. Try again in ${waitText(s)}.`;
  if (lockedFor(rec)) return bad(res, lockMsg(lockedFor(rec)), 429);
  if (!await verifyPassword(String(b.password ?? '').slice(0, 300), user?.passwordHash)) {
    const locked = wrongPassword(rec, req);
    secLog(locked ? 'lockout' : 'login-failed', `Wrong password for "${name.slice(0, 60)}"${locked ? `: account locked for ${Math.max(1, a.lockoutMin)} minutes` : ''}`, req, user?.username || 'unknown');
    return bad(res, locked ? lockMsg(lockedFor(rec)) : 'Wrong user name or password.', locked ? 429 : 401);
  }
  // The password is right from here on, so saying why the account cannot sign in tells a stranger nothing.
  if (user.status !== 'active') { secLog('login-failed', 'Sign-in refused: account suspended', req, user.username); return bad(res, 'This account is suspended. Ask an administrator.', 403); }
  clientCleared(req); // an account that may sign in: a suspended one's password clears nothing
  if (a.requireEmailVerification && !user.emailVerified && !isAdmin(user)) return res.status(403).json({ error: 'Confirm your email address first: open the link in the email we sent you.', verify: true });
  startSession(req, res, user, b.remember);
  secLog('login', `Signed in${b.remember && a.allowRemember ? ' (kept signed in)' : ''}`, req, user.username);
  res.json({ ok: true });
}));
accounts.post('/logout', (req, res) => {
  const a = authOf(req);
  if (a) secLog('logout', 'Signed out', req, a.user.username);
  endSession(req, res);
  res.json({ ok: true });
});

// ---------- registration, forgotten password, email verification, invitations ----------
accounts.post('/auth/register', async (req, res) => {
  const b = req.body || {}, a = authSettings();
  if (!a.registration) return bad(res, 'Registration is closed. Ask an administrator for an account.', 403);
  const wait = clientBlocked(req);
  if (wait) return bad(res, `Too many tries. Try again in ${waitText(wait)}.`, 429);
  const f = { username: str(b.username, 40), email: str(b.email, 254), name: str(b.name, 80) };
  const problem = accountProblem(f);
  if (problem) { clientFailed(req); return bad(res, problem); }
  const pw = await newPassword(b, f);
  if (pw.error) return bad(res, pw.error);
  if (accountProblem(f)) return bad(res, accountProblem(f)); // taken while the password was hashed
  // A registered account never gets the Administrator role, whatever the default role setting says.
  const role = findRole(a.defaultRoleId);
  const user = newUser({ ...f, passwordHash: pw.hash, passwordChangedAt: Date.now(), createdBy: 'registration', roleIds: role && role.id !== ADMIN_ROLE ? [role.id] : [],
    access: { all: !!a.registrationAllCameras, siteIds: [], cameraIds: [] } });
  db.users.push(user); changed();
  secLog('user', `Account registered: ${user.username}`, req, user.username);
  if (!a.requireEmailVerification) return res.json({ ok: true, message: 'Your account is ready. Sign in.' });
  const m = await accountMail('verify', user, req);
  res.json({ ok: true, verify: true, message: m.sent ? 'We sent you an email. Open its link to confirm your address, then sign in.' : 'Your account was created. An administrator must confirm it before you can sign in.' });
});
// Always the same answer, whether or not the account exists.
accounts.post('/auth/forgot', async (req, res) => {
  const wait = clientBlocked(req);
  if (wait) return bad(res, `Too many tries. Try again in ${waitText(wait)}.`, 429);
  clientFailed(req); // counted like a wrong try: nobody may send reset emails in bulk
  const user = userByLogin(str(req.body?.login, 254));
  res.json({ ok: true, message: 'If that account exists, we sent an email with a link to choose a new password. The link works for one hour.' });
  if (!user || user.status !== 'active' || !user.passwordHash) return;
  const m = await accountMail('reset', user, req);
  secLog('password', m.sent ? 'Password reset email sent' : `Password reset asked for, but no email went out (${m.error}). An administrator can reset it in the Admin Panel.`, req, user.username);
});
accounts.post('/auth/resend', async (req, res) => {
  const wait = clientBlocked(req);
  if (wait) return bad(res, `Too many tries. Try again in ${waitText(wait)}.`, 429);
  clientFailed(req);
  const user = userByLogin(str(req.body?.login, 254));
  res.json({ ok: true, message: 'If that account still needs confirming, we sent the email again.' });
  if (user && user.status === 'active' && !user.emailVerified) await accountMail('verify', user, req);
});
// The link's page asks whose link it is before showing its form.
accounts.get('/auth/token', (req, res) => {
  const kind = String(req.query.kind), x = ['reset', 'invite'].includes(kind) && readToken(kind, req.query.token);
  x ? res.json({ ok: true, username: x.user.username, passwordPolicy: policyText() }) : bad(res, 'This link is no longer valid. Ask for a new one.', 410);
});
// Chooses the password of a reset link or of an invitation (which also opens the account).
accounts.post('/auth/reset', async (req, res) => {
  const b = req.body || {}, kind = b.kind === 'invite' ? 'invite' : 'reset';
  const x = readToken(kind, b.token);
  if (!x || x.user.status === 'suspended') return bad(res, 'This link is no longer valid. Ask for a new one.', 410);
  const pw = await newPassword(b, x.user);
  if (pw.error) return bad(res, pw.error);
  if (!readToken(kind, b.token)) return bad(res, 'This link is no longer valid. Ask for a new one.', 410); // used meanwhile
  const user = x.user;
  // Both links arrived at the account's email address, so they also confirm it.
  Object.assign(user, { passwordHash: pw.hash, passwordChangedAt: Date.now(), failed: 0, lockedUntil: 0, emailVerified: true, ...(kind === 'invite' ? { status: 'active' } : {}) });
  dropTokens(user.id); endSessions(user.id); changed();
  secLog('password', kind === 'invite' ? 'Invitation accepted, password chosen' : 'Password reset with an emailed link', req, user.username);
  res.json({ ok: true, username: user.username });
});
accounts.post('/auth/verify', (req, res) => {
  const x = readToken('verify', req.body?.token);
  if (!x) return bad(res, 'This link is no longer valid. Sign in to get a new one.', 410);
  x.user.emailVerified = true; dropTokens(x.user.id, 'verify'); changed();
  secLog('user', 'Email address confirmed', req, x.user.username);
  res.json({ ok: true, username: x.user.username });
});

// ---------- my account ----------
const me = express.Router();
me.use(requireAuth);
me.get('/', (req, res) => res.json({ ...meView(req.auth), sessions: sessionsOf(req.auth.user.id, req.auth.sid), passwordPolicy: policyText(), lastLogin: req.auth.user.lastLogin }));
// The name, or (with the current password) the email address.
me.put('/', async (req, res) => {
  const b = req.body || {}, user = req.auth.user;
  const email = b.email === undefined ? user.email : str(b.email, 254);
  if (email !== user.email) {
    // The current password is guessed no more often here than at Change password.
    const wait = clientBlocked(req);
    if (wait) return bad(res, `Too many wrong tries. Try again in ${waitText(wait)}.`, 429);
    if (!await verifyPassword(String(b.current ?? ''), user.passwordHash)) { clientFailed(req); return bad(res, 'Enter your current password to change the email address.', 403); }
    const problem = accountProblem({ username: user.username, email }, user);
    if (problem) return bad(res, problem);
    user.email = email; user.emailVerified = false; dropTokens(user.id);
    secLog('user', 'Email address changed', req);
    if (authSettings().requireEmailVerification) await accountMail('verify', user, req);
  }
  if (b.name !== undefined) user.name = str(b.name, 80);
  changed(); res.json(meView(req.auth.live() || req.auth));
});
me.post('/password', async (req, res) => {
  const b = req.body || {}, user = req.auth.user;
  const wait = clientBlocked(req);
  if (wait) return bad(res, `Too many wrong tries. Try again in ${waitText(wait)}.`, 429);
  if (!await verifyPassword(String(b.current ?? ''), user.passwordHash)) { clientFailed(req); return bad(res, 'Your current password is wrong.', 403); }
  const pw = await newPassword(b, user);
  if (pw.error) return bad(res, pw.error);
  Object.assign(user, { passwordHash: pw.hash, passwordChangedAt: Date.now() });
  dropTokens(user.id, 'reset'); endSessions(user.id, req.auth.sid); changed(); // every other device signs in again
  secLog('password', 'Password changed', req);
  res.json({ ok: true });
});
me.delete('/sessions/:id', (req, res) => {
  const sid = sidByShort(req.auth.user.id, req.params.id);
  if (!sid) return bad(res, 'Not found', 404);
  delete db.sessions[sid]; saveDb(); res.json({ ok: true });
});
me.post('/sessions/end-others', (req, res) => { endSessions(req.auth.user.id, req.auth.sid); res.json({ ok: true }); });
accounts.use('/me', me);

