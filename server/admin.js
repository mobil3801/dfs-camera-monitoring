// The Admin Panel's routes (/api/admin, mounted by api.js behind its sign-in check): dashboard, users, roles and
// their permissions, the security and audit log, and the sign-in settings. Every route names the permission it
// needs (auth.js need); the rules below keep anyone from giving out more than they have themselves.
import express from 'express';
import { db, saveDb, uid, audit, mergeSection, AUTH_DEFAULTS } from './db.js';
import { MODULES, ACTIONS, ACTION_LABELS, ADMIN_ROLE, cleanPermissions } from './permissions.js';
import { sendMail, mailReady } from './mail.js';
import { systemStatus } from './metrics.js';
import { serversApi, findServer, ask } from './servers.js';
import { retune } from './detector.js';
import { sameHost, clamp, paged } from './shared.js';
import { accountProblem, newUser, newPassword, accountMail } from './accounts.js';
import { authSettings, policyText, changed, findUser, findRole, isAdmin, permsOf, endSessions, sessionsOf, dropTokens, need, bad, denied, lockedFor, secLog } from './auth.js';

export const admin = express.Router();
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);

// ---------- no privilege escalation ----------
// An administrator may do everything here. Anyone else with user or role permissions works below their own level:
// they cannot touch a user who has a permission they lack (so never an administrator) or who sees a camera they
// do not (a password reset would let them sign in as that user), cannot hand out a role or a permission they lack,
// cannot give access to cameras they cannot see, and cannot change their own roles.
const mayGrantPerms = (a, perms) => a.admin || perms.every(p => a.can(p));
const mayGrantRoles = (a, roleIds) => a.admin || roleIds.every(id => id !== ADMIN_ROLE && mayGrantPerms(a, findRole(id)?.permissions || []));
const mayTouch = (a, user) => a.admin || (!isAdmin(user) && mayGrantPerms(a, [...permsOf(user)]) && mayGrantAccess(a, cleanAccess(accessOf(user))));
const mayGrantAccess = (a, acc) => a.scope.all || (!acc.all && acc.siteIds.every(a.scope.site) && acc.cameraIds.every(a.scope.cam));
// The console always keeps one administrator who can sign in.
const lastAdmin = user => isAdmin(user) && user.status === 'active' && !db.users.some(u => u !== user && isAdmin(u) && u.status === 'active');
const cleanAccess = b => ({ all: !!b?.all, siteIds: [...new Set((b?.siteIds || []).map(String))].filter(id => db.sites.some(s => s.id === id)),
  cameraIds: [...new Set((b?.cameraIds || []).map(String))].filter(id => db.cameras.some(c => c.id === id)) });
const cleanRoles = ids => [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter(findRole);
const accessOf = u => u.access || { all: true, siteIds: [], cameraIds: [] }; // a record without it sees everything (auth.js scopeOf)
const roleNames = ids => ids.map(id => findRole(id)?.name).filter(Boolean).join(', ') || 'no role';

// ---------- views ----------
const userView = u => ({ id: u.id, username: u.username, email: u.email, name: u.name, roleIds: u.roleIds, status: u.status, emailVerified: u.emailVerified, access: u.access,
  createdAt: u.createdAt, createdBy: u.createdBy, lastLogin: u.lastLogin, lastIp: u.lastIp, locked: lockedFor(u) > 0, admin: isAdmin(u), sessions: sessionsOf(u.id).length, suspendReason: u.suspendReason || '' });
const roleView = r => ({ ...r, permissions: r.id === ADMIN_ROLE ? MODULES.flatMap(m => Object.keys(m.actions).map(k => `${m.id}.${k}`)) : r.permissions, users: db.users.filter(u => u.roleIds.includes(r.id)).length });
const targetUser = (req, res) => {
  const u = findUser(req.params.id);
  if (!u) { bad(res, 'Not found', 404); return null; }
  if (!mayTouch(req.auth, u)) { bad(res, 'This user has more access than you: only someone with at least their permissions and cameras can change the account.', 403); return null; }
  return u;
};

// ---------- dashboard ----------
admin.get('/overview', need('security.view', 'users.view', 'roles.view'), (req, res) => {
  const a = req.auth, users = db.users, day = Date.now() - 864e5, sec = a.can('security.view');
  const of = (...types) => db.audit.filter(x => types.includes(x.type));
  res.json({
    users: { total: users.length, active: users.filter(u => u.status === 'active').length, inactive: users.filter(u => u.status === 'invited' || (u.status === 'active' && !u.lastLogin)).length,
      suspended: users.filter(u => u.status === 'suspended').length, locked: users.filter(u => lockedFor(u) > 0).length, admins: users.filter(isAdmin).length },
    roles: db.roles.length, sessions: Object.keys(db.sessions).length,
    failed24h: sec ? of('login-failed', 'lockout').filter(x => x.t > day).length : undefined,
    recentLogins: sec ? of('login').slice(0, 8) : undefined,
    securityEvents: sec ? db.audit.filter(x => x.type && !['activity', 'login', 'logout'].includes(x.type)).slice(0, 10) : undefined
  });
});

// ---------- system ----------
// The server's health (metrics.js); the AI numbers of the sites this user has whole.
// ?server=<id>: the same numbers of a site server, asked there by the console itself (servers.js; the site server
// gives them to its console alone). Only for someone who has that server's site whole, or all cameras.
admin.get('/system', need('security.view'), async (req, res) => {
  if (!req.query.server) return res.json(systemStatus(id => req.auth.scope.site(id)));
  const s = findServer(String(req.query.server));
  if (!s || !(s.siteId ? req.auth.scope.site(s.siteId) : req.auth.scope.all)) return bad(res, 'Not found', 404);
  try { res.json(await ask(s, 'GET', '/api/admin/system')); } catch (e) { bad(res, e.message, 502); }
});
// Tune (Admin Panel → System): this server's CPU tuning measured and saved now (detector.js retune: tuning.js);
// ?server=<id>: that site server's, asked there. Like an install, for who may install site servers.
admin.post('/system/tune', need('servers.create'), async (req, res) => {
  try {
    if (!req.query.server) return res.json(await retune());
    const s = findServer(String(req.query.server));
    if (!s || !(s.siteId ? req.auth.scope.site(s.siteId) : req.auth.scope.all)) return bad(res, 'Not found', 404);
    res.json(await ask(s, 'POST', '/api/hub/tune', { again: true }, { timeoutMs: 15 * 60e3 }));
  } catch (e) { bad(res, e.message, 409); }
});
// Admin Panel → Site servers (servers.js names each route's permission).
admin.use('/servers', serversApi);

// ---------- users ----------
admin.get('/users', need('users.view'), (req, res) => {
  const { q = '', status = '', role = '' } = req.query, s = String(q).trim().toLowerCase();
  const list = db.users.filter(u => (!s || [u.username, u.email, u.name].some(x => String(x).toLowerCase().includes(s)))
    && (!role || u.roleIds.includes(role))
    && (!status || (status === 'locked' ? lockedFor(u) > 0 : status === 'unverified' ? !u.emailVerified : status === 'inactive' ? u.status === 'invited' || (u.status === 'active' && !u.lastLogin) : u.status === status)))
    .sort((x, y) => x.username.localeCompare(y.username));
  const page = paged(list, req.query);
  res.json({ ...page, items: page.items.map(userView) });
});
admin.get('/users/:id', need('users.view'), (req, res) => {
  const u = findUser(req.params.id);
  if (!u) return bad(res, 'Not found', 404);
  res.json({ ...userView(u), editable: mayTouch(req.auth, u), sessionList: req.auth.can('users.manage') ? sessionsOf(u.id) : undefined });
});
// Body: { username, email, name, roleIds, access, mode: 'password' (with password, confirm) | 'invite' }.
// An invited user has no password yet: the emailed link lets them choose one (accounts.js).
admin.post('/users', need('users.create'), async (req, res) => {
  const b = req.body || {}, a = req.auth, invite = b.mode === 'invite';
  const f = { username: str(b.username, 40), email: str(b.email, 254), name: str(b.name, 80) };
  const roleIds = cleanRoles(b.roleIds), access = cleanAccess(b.access);
  if (invite && !authSettings().invitesEnabled) return bad(res, 'Invitations are turned off (Settings → Security).');
  const problem = accountProblem(f);
  if (problem) return bad(res, problem);
  if (!mayGrantRoles(a, roleIds)) return bad(res, 'You cannot give a role that has more permissions than you have.', 403);
  if (!mayGrantAccess(a, access)) return bad(res, 'You cannot give access to cameras you cannot see yourself.', 403);
  let hash = '';
  if (!invite) { const pw = await newPassword(b, f); if (pw.error) return bad(res, pw.error); hash = pw.hash; if (accountProblem(f)) return bad(res, accountProblem(f)); }
  // An account an administrator makes is theirs to vouch for: its email address counts as confirmed.
  const user = newUser({ ...f, roleIds, access, passwordHash: hash, passwordChangedAt: hash ? Date.now() : 0, status: invite ? 'invited' : 'active', emailVerified: !invite, createdBy: a.user.username });
  db.users.push(user); changed();
  secLog('user', `User ${invite ? 'invited' : 'created'}: ${user.username} (${roleNames(roleIds)})`, req);
  res.json({ user: userView(user), mail: invite ? await accountMail('invite', user, req) : undefined });
});
admin.put('/users/:id', need('users.edit'), (req, res) => {
  const b = req.body || {}, a = req.auth, u = targetUser(req, res);
  if (!u) return;
  const f = { username: b.username === undefined ? u.username : str(b.username, 40), email: b.email === undefined ? u.email : str(b.email, 254) };
  const problem = accountProblem(f, u);
  if (problem) return bad(res, problem);
  const roleIds = b.roleIds === undefined ? u.roleIds : cleanRoles(b.roleIds), access = b.access === undefined ? u.access : cleanAccess(b.access);
  const rolesChanged = [...roleIds].sort().join() !== [...u.roleIds].sort().join();
  if (rolesChanged) {
    if (u === a.user) return bad(res, 'You cannot change your own roles. Ask another administrator.', 403);
    if (!mayGrantRoles(a, roleIds)) return bad(res, 'You cannot give a role that has more permissions than you have.', 403);
    if (lastAdmin(u) && !roleIds.includes(ADMIN_ROLE)) return bad(res, 'This is the only administrator. Make another user an administrator first.', 409);
  }
  if (JSON.stringify(access) !== JSON.stringify(u.access)) {
    if (u === a.user && !a.admin) return bad(res, 'You cannot change your own camera access.', 403);
    if (!mayGrantAccess(a, access)) return bad(res, 'You cannot give access to cameras you cannot see yourself.', 403);
  }
  if (rolesChanged) secLog('role', `Roles of ${u.username} changed: ${roleNames(u.roleIds)} → ${roleNames(roleIds)}`, req);
  if (f.email !== u.email) dropTokens(u.id); // links sent to the old address stop working
  Object.assign(u, f, { roleIds, access }, b.name === undefined ? {} : { name: str(b.name, 80) }, typeof b.emailVerified === 'boolean' ? { emailVerified: b.emailVerified } : {});
  changed();
  secLog('user', `User updated: ${u.username}`, req);
  res.json(userView(u));
});
admin.post('/users/:id/suspend', need('users.edit'), (req, res) => {
  const u = targetUser(req, res);
  if (!u) return;
  if (u === req.auth.user) return bad(res, 'You cannot suspend your own account.', 403);
  if (lastAdmin(u)) return bad(res, 'This is the only administrator. Make another user an administrator first.', 409);
  Object.assign(u, { status: 'suspended', suspendedAt: Date.now(), suspendReason: str(req.body?.reason, 200) });
  endSessions(u.id); dropTokens(u.id); changed();
  secLog('user', `User suspended: ${u.username}${u.suspendReason ? ` (${u.suspendReason})` : ''}`, req);
  res.json(userView(u));
});
// Also unlocks an account that wrong passwords locked.
admin.post('/users/:id/reactivate', need('users.edit'), (req, res) => {
  const u = targetUser(req, res);
  if (!u) return;
  const was = u.status;
  Object.assign(u, { status: u.passwordHash ? 'active' : 'invited', failed: 0, lockedUntil: 0, suspendReason: '' });
  changed();
  secLog('user', was === 'suspended' ? `User reactivated: ${u.username}` : `User unlocked: ${u.username}`, req);
  res.json(userView(u));
});
// Body: { mode: 'set', password, confirm } sets the password now; { mode: 'link' } emails a reset link (and gives
// it to the administrator when no email could go out). Either way the user's sessions end.
admin.post('/users/:id/reset-password', need('users.manage'), async (req, res) => {
  const b = req.body || {}, u = targetUser(req, res);
  if (!u) return;
  if (b.mode === 'set') {
    const pw = await newPassword(b, u);
    if (pw.error) return bad(res, pw.error);
    Object.assign(u, { passwordHash: pw.hash, passwordChangedAt: Date.now(), failed: 0, lockedUntil: 0, ...(u.status === 'invited' ? { status: 'active', emailVerified: true } : {}) });
    dropTokens(u.id); endSessions(u.id, u === req.auth.user ? req.auth.sid : ''); changed();
    secLog('password', `Password of ${u.username} set by an administrator`, req);
    return res.json({ ok: true });
  }
  if (u.status === 'suspended') return bad(res, 'Reactivate the account first.');
  const kind = u.passwordHash ? 'reset' : 'invite';
  const mail = await accountMail(kind, u, req);
  secLog('password', `${kind === 'invite' ? 'Invitation' : 'Password reset link'} for ${u.username} ${mail.sent ? 'emailed' : 'made (not emailed)'}`, req);
  res.json({ ok: true, mail });
});
admin.post('/users/:id/end-sessions', need('users.manage'), (req, res) => {
  const u = targetUser(req, res);
  if (!u) return;
  endSessions(u.id, u === req.auth.user ? req.auth.sid : '');
  secLog('user', `Sessions of ${u.username} ended`, req);
  res.json(userView(u));
});
admin.delete('/users/:id', need('users.delete'), (req, res) => {
  const u = targetUser(req, res);
  if (!u) return;
  if (u === req.auth.user) return bad(res, 'You cannot delete your own account.', 403);
  if (lastAdmin(u)) return bad(res, 'This is the only administrator. Make another user an administrator first.', 409);
  db.users = db.users.filter(x => x !== u);
  endSessions(u.id); dropTokens(u.id); changed();
  secLog('user', `User deleted: ${u.username} (${roleNames(u.roleIds)})`, req);
  res.json({ ok: true });
});

// ---------- roles and permissions ----------
// The role list also fills the user form's role choices, so user managers may read it too.
admin.get('/roles', need('roles.view', 'users.view'), (req, res) => res.json({
  roles: db.roles.map(roleView), modules: MODULES, actions: ACTIONS, actionLabels: ACTION_LABELS, adminRole: ADMIN_ROLE, defaultRoleId: authSettings().defaultRoleId,
  invites: authSettings().invitesEnabled, passwordPolicy: policyText() // for the user form
}));
const roleProblem = (name, self) => (!name ? 'A role needs a name.' : db.roles.some(r => r !== self && r.name.toLowerCase() === name.toLowerCase()) ? 'Another role already has that name.' : '');
// Body: { name, description, permissions } or { name, copyOf: roleId } (duplicate).
admin.post('/roles', need('roles.create'), (req, res) => {
  const b = req.body || {}, src = b.copyOf ? findRole(b.copyOf) : null;
  if (b.copyOf && !src) return bad(res, 'Not found', 404);
  const name = str(b.name, 60) || (src ? `${src.name} copy` : '');
  if (roleProblem(name)) return bad(res, roleProblem(name));
  const permissions = cleanPermissions(src ? roleView(src).permissions : b.permissions);
  if (!mayGrantPerms(req.auth, permissions)) return bad(res, 'You cannot put a permission you do not have into a role.', 403);
  const r = { id: uid('role_'), name, description: str(b.description ?? src?.description, 200), permissions, createdAt: Date.now() };
  db.roles.push(r); changed();
  secLog('role', src ? `Role ${src.name} duplicated as ${r.name}` : `Role created: ${r.name} (${permissions.length} permissions)`, req);
  res.json(roleView(r));
});
admin.put('/roles/:id', need('roles.edit'), (req, res) => {
  const b = req.body || {}, a = req.auth, r = findRole(req.params.id);
  if (!r) return bad(res, 'Not found', 404);
  if (r.system) return bad(res, 'The Administrator role always has every permission and cannot be changed.', 403);
  if (!mayGrantPerms(a, r.permissions)) return bad(res, 'This role has permissions you do not have, so you cannot change it.', 403);
  const name = b.name === undefined ? r.name : str(b.name, 60);
  if (roleProblem(name, r)) return bad(res, roleProblem(name, r));
  const permissions = b.permissions === undefined ? r.permissions : cleanPermissions(b.permissions);
  const added = permissions.filter(p => !r.permissions.includes(p)), removed = r.permissions.filter(p => !permissions.includes(p));
  if (!mayGrantPerms(a, added)) return bad(res, 'You cannot put a permission you do not have into a role.', 403);
  if (name !== r.name) secLog('role', `Role renamed: ${r.name} → ${name}`, req);
  if (added.length || removed.length) secLog('role', `Permissions of role ${name} changed:${added.length ? ` added ${added.join(', ')}` : ''}${added.length && removed.length ? ';' : ''}${removed.length ? ` removed ${removed.join(', ')}` : ''}`, req);
  Object.assign(r, { name, permissions }, b.description === undefined ? {} : { description: str(b.description, 200) });
  changed(); res.json(roleView(r));
});
// A role users still have is deleted only with ?reassign=<roleId>: those users get that role instead.
admin.delete('/roles/:id', need('roles.delete'), (req, res) => {
  const a = req.auth, r = findRole(req.params.id);
  if (!r) return bad(res, 'Not found', 404);
  if (r.system) return bad(res, 'The Administrator role cannot be deleted.', 403);
  if (!mayGrantPerms(a, r.permissions)) return bad(res, 'This role has permissions you do not have, so you cannot delete it.', 403);
  const holders = db.users.filter(u => u.roleIds.includes(r.id)), to = req.query.reassign ? findRole(String(req.query.reassign)) : null;
  if (holders.length) {
    if (!to || to === r) return res.status(409).json({ error: `${holders.length} user${holders.length === 1 ? ' has' : 's have'} this role. Pick the role they get instead.`, users: holders.length });
    if (!mayGrantRoles(a, [to.id])) return bad(res, 'You cannot give a role that has more permissions than you have.', 403);
    if (holders.includes(a.user)) return bad(res, 'You have this role yourself. Ask another administrator to delete it.', 403);
    for (const u of holders) u.roleIds = [...new Set(u.roleIds.map(id => (id === r.id ? to.id : id)))];
  }
  db.roles = db.roles.filter(x => x !== r);
  if (authSettings().defaultRoleId === r.id) authSettings().defaultRoleId = to && to.id !== ADMIN_ROLE ? to.id : '';
  changed();
  secLog('role', `Role deleted: ${r.name}${holders.length ? ` (${holders.length} users moved to ${to.name})` : ''}`, req);
  res.json({ ok: true });
});

// ---------- security and audit log ----------
// ?type=login,logout (any of), ?q= text, ?user=, ?from= &to= (ms). Newest first.
admin.get('/logs', need('security.view'), (req, res) => {
  const { q = '', user = '', from = 0, to = 0 } = req.query, s = String(q).trim().toLowerCase(), who = String(user).trim().toLowerCase();
  const types = String(req.query.type || '').split(',').filter(Boolean);
  const list = db.audit.filter(x => (!types.length || types.includes(x.type || 'activity')) && (!who || String(x.user).toLowerCase() === who)
    && (!s || `${x.msg} ${x.user} ${x.ip || ''}`.toLowerCase().includes(s)) && (!+from || x.t >= +from) && (!+to || x.t <= +to));
  res.json(paged(list, req.query, 50, 500));
});

// ---------- sign-in settings (Settings → Security) ----------
const pubAuth = () => { const s = { ...authSettings() }; s.smtpPass = s.smtpPass ? '********' : ''; return { settings: s, passwordPolicy: policyText(), mailReady: mailReady(s), roles: db.roles.filter(r => r.id !== ADMIN_ROLE).map(r => ({ id: r.id, name: r.name })) }; };
admin.get('/auth-settings', need('security.view'), (req, res) => res.json(pubAuth()));
admin.put('/auth-settings', need('security.configure'), (req, res) => {
  const b = { ...(req.body || {}) }, s = authSettings(), before = JSON.stringify(s);
  if (b.smtpPass === undefined || b.smtpPass === '********') delete b.smtpPass; // a masked password keeps the saved one
  // The saved password stays with the mail server it was saved for (shared.js sameHost).
  if (b.smtpPass === undefined && s.smtpPass && b.smtpHost !== undefined && !sameHost(s.smtpHost, b.smtpHost)) return bad(res, 'The mail server changed: enter its password again (or clear the password field for a server that needs none).');
  if (b.defaultRoleId !== undefined && b.defaultRoleId !== '' && (!findRole(String(b.defaultRoleId)) || b.defaultRoleId === ADMIN_ROLE)) return bad(res, 'Pick a default role that is not the Administrator role.');
  if (b.publicUrl) { try { const u = new URL(String(b.publicUrl)); if (!/^https?:$/.test(u.protocol)) throw 0; b.publicUrl = u.origin + u.pathname.replace(/\/+$/, ''); } catch { return bad(res, 'The console address must look like https://cameras.example.com'); } }
  mergeSection(s, AUTH_DEFAULTS, b);
  for (const k of ['smtpHost', 'smtpUser', 'smtpFrom', 'publicUrl']) s[k] = s[k].trim();
  Object.assign(s, { passwordMinLength: clamp(s.passwordMinLength, 8, 64), sessionTimeoutMin: clamp(s.sessionTimeoutMin, 5, 10080), rememberDays: clamp(s.rememberDays, 1, 365),
    maxFailedAttempts: clamp(s.maxFailedAttempts, 3, 20), lockoutMin: clamp(s.lockoutMin, 1, 1440), inviteExpiryHours: clamp(s.inviteExpiryHours, 1, 720), smtpPort: clamp(s.smtpPort, 1, 65535) });
  // Emailed links need the console's address: an administrator who sets up email is using it right now.
  if (s.smtpHost && !s.publicUrl) s.publicUrl = `${req.secure || String(req.headers['x-forwarded-proto'] || '').startsWith('https') ? 'https' : 'http'}://${req.headers.host}`;
  saveDb();
  if (JSON.stringify(s) !== before) secLog('settings', 'Sign-in settings changed', req);
  res.json(pubAuth());
});
admin.post('/auth-settings/test-email', need('security.configure'), async (req, res) => {
  try {
    await sendMail(authSettings(), { to: req.auth.user.email, subject: 'DFS Camera Monitoring test email', text: 'Outgoing email works. Password reset, email verification and invitation emails will be sent from this address.' });
    audit(`Test email sent to ${req.auth.user.email}`);
    res.json({ ok: true, to: req.auth.user.email });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});
admin.use((req, res) => denied(res)); // nothing else exists under /admin
