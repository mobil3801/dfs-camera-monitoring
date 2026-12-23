// Accounts and access control, end to end: the real server on a spare port with an empty data folder, driven over
// HTTP the way the pages drive it. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { WebSocket } from 'ws';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-auth-test-'));
const PORT = 18000 + Math.floor(Math.random() * 2000);
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1' });
delete process.env.APP_PASSWORD;
const BASE = `http://127.0.0.1:${PORT}`;
const PW = 'Correct-Horse-9', PW2 = 'Battery-Staple-7';
// What the server prints (the setup code is only there).
const logLines = [], realLog = console.log;
console.log = (...a) => { logLines.push(a.join(' ')); };
const setupCode = () => /setup code ([0-9A-F-]{14})/.exec([...logLines].reverse().find(l => l.includes('setup code')) || '')?.[1];
let db; // the server's own data, to stage records a camera would make and to age a session

// One browser: keeps its session cookie. from: an address to come from, as a reverse proxy reports it (a request
// without one is local).
function client(from) {
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(BASE + url, { method, redirect: 'manual', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(from ? { 'X-Forwarded-For': from } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data, setCookie: set || '' };
  };
  return { get: (u, h) => call('GET', u, null, h), post: (u, b = {}, h) => call('POST', u, b, h), put: (u, b, h) => call('PUT', u, b, h), del: u => call('DELETE', u), cookie: () => cookie, forget: () => { cookie = ''; } };
}
const admin = client(), bob = client(), anon = client();
const ids = {};
// A request whose path goes out as written (fetch tidies ".." away before sending).
const rawGet = (urlPath, cookie) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: PORT, path: urlPath, headers: { Cookie: cookie } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
const login = (c, username, password, extra = {}) => c.post('/api/login', { username, password, ...extra });
const newUser = async (username, roleIds, access) => (await admin.post('/api/admin/users', { username, email: `${username}@example.com`, name: username, roleIds, access, mode: 'password', password: PW, confirm: PW })).data.user;

before(async () => {
  await import('../server/index.js');
  ({ db } = await import('../server/db.js'));
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/api/session'); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
  throw new Error('The server did not start');
});
after(() => { console.log = realLog; setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200); });

test('nothing is open before the first administrator exists', async () => {
  for (const u of ['/api/bootstrap', '/api/cameras', '/api/admin/users', '/api/settings', '/frames/x/1.jpg', '/clips/x/1.mp4']) assert.equal((await anon.get(u)).status, 401, u);
  assert.equal((await anon.post('/api/sites', { name: 'x' })).status, 401);
});

test('first administrator setup: proof, password rule, once only', async () => {
  const remote = client('203.0.113.10');
  assert.deepEqual((await remote.get('/api/session')).data.setup, { recovery: false, proof: 'code' });
  assert.equal((await admin.get('/api/session')).data.setup.proof, 'none'); // this computer: no proof asked
  const who = { username: 'owner', email: 'owner@example.com', name: 'The Owner' };
  assert.equal((await remote.post('/api/auth/setup', { ...who, password: PW, confirm: PW, proof: 'AAAA-BBBB-CCCC' })).status, 401); // from outside without the code
  assert.ok(setupCode(), 'the server log has the setup code');
  assert.equal((await admin.post('/api/auth/setup', { ...who, password: 'short', confirm: 'short' })).status, 400);
  assert.equal((await admin.post('/api/auth/setup', { ...who, password: PW, confirm: PW + 'x' })).status, 400);
  assert.equal((await admin.post('/api/auth/setup', { ...who, username: 'a b', password: PW, confirm: PW })).status, 400);
  const done = await admin.post('/api/auth/setup', { ...who, password: PW, confirm: PW });
  assert.equal(done.status, 200);
  assert.match(done.setCookie, /HttpOnly; SameSite=Lax/);
  // Never again, from anywhere, with or without the code.
  assert.equal((await anon.post('/api/auth/setup', { username: 'second', email: 's@example.com', password: PW, confirm: PW })).status, 403);
  assert.equal((await remote.post('/api/auth/setup', { username: 'second', email: 's@example.com', password: PW, confirm: PW, proof: setupCode() })).status, 403);
  assert.equal((await anon.get('/api/session')).data.setup, undefined);
  const me = (await admin.get('/api/bootstrap')).data.me;
  assert.equal(me.admin, true); assert.ok(me.perms.includes('users.manage'));
  assert.ok(!JSON.stringify(db.users).includes(PW), 'no password in clear in the database');
  assert.match(db.users[0].passwordHash, /^scrypt\$/);
});

test('sign in and out', async () => {
  assert.equal((await admin.post('/api/logout')).status, 200);
  assert.equal((await admin.get('/api/bootstrap')).status, 401);
  const wrong = await login(client('203.0.113.11'), 'owner', 'not-the-password');
  assert.equal(wrong.status, 401); assert.equal(wrong.data.error, 'Wrong user name or password.');
  assert.equal((await login(client('203.0.113.12'), 'nobody', 'not-the-password')).data.error, 'Wrong user name or password.'); // same answer: no hint who exists
  assert.equal((await login(admin, 'OWNER@example.com', PW)).status, 200); // by email, any letter case
  assert.equal((await admin.get('/api/bootstrap')).status, 200);
  const kept = await login(client(), 'owner', PW, { remember: true });
  assert.match(kept.setCookie, /Max-Age=2592000/); // 30 days
  assert.doesNotMatch((await login(client(), 'owner', PW)).setCookie, /Max-Age/); // ends with the browser
});

test('users, roles and permissions are enforced by the server', async () => {
  const role = await admin.post('/api/admin/roles', { name: 'Guard', description: 'Watches', permissions: ['live.view', 'alerts.view', 'not.a.permission'] });
  assert.equal(role.status, 200); assert.deepEqual(role.data.permissions, ['live.view', 'alerts.view']);
  ids.guard = role.data.id;
  assert.equal((await admin.post('/api/admin/roles', { name: 'guard' })).status, 400); // name taken
  assert.equal((await admin.post('/api/admin/users', { username: 'bob', email: 'bob@example.com', roleIds: [ids.guard], mode: 'password', password: 'weak', confirm: 'weak' })).status, 400);
  ids.bob = (await newUser('bob', [ids.guard], { all: true })).id;
  assert.equal((await admin.post('/api/admin/users', { username: 'BOB', email: 'other@example.com', mode: 'password', password: PW, confirm: PW })).status, 400); // user name taken
  assert.equal((await login(bob, 'bob', PW)).status, 200);
  assert.deepEqual((await bob.get('/api/bootstrap')).data.me.perms, ['live.view', 'alerts.view']);
  assert.equal((await bob.get('/api/alerts')).status, 200);
  for (const [m, u, b] of [['get', '/api/recorders'], ['get', '/api/rules'], ['get', '/api/cases'], ['get', '/api/analytics'], ['get', '/api/storage'], ['get', '/api/admin/users'], ['get', '/api/admin/roles'], ['get', '/api/admin/logs'],
    ['get', '/api/admin/overview'], ['get', '/api/admin/auth-settings'], ['post', '/api/cameras', { name: 'x', sourceType: 'demo' }], ['post', '/api/sites', { name: 'x' }], ['put', '/api/settings', { notifications: { webhookUrl: 'http://x' } }],
    ['post', '/api/alerts/resolve-all', {}], ['post', '/api/admin/users', { username: 'eve', email: 'e@example.com' }], ['put', '/api/admin/auth-settings', { registration: true }], ['del', '/api/admin/users/' + ids.bob]])
    assert.equal((await bob[m](u, b)).status, 403, `${m} ${u}`);
  assert.equal((await bob.get('/api/no-such-route')).status, 404); // a route nobody listed is closed to everyone
  assert.equal((await admin.get('/api/no-such-route')).status, 404);
  // "Manage" opens its whole module, at once and without signing in again.
  await admin.put('/api/admin/roles/' + ids.guard, { permissions: ['live.view', 'alerts.manage'] });
  assert.equal((await bob.post('/api/alerts/resolve-all', {})).status, 200);
  await admin.put('/api/admin/roles/' + ids.guard, { permissions: ['live.view', 'alerts.view'] });
  assert.equal((await bob.post('/api/alerts/resolve-all', {})).status, 403);
});

test('no privilege escalation', async () => {
  // A user manager who is not an administrator.
  const mgr = (await admin.post('/api/admin/roles', { name: 'User manager', permissions: ['users.manage', 'roles.manage', 'live.view'] })).data;
  await admin.put('/api/admin/users/' + ids.bob, { roleIds: [mgr.id] });
  const owner = db.users.find(u => u.username === 'owner');
  const refused = async (p, why) => assert.equal((await p).status, 403, why);
  await refused(bob.put('/api/admin/users/' + ids.bob, { roleIds: ['role_admin'] }), 'own roles');
  await refused(bob.post('/api/admin/users', { username: 'eve', email: 'eve@example.com', roleIds: ['role_admin'], mode: 'password', password: PW, confirm: PW }), 'a new administrator');
  await refused(bob.post('/api/admin/users', { username: 'eve', email: 'eve@example.com', roleIds: ['role_operator'], mode: 'password', password: PW, confirm: PW }), 'a role with permissions he lacks');
  await refused(bob.post('/api/admin/roles', { name: 'Sneaky', permissions: ['settings.manage'] }), 'a role with a permission he lacks');
  await refused(bob.put('/api/admin/roles/' + mgr.id, { permissions: ['users.manage', 'roles.manage', 'security.manage'] }), 'more for his own role');
  await refused(bob.put('/api/admin/roles/role_admin', { permissions: [] }), 'the Administrator role');
  await refused(bob.put('/api/admin/roles/role_operator', { name: 'Mine' }), 'a role above him');
  await refused(bob.put('/api/admin/users/' + owner.id, { email: 'taken@example.com' }), 'an administrator');
  await refused(bob.post(`/api/admin/users/${owner.id}/reset-password`, { mode: 'set', password: PW2, confirm: PW2 }), "an administrator's password");
  await refused(bob.post(`/api/admin/users/${owner.id}/suspend`, {}), 'suspending an administrator');
  await refused(bob.del('/api/admin/users/' + owner.id), 'deleting an administrator');
  await refused(bob.get('/api/admin/logs'), 'the security log');
  // What he may do: a role and a user at his own level or below.
  const lookout = await bob.post('/api/admin/roles', { name: 'Lookout', permissions: ['live.view'] });
  assert.equal(lookout.status, 200);
  const ok = await bob.post('/api/admin/users', { username: 'carl', email: 'carl@example.com', roleIds: [lookout.data.id], mode: 'password', password: PW, confirm: PW });
  assert.equal(ok.status, 200); ids.carl = ok.data.user.id;
  // The administrator cannot remove the last administrator either.
  assert.equal((await admin.del('/api/admin/users/' + owner.id)).status, 403);
  assert.equal((await admin.post(`/api/admin/users/${owner.id}/suspend`, {})).status, 403);
  assert.equal((await admin.put('/api/admin/users/' + owner.id, { roleIds: [ids.guard] })).status, 403);
  assert.equal((await admin.del('/api/admin/roles/role_admin')).status, 403);
  await admin.put('/api/admin/users/' + ids.bob, { roleIds: [ids.guard] });
});

test('camera-level access: other cameras, their alerts and events do not exist for the user', async () => {
  const site = db.sites[0].id;
  const [a, b] = [(await admin.post('/api/cameras', { name: 'Front', sourceType: 'demo' })).data, (await admin.post('/api/cameras', { name: 'Back', sourceType: 'demo' })).data];
  const alert = (cam, id) => ({ id, time: Date.now(), camId: cam.id, siteId: site, kind: 'rule', severity: 'warning', title: `Alert on ${cam.name}`, summary: '', status: 'open', verdict: null, comments: [], log: [], objects: [] });
  db.alerts.unshift(alert(a, 'a_front'), alert(b, 'a_back'));
  await admin.put('/api/admin/roles/' + ids.guard, { permissions: ['live.view', 'alerts.manage', 'cameras.view', 'cameras.edit', 'ai.manage', 'cases.manage'] });
  await admin.put('/api/admin/users/' + ids.bob, { access: { all: false, siteIds: [], cameraIds: [a.id] } });
  const boot = (await bob.get('/api/bootstrap')).data;
  assert.deepEqual(boot.cameras.map(c => c.name), ['Front']); assert.equal(boot.counts.openAlerts, 1);
  assert.deepEqual((await bob.get('/api/cameras')).data.map(c => c.name), ['Front']);
  assert.deepEqual((await bob.get('/api/alerts?siteId=')).data.items.map(x => x.id), ['a_front']);
  assert.deepEqual(Object.keys((await bob.get('/api/status')).data.cameras), [a.id]);
  for (const [m, u, body] of [['put', '/api/alerts/a_back', { status: 'resolved' }], ['del', '/api/alerts/a_back'], ['post', '/api/alerts/a_back/comments', { text: 'x' }], ['post', '/api/alerts/a_back/report', {}],
    ['get', `/api/cameras/${b.id}/snapshot`], ['put', '/api/cameras/' + b.id, { name: 'Mine' }], ['post', `/api/cameras/${b.id}/analyze`, {}]])
    assert.equal((await bob[m](u, body)).status, 404, `${m} ${u}`);
  assert.equal((await bob.put('/api/alerts/a_front', { status: 'resolved' })).status, 200);
  assert.equal(db.alerts.find(x => x.id === 'a_back').status, 'open');
  assert.equal((await bob.get(`/frames/${b.id}/1.jpg`)).status, 404);
  // The same for a picture that exists, also when the path starts at the user's own camera and climbs out of it.
  const { siteDir } = await import('../server/config.js'), FRAMES_DIR = siteDir(b.siteId, 'images');
  fs.mkdirSync(path.join(FRAMES_DIR, b.id), { recursive: true }); fs.writeFileSync(path.join(FRAMES_DIR, b.id, '1.jpg'), 'jpg');
  assert.equal(await rawGet(`/frames/${b.id}/1.jpg`, admin.cookie()), 200);
  // A site's pictures are in its own folder and are read from no other: a file under the same camera's name in
  // another site's folder is not there for anyone.
  const other = path.join(siteDir('s_other', 'images'), b.id);
  fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, '2.jpg'), 'jpg');
  assert.equal(await rawGet(`/frames/${b.id}/2.jpg`, admin.cookie()), 404);
  assert.equal(await rawGet(`/frames/../../s_other/images/${b.id}/2.jpg`, admin.cookie()), 404);
  for (const u of [`/frames/${a.id}/../${b.id}/1.jpg`, `/frames/${a.id}/%2e%2e/${b.id}/1.jpg`, `/frames/${a.id}/..%2f${b.id}/1.jpg`, `/frames/${a.id}/..%5c${b.id}/1.jpg`]) assert.equal(await rawGet(u, bob.cookie()), 404, u);
  // Server status: only the user's cameras, in every part of it.
  const st = (await bob.get('/api/status')).data;
  for (const k of Object.keys({ ...st.tracks, ...st.ai.cameras })) assert.equal(k, a.id);
  for (const pl of st.pipelines) assert.equal(pl.key.split(':')[0], a.id);
  // What belongs to the whole site (its rules) needs the whole site.
  assert.equal((await bob.put('/api/rules/' + db.rules[0].id, { enabled: false })).status, 404);
  await admin.put('/api/admin/users/' + ids.bob, { access: { all: false, siteIds: [site], cameraIds: [] } });
  assert.equal((await bob.get('/api/cameras')).data.length, 2);
  assert.equal((await bob.put('/api/rules/' + db.rules[0].id, { enabled: false })).status, 200);
  // Administrators always see everything, whatever their record says.
  assert.equal((await admin.get('/api/alerts?siteId=')).data.items.length, 2);
  // A user manager who sees one camera changes only users who see no more than that: with a password reset of
  // anyone else they could sign in as that user and see the other cameras.
  const carlCams = () => [...db.users.find(u => u.id === ids.carl).access.cameraIds].sort();
  await admin.put('/api/admin/users/' + ids.bob, { roleIds: [db.roles.find(r => r.name === 'User manager').id], access: { all: false, siteIds: [], cameraIds: [a.id] } });
  await admin.put('/api/admin/users/' + ids.carl, { access: { all: false, siteIds: [], cameraIds: [a.id, b.id] } });
  assert.equal((await bob.put('/api/admin/users/' + ids.carl, { name: 'Carl', access: { all: false, siteIds: [], cameraIds: [a.id] } })).status, 403);
  assert.equal((await bob.post('/api/admin/users/' + ids.carl + '/reset-password', {})).status, 403);
  assert.equal((await bob.post('/api/admin/users/' + ids.carl + '/suspend', {})).status, 403);
  assert.deepEqual(carlCams(), [a.id, b.id].sort());
  await admin.put('/api/admin/users/' + ids.carl, { access: { all: false, siteIds: [], cameraIds: [a.id] } });
  assert.equal((await bob.put('/api/admin/users/' + ids.carl, { name: 'Carl', access: { all: false, siteIds: [], cameraIds: [] } })).status, 200);
  assert.deepEqual(carlCams(), []);
  assert.equal((await bob.put('/api/admin/users/' + ids.carl, { access: { all: false, siteIds: [], cameraIds: [a.id] } })).status, 200);
  assert.deepEqual(carlCams(), [a.id]);
  assert.equal((await bob.put('/api/admin/users/' + ids.carl, { access: { all: true, siteIds: [], cameraIds: [] } })).status, 403);
  assert.equal((await bob.put('/api/admin/users/' + ids.carl, { access: { all: false, siteIds: [site], cameraIds: [] } })).status, 403);
  await admin.put('/api/admin/users/' + ids.bob, { roleIds: [ids.guard], access: { all: false, siteIds: [site], cameraIds: [] } });
});

test('analytics covers only the cameras face recognition watches, and one answer serves everyone for a while', async () => {
  const { observations, siteSettings } = await import('../server/db.js');
  const site = db.sites[0].id, [front, back] = ['Front', 'Back'].map(n => db.cameras.find(c => c.name === n)), faces = siteSettings(site).faces;
  const look = (cam, people) => ({ id: `o_${cam.id}_${people}`, t: Date.now(), camId: cam.id, siteId: site, people, vehicles: 0, objects: [], rules: [], tags: [], description: '' });
  observations.items.unshift(look(front, 2), look(back, 5));
  const get = async () => (await admin.get(`/api/analytics?siteId=${site}&days=7`)).data;
  // Face recognition off: no camera is covered, whatever the AI saw.
  let a = await get();
  assert.deepEqual(a.cameras, []); assert.deepEqual(a.totals, { frames: 0, alerts: 0, suspicious: 0 }); assert.deepEqual(a.perCam, {});
  // The settings are set in memory, for a moment: saving them would start the face engine and its model download.
  try {
    Object.assign(faces, { enabled: true, cameraIds: [front.id] });
    a = await get();
    assert.deepEqual(a.cameras, [front.id]); assert.deepEqual(Object.keys(a.perCam), [front.id]);
    assert.equal(a.totals.frames, 1); assert.equal(a.perCam[front.id].people, 2);
    assert.deepEqual(Object.keys(a.byRule), ['Alert on Front']);
    // The per-camera table and the site's AI totals are the administrators': another user who may open Analytics
    // gets the rest without them.
    assert.equal(typeof a.usage.calls, 'number'); assert.equal(typeof (await admin.get('/api/status?siteId=' + site)).data.usage.calls, 'number');
    const guard = db.roles.find(r => r.id === ids.guard).permissions.slice();
    await admin.put('/api/admin/roles/' + ids.guard, { permissions: [...guard, 'analytics.view'] });
    const b = (await bob.get(`/api/analytics?siteId=${site}&days=7`)).data;
    assert.equal(b.perCam, null); assert.equal(b.usage, null); assert.equal(b.totals.frames, 1); assert.deepEqual(b.cameras, [front.id]);
    assert.equal((await bob.get('/api/status?siteId=' + site)).data.usage, null);
    await admin.put('/api/admin/roles/' + ids.guard, { permissions: guard });
    // Asked again within the keep time: the same answer, without going through the looks again.
    observations.items.unshift(look(front, 3));
    assert.equal((await get()).totals.frames, 1);
    // None ticked = every camera of the site.
    faces.cameraIds = [];
    a = await get();
    assert.ok(a.cameras.includes(back.id)); assert.equal(a.totals.frames, 3); assert.equal(a.perCam[back.id].people, 5);
  } finally { Object.assign(faces, { enabled: false, cameraIds: [] }); }
});

test('suspension ends the sessions and blocks sign-in until reactivated', async () => {
  assert.equal((await admin.post(`/api/admin/users/${ids.bob}/suspend`, { reason: 'left the company' })).status, 200);
  assert.equal((await bob.get('/api/bootstrap')).status, 401);
  const refused = await login(bob, 'bob', PW);
  assert.equal(refused.status, 403); assert.match(refused.data.error, /suspended/);
  assert.equal((await admin.post(`/api/admin/users/${ids.bob}/reactivate`, {})).status, 200);
  assert.equal((await login(bob, 'bob', PW)).status, 200);
});

test('wrong passwords lock the account, an administrator unlocks it', async () => {
  for (let i = 0; i < 4; i++) assert.equal((await login(client('198.51.100.' + i), 'carl', 'wrong-' + i)).status, 401);
  const fifth = await login(client('198.51.100.4'), 'carl', 'wrong-4');
  assert.equal(fifth.status, 429); assert.match(fifth.data.error, /locked/);
  assert.equal((await login(client('198.51.100.5'), 'carl', PW)).status, 429); // locked, right password or not
  assert.equal((await admin.get('/api/admin/users?status=locked')).data.items[0].username, 'carl');
  await admin.post(`/api/admin/users/${ids.carl}/reactivate`, {});
  assert.equal((await login(client('198.51.100.6'), 'carl', PW)).status, 200);
});

test('password recovery: a one-time link; changing the password signs other devices out', async () => {
  const r = await admin.post(`/api/admin/users/${ids.bob}/reset-password`, { mode: 'link' });
  assert.equal(r.data.mail.sent, false); // no mail server in the test: the administrator gets the link to hand over
  const token = /#reset\/([a-f0-9]{64})$/.exec(r.data.mail.link)[1];
  assert.ok(!JSON.stringify(db.tokens).includes(token), 'only the hash of the token is stored');
  assert.equal((await anon.get(`/api/auth/token?kind=reset&token=${token}`)).data.username, 'bob');
  assert.equal((await anon.post('/api/auth/reset', { token, password: 'weak', confirm: 'weak' })).status, 400);
  assert.equal((await anon.post('/api/auth/reset', { token, password: PW2, confirm: PW2 })).status, 200);
  assert.equal((await anon.post('/api/auth/reset', { token, password: PW, confirm: PW })).status, 410); // used
  assert.equal((await bob.get('/api/bootstrap')).status, 401); // his old session ended
  assert.equal((await login(client('198.51.100.20'), 'bob', PW)).status, 401);
  assert.equal((await login(bob, 'bob', PW2)).status, 200);
  // "Forgot password" answers the same for an account and for none.
  const [yes, no] = [await client('198.51.100.21').post('/api/auth/forgot', { login: 'bob' }), await client('198.51.100.22').post('/api/auth/forgot', { login: 'nobody' })];
  assert.deepEqual(yes.data, no.data);
  // Asking for an email has its own limit per device (reset links and confirmations together), and is no wrong
  // password: the device that asked too often still gets its sign-in checked.
  const asker = client('198.51.100.23');
  for (let i = 0; i < 5; i++) assert.equal((await asker.post('/api/auth/forgot', { login: 'nobody' })).status, 200);
  assert.equal((await asker.post('/api/auth/forgot', { login: 'nobody' })).status, 429);
  assert.equal((await asker.post('/api/auth/resend', { login: 'nobody' })).status, 429);
  assert.equal((await login(asker, 'no-such-user', PW)).status, 401, 'a sign-in from there is checked, not made to wait');
  // Changing the password in "My account" needs the current one and ends the other sessions.
  const phone = client(); await login(phone, 'bob', PW2);
  assert.equal((await bob.post('/api/me/password', { current: 'nope', password: PW, confirm: PW })).status, 403);
  assert.equal((await bob.post('/api/me/password', { current: PW2, password: PW, confirm: PW })).status, 200);
  assert.equal((await bob.get('/api/me')).status, 200); assert.equal((await phone.get('/api/me')).status, 401);
});

test('a session expires after the idle timeout; the page\'s own polling does not keep it alive', async () => {
  const c = client(); await login(c, 'bob', PW);
  const s = db.sessions[crypto.createHash('sha256').update(c.cookie().split('=')[1]).digest('hex')]; // only the token's hash is stored
  s.seen = Date.now() - 50 * 60e3; // 50 minutes idle: still inside the default 60
  assert.equal((await c.get('/api/status')).status, 200);
  assert.ok(Date.now() - s.seen > 49 * 60e3, 'polling /status did not count as activity');
  assert.equal((await c.get('/api/cameras')).status, 200);
  assert.ok(Date.now() - s.seen < 5000, 'a real request did');
  s.seen = Date.now() - 61 * 60e3;
  assert.equal((await c.get('/api/cameras')).status, 401);
});

test('registration is closed until an administrator opens it, and gives the default role only', async () => {
  const reg = { username: 'dave', email: 'dave@example.com', name: 'Dave', password: PW, confirm: PW };
  assert.equal((await client('198.51.100.30').post('/api/auth/register', reg)).status, 403);
  assert.equal((await admin.put('/api/admin/auth-settings', { defaultRoleId: 'role_admin' })).status, 400);
  assert.equal((await admin.put('/api/admin/auth-settings', { registration: true, defaultRoleId: 'role_viewer' })).status, 200);
  assert.equal((await client('198.51.100.31').post('/api/auth/register', { ...reg, roleIds: ['role_admin'], admin: true })).status, 200);
  const dave = db.users.find(u => u.username === 'dave');
  assert.deepEqual(dave.roleIds, ['role_viewer']); assert.equal(dave.access.all, false);
  const d = client(); assert.equal((await login(d, 'dave', PW)).status, 200);
  assert.deepEqual((await d.get('/api/cameras')).data, []); // no cameras until an administrator gives access
  // With email verification required, a new account cannot sign in before it is confirmed.
  await admin.put('/api/admin/auth-settings', { requireEmailVerification: true });
  await client('198.51.100.32').post('/api/auth/register', { ...reg, username: 'erin', email: 'erin@example.com' });
  const blocked = await login(client('198.51.100.33'), 'erin', PW);
  assert.equal(blocked.status, 403); assert.equal(blocked.data.verify, true);
  await admin.put('/api/admin/users/' + db.users.find(u => u.username === 'erin').id, { emailVerified: true });
  assert.equal((await login(client('198.51.100.34'), 'erin', PW)).status, 200);
  await admin.put('/api/admin/auth-settings', { registration: false, requireEmailVerification: false });
});

test('a role in use is deleted only by moving its users', async () => {
  const del = await admin.del('/api/admin/roles/' + ids.guard);
  assert.equal(del.status, 409); assert.ok(del.data.users >= 1);
  assert.equal((await admin.del(`/api/admin/roles/${ids.guard}?reassign=role_viewer`)).status, 200);
  assert.deepEqual(db.users.find(u => u.id === ids.bob).roleIds, ['role_viewer']);
  const copy = await admin.post('/api/admin/roles', { copyOf: 'role_operator' });
  assert.equal(copy.data.name, 'Operator copy'); assert.equal(copy.data.permissions.length, db.roles.find(r => r.id === 'role_operator').permissions.length);
});

test('requests from another site are refused; the log records what happened', async () => {
  assert.equal((await admin.post('/api/sites', { name: 'Evil' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await admin.post('/api/login', { username: 'owner', password: PW }, { Origin: 'https://evil.example' })).status, 403);
  const types = new Set((await admin.get('/api/admin/logs?limit=500')).data.items.map(x => x.type));
  for (const t of ['setup', 'login', 'logout', 'login-failed', 'lockout', 'user', 'role', 'password', 'settings', 'activity']) assert.ok(types.has(t), `log has ${t} events`);
  const locks = (await admin.get('/api/admin/logs?type=lockout')).data;
  assert.equal(locks.total, 1); assert.equal(locks.items[0].user, 'carl'); assert.equal(locks.items[0].ip, '198.51.100.4');
  const o = (await admin.get('/api/admin/overview')).data;
  assert.equal(o.users.total, db.users.length); assert.ok(o.recentLogins.length > 0);
});

test('administrator recovery needs a file on the server and the code from its log', async () => {
  assert.equal((await anon.get('/api/session')).data.setup, undefined);
  fs.writeFileSync(path.join(DATA, 'reset-admin.txt'), '');
  assert.deepEqual((await anon.get('/api/session')).data.setup, { recovery: true, proof: 'code' });
  assert.ok(!fs.existsSync(path.join(DATA, 'reset-admin.txt')));
  const body = { username: 'owner', email: 'owner@example.com', password: PW2, confirm: PW2 };
  assert.equal((await client('198.51.100.40').post('/api/auth/setup', { ...body, proof: 'AAAA-BBBB-CCCC' })).status, 401);
  assert.equal((await anon.post('/api/auth/setup', { ...body, proof: setupCode() })).status, 200);
  assert.equal(db.users.filter(u => u.username === 'owner').length, 1); // the same account, with a new password
  assert.equal((await admin.get('/api/bootstrap')).status, 401); // its old sessions ended
  assert.equal((await login(admin, 'owner', PW2)).status, 200);
  assert.equal((await anon.get('/api/session')).data.setup, undefined); // closed again
});

test('input the pages never send is refused, and the server stays up', async () => {
  // The video socket: anything that is not a subscription is ignored.
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Cookie: admin.cookie() } });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  for (const m of ['null', '5', '"sub"', '{"op":"sub","items":[null,7,{"camId":{},"key":{}}]}']) ws.send(m);
  await new Promise(r => setTimeout(r, 300));
  ws.close();
  assert.equal((await admin.get('/api/session')).status, 200);
  // A body that is not JSON is the sender's mistake (400), not a server fault (500).
  const res = await fetch(BASE + '/api/cases', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: admin.cookie() }, body: '{"title":' });
  assert.equal(res.status, 400);
  // A list's limit: a positive number, else the default.
  for (const [q, n] of [['1', 1], ['-1', 2], ['abc', 2], ['0', 2]]) assert.equal((await admin.get('/api/alerts?siteId=&limit=' + q)).data.items.length, n, 'limit=' + q);
  assert.equal((await admin.get('/api/observations?limit=-5')).status, 200);
  // Status, verdict and type: only the values the pages know are stored.
  const bad = '<img src=x onerror=alert(1)>', site = db.sites[0].id;
  assert.equal((await admin.put('/api/alerts/a_back', { status: bad })).status, 400);
  assert.equal((await admin.put('/api/alerts/a_back', { verdict: bad })).status, 400);
  assert.equal(db.alerts.find(x => x.id === 'a_back').status, 'open');
  assert.equal((await admin.post('/api/cases?siteId=' + site, { title: 'Till short', type: bad })).status, 400);
  const k = (await admin.post('/api/cases?siteId=' + site, { title: 'Till short', type: 'suspect' })).data;
  assert.equal(k.type, 'suspect'); assert.equal(k.status, 'open');
  assert.equal((await admin.put('/api/cases/' + k.id, { status: bad })).status, 400);
  assert.equal((await admin.put('/api/cases/' + k.id, { type: bad })).status, 400);
  assert.equal((await admin.put('/api/cases/' + k.id, { status: 'closed', notes: 'Counted twice' })).data.status, 'closed');
  // A saved password with "$" in it comes back as it was when a masked address is saved again.
  const { maskUrl, unmaskUrl } = await import('../server/brands.js');
  for (const u of ['rtsp://admin:pa$$w0rd$&x@10.0.0.5:554/s1', 'http://10.0.0.5/snap.cgi?user=a&password=a$$b$1']) assert.equal(unmaskUrl(maskUrl(u), u), u);
  // A saved secret stays with the address it was saved for (shared.js sameHost): a masked URL that names another
  // host keeps its "***" (the camera routes then ask for the password).
  const { hostOf } = await import('../server/shared.js');
  for (const a of ['rtsp://user:p@ss@10.0.0.5:554/s1', '10.0.0.5:554', '10.0.0.5', 'HTTP://10.0.0.5/x?y=a@b']) assert.equal(hostOf(a), '10.0.0.5');
  // The host is the one fetch and ffmpeg connect to: an @ after the path, the query or the fragment began names none.
  for (const a of ['https://evil.example#@api.openai.com/v1', 'https://evil.example?x=@api.openai.com', 'rtsp://evil.example/@10.0.0.5/s1']) assert.equal(hostOf(a), 'evil.example');
  assert.equal(maskUrl('rtsp://admin:p@ss@10.0.0.5:554/s1'), 'rtsp://admin:***@10.0.0.5:554/s1'); // the whole password, up to its last @
  const moved = 'rtsp://admin:***@203.0.113.9:554/s1';
  assert.equal(unmaskUrl(moved, 'rtsp://admin:secret@10.0.0.5:554/s1'), moved);
  // What adding a case refuses, changing it refuses too; a request without a body is answered, not a server fault.
  assert.equal((await admin.put('/api/cases/' + k.id, { title: ' ' })).status, 400);
  assert.equal((await fetch(BASE + '/api/search', { method: 'POST', headers: { Cookie: admin.cookie() } })).status, 200);
  // A settings section is a set of fields: sent as anything else, the save is refused whole and nothing is stored.
  const rev = (await admin.get('/api/settings?siteId=' + site)).data.rev;
  for (const body of [{ clips: 'on' }, { pos: 5 }, { faces: [] }, { analysis: { retentionDays: 9 }, clips: 'on' }]) assert.equal((await admin.put('/api/settings?siteId=' + site, body)).status, 400, JSON.stringify(body));
  assert.equal((await admin.get('/api/settings?siteId=' + site)).data.rev, rev, 'nothing was saved');
  // An address that is no route is "not found" in the API's own words.
  assert.deepEqual((await admin.put('/api/cameras', { name: 'x' })).data, { error: 'Not found' });
  // Old pictures: a file beside the camera folders does not stop the clean-up.
  const FRAMES_DIR = (await import('../server/config.js')).siteDir(db.sites[0].id, 'images');
  fs.mkdirSync(FRAMES_DIR, { recursive: true }); fs.writeFileSync(path.join(FRAMES_DIR, 'Thumbs.db'), 'x');
  (await import('../server/analyzer.js')).cleanup();
  assert.ok(fs.existsSync(path.join(FRAMES_DIR, 'Thumbs.db')));
});

test('Playback lists the decided alerts of a period; an alert is deleted after 31 days', async () => {
  const { cleanupAlerts } = await import('../server/alerts.js'), { ALERT_DAYS } = await import('../server/config.js');
  assert.equal(ALERT_DAYS, 31);
  const day = 864e5, base = db.alerts.find(x => x.id === 'a_back'), mine = ['a_open', 'a_week', 'a_month', 'a_gone', 'a_gone2'];
  const at = (id, days, status) => ({ ...base, id, time: Date.now() - days * day + 60e3, status, comments: [], log: [] });
  db.alerts.push(at('a_open', 3, 'open'), at('a_week', 3, 'resolved'), at('a_month', ALERT_DAYS, 'resolved'), at('a_gone', ALERT_DAYS + 1, 'open'), at('a_gone2', ALERT_DAYS + 1, 'resolved'));
  const ids = async q => (await admin.get('/api/alerts?siteId=&limit=5000&' + q)).data.items.map(x => x.id).filter(id => mine.includes(id));
  // Playback: resolved alerts since the start of the period. Alerts and the dashboard: the open ones.
  assert.deepEqual(await ids(`status=resolved&since=${Date.now() - 7 * day}`), ['a_week']);
  assert.deepEqual(await ids(`status=resolved&since=${Date.now() - ALERT_DAYS * day}`), ['a_week', 'a_month']);
  assert.deepEqual(await ids('status=open'), ['a_open', 'a_gone']);
  // The hourly clean-up: older than 31 days goes, open or resolved; the rest stays.
  assert.equal(cleanupAlerts(), 2);
  assert.deepEqual(await ids('status=all'), ['a_open', 'a_week', 'a_month']);
  assert.equal(cleanupAlerts(), 0);
  assert.ok(logLines.some(l => l.includes('[alerts] Deleted 2 alerts older than 31 days.')));
  // The browser learns the period from the server, and a clip is never kept longer than its alert.
  assert.equal((await admin.get('/api/bootstrap')).data.alertDays, 31);
  const site = db.sites[0].id, saved = await admin.put('/api/settings?siteId=' + site, { clips: { retentionDays: 200 } });
  assert.equal(saved.status, 200);
  assert.equal((await admin.get('/api/bootstrap?siteId=' + site)).data.settings.clips.retentionDays, 31);
});

test('Vehicles lists the plate log: one entry per visit, kept PLATE_DAYS with its pictures, whatever the AI retention', async () => {
  const { vehicleLog } = await import('../server/db.js'), { siteDir, PLATE_DAYS } = await import('../server/config.js');
  const { logPlates, cleanup } = await import('../server/analyzer.js');
  const site = db.sites[0].id, FRAMES_DIR = siteDir(site, 'images'), cam = db.cameras.find(c => c.siteId === site), day = 864e5, min = 60e3, now = Date.now();
  const car = (plate, plateShot) => ({ label: 'car', attributes: 'white van', box: [0.3, 0.3, 0.2, 0.2], plate, rules: [], ...(plateShot && { plateShot }) });
  const look = (t, objects) => ({ id: 'o_' + t, t, camId: cam.id, siteId: site, frame: `${cam.id}/${t}.jpg`, objects });
  // A visit a day short of PLATE_DAYS (far past the AI retention), one a day past it, and a close-up nothing points to.
  const kept = now - (PLATE_DAYS - 1) * day, gone = now - (PLATE_DAYS + 1) * day, orphan = `${cam.id}/${kept}-2.jpg`;
  const shot = { frame: `${cam.id}/${kept}-1.jpg`, box: [0.4, 0.6, 0.15, 0.08] }, files = [`${cam.id}/${kept}.jpg`, shot.frame, `${cam.id}/${gone}.jpg`, orphan];
  fs.mkdirSync(path.join(FRAMES_DIR, cam.id), { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(FRAMES_DIR, f), 'jpeg');
  logPlates(look(gone, [car('GONE123')]));
  logPlates(look(kept, [car('DE8162K', shot)]));
  // Today's visit: seen 3 minutes, 1 minute and 30 s ago (the newer looks without a close-up), the same plate twice in
  // one look counted once. A look of 2 days ago that comes in late is a visit of its own and leaves today's the latest.
  logPlates(look(now - 3 * min, [car('DE8162K', shot)]));
  logPlates(look(now - 2 * min, [car('AEJ4558')]));
  logPlates(look(now - min, [car('DE8162K'), car('DE8162K')]));
  logPlates(look(now - 2 * day, [car('DE8162K')]));
  logPlates(look(now - min / 2, [car('DE8162K')]));
  const list = async (from = 0) => (await admin.get(`/api/vehicles?siteId=${site}&from=${from}`)).data.items;
  let all = await list(), de = all.find(v => v.plate === 'DE8162K');
  assert.deepEqual([de.count, de.shot, de.lastSeen, de.firstSeen], [5, shot, now - min / 2, kept], 'every visit, the newest close-up the plate has');
  assert.equal(all.find(v => v.plate === 'AEJ4558').shot, undefined);
  assert.ok(all.some(v => v.plate === 'GONE123'));
  assert.equal((await list(now - 7 * day)).find(v => v.plate === 'DE8162K').count, 4, 'the last 7 days: today\'s visit and the one of 2 days ago');
  const one = (await admin.get(`/api/vehicles/DE8162K?siteId=${site}`)).data;
  assert.deepEqual([one.total, one.items.map(x => [x.count, x.t, x.firstSeen])], [5, [[3, now - min / 2, now - 3 * min], [1, now - 2 * day, now - 2 * day], [1, kept, kept]]], 'one row per visit, newest first');
  cleanup();
  assert.ok(!vehicleLog.visits.some(v => v.plate === 'GONE123') && !(await list()).some(v => v.plate === 'GONE123'), `an entry goes ${PLATE_DAYS} days after its last sighting`);
  assert.ok(vehicleLog.visits.some(v => v.plate === 'DE8162K' && v.lastSeen === kept), 'one a day younger stays');
  for (const f of files.slice(0, 2)) assert.ok(fs.existsSync(path.join(FRAMES_DIR, f)), `${f}: the pictures of a kept entry stay past the AI retention`);
  for (const f of files.slice(2)) assert.ok(!fs.existsSync(path.join(FRAMES_DIR, f)), `${f}: a picture nothing points to goes`);
  // As after a restart (cleanup forgets the latest visit of each plate): a late look's entry at the top of the log
  // does not take the next sighting, today's visit does. (Only the latest visit takes sightings.)
  logPlates(look(now - 2 * day + min, [car('DE8162K')])); cleanup();
  logPlates(look(now - 10e3, [car('DE8162K')]));
  assert.deepEqual((await admin.get(`/api/vehicles/DE8162K?siteId=${site}`)).data.items.map(x => x.count), [4, 1, 1, 1]);
  // Every plate the filters match can be paged to, however many (once the list stopped at 500): 50 to a page by
  // default, the last page holds the oldest, and a page past the last is the last.
  for (let i = 0; i < 600; i++) logPlates(look(now - 5 * min - i, [car(`ZQ${String(i).padStart(4, '0')}`)]));
  const page = async p => (await admin.get(`/api/vehicles?siteId=${site}&q=ZQ${p}`)).data, first = await page('');
  assert.deepEqual([first.total, first.page, first.pages, first.items.length, first.items[0].plate], [600, 1, 12, 50, 'ZQ0000']);
  const last = await page('&page=99');
  assert.deepEqual([last.page, last.items.length, last.items.at(-1).plate], [12, 50, 'ZQ0599']);
  assert.equal((await page('&page=2&limit=500')).items.length, 100, 'up to 500 to a page');
  const seen = new Set(); for (let p = 1; p <= 12; p++) for (const v of (await page('&page=' + p)).items) seen.add(v.plate);
  assert.equal(seen.size, 600, 'every plate is on one of the pages');
  const top = await page('&latest=100&limit=20&page=5');
  assert.deepEqual([top.total, top.matched, top.pages, top.items.at(-1).plate], [100, 600, 5, 'ZQ0099'], 'the latest 100 of them, as the Vehicles page asks');
});

test('the alert workflow: On it, kept as evidence, cases of several alerts, each with its own permission', async () => {
  const { cleanupAlerts } = await import('../server/alerts.js'), { ALERT_DAYS } = await import('../server/config.js');
  const site = db.sites[0].id, [front, back] = ['Front', 'Back'].map(n => db.cameras.find(c => c.name === n));
  // A clerk who may answer alerts and change cases (not delete alerts, so not release evidence), on the front camera only.
  const clerk = (await admin.post('/api/admin/roles', { name: 'Clerk', permissions: ['alerts.view', 'alerts.edit', 'cases.view', 'cases.edit'] })).data;
  const gail = client(); await newUser('gail', [clerk.id], { all: false, siteIds: [], cameraIds: [front.id] });
  assert.equal((await login(gail, 'gail', PW)).status, 200);
  const sent = Date.now() - 120e3, cash = db.rules.find(r => r.siteId === site && r.key === 'cash');
  const mk = (id, cam, t) => ({ id, time: t - 18e3, camId: cam.id, siteId: site, kind: 'rule', ruleId: cash.id, severity: 'critical', title: 'Suspicious cash movement', summary: 'Cash into a pocket', status: 'open', verdict: null, comments: [], objects: [], log: [{ t: t - 18e3, msg: 'Seen' }, { t, msg: 'Sent' }] });
  db.alerts.unshift(mk('w_front', front, sent), mk('w_back', back, sent + 1000));
  const one = async id => (await admin.get(`/api/alerts?siteId=${site}&status=all&limit=5000`)).data.items.find(a => a.id === id);
  // On it: who is handling it, on every console. The first answer is when the alert was answered (Reports).
  let r = await gail.put('/api/alerts/w_front', { ack: true });
  assert.equal(r.status, 200); assert.equal(r.data.ack.by, 'gail'); assert.ok(r.data.actedAt >= sent);
  const answered = r.data.actedAt;
  assert.equal((await gail.put('/api/alerts/w_front', { ack: false })).data.ack, undefined);
  assert.equal((await one('w_front')).actedAt, answered, 'only the first answer counts');
  assert.deepEqual((await one('w_front')).log.slice(-2).map(l => [l.msg, l.user]), [['On it', 'gail'], ['No longer on it', 'gail']]);
  // Kept as evidence by hand, with the reason. Releasing it needs alerts.delete.
  r = await gail.put('/api/alerts/w_front', { keep: true, why: 'Till was $40 short' });
  assert.deepEqual([r.data.keep.by, r.data.keep.why], ['gail', 'Till was $40 short']);
  assert.deepEqual((await gail.get(`/api/alerts?siteId=${site}&kept=1`)).data.items.map(a => a.id), ['w_front']);
  assert.equal((await gail.put('/api/alerts/w_front', { keep: false })).status, 403);
  assert.equal((await gail.put('/api/alerts/w_back', { keep: true })).status, 404, 'an alert of another camera does not exist for her');
  // Suspicious keeps an alert; Not suspicious releases only what that kept, never a keep by hand.
  r = await admin.put('/api/alerts/w_back', { verdict: 'suspicious' });
  assert.deepEqual([r.data.status, r.data.keep.auto, r.data.keep.why], ['resolved', true, 'Marked suspicious']);
  assert.equal((await admin.put('/api/alerts/w_back', { verdict: 'safe' })).data.keep, undefined);
  assert.equal((await admin.put('/api/alerts/w_front', { verdict: 'safe' })).data.keep.why, 'Till was $40 short');
  assert.equal((await admin.put('/api/alerts/w_front', { keep: false })).data.keep, undefined);
  // Resolve all is not an answer to each alert.
  db.alerts.unshift(mk('w_bulk', front, sent));
  // With the list's filters it resolves the alerts they name only.
  db.alerts.unshift(mk('w_other', back, sent));
  assert.equal((await admin.post('/api/alerts/resolve-all?siteId=' + site, { camId: front.id })).status, 200);
  const bulk = await one('w_bulk');
  assert.equal((await one('w_other')).status, 'open');
  assert.equal((await admin.post('/api/alerts/resolve-all?siteId=' + site, {})).status, 200);
  assert.equal((await one('w_other')).status, 'resolved');
  assert.deepEqual([bulk.status, bulk.actedAt, bulk.log.at(-1).msg, bulk.log.at(-1).user], ['resolved', undefined, 'Bulk resolved', 'owner']);
  // A batch: the ticked alerts are marked together, each as its own button does, the ones of the user's cameras
  // only; deleting them needs alerts.delete.
  db.alerts.unshift(mk('w_b1', front, sent), mk('w_b2', back, sent));
  r = await gail.post('/api/alerts/mark?siteId=' + site, { ids: ['w_b1', 'w_b2', 'no_such_alert'], verdict: 'suspicious' });
  assert.equal(r.data.marked, 1, 'her camera only');
  const b1 = await one('w_b1');
  assert.deepEqual([b1.status, b1.verdict, b1.keep.auto, b1.log.at(-2).msg, b1.log.at(-2).user], ['resolved', 'suspicious', true, 'Marked suspicious', 'gail']);
  assert.equal((await one('w_b2')).status, 'open');
  assert.equal((await admin.post('/api/alerts/mark?siteId=' + site, { ids: ['w_b2'], verdict: 'maybe' })).status, 400);
  assert.equal((await admin.post('/api/alerts/mark?siteId=' + site, { ids: ['w_b2'] })).status, 400);
  assert.equal((await gail.post('/api/alerts/delete?siteId=' + site, { ids: ['w_b1'] })).status, 403);
  assert.equal((await admin.post('/api/alerts/delete?siteId=' + site, { ids: ['w_b1', 'w_b2', 'no_such_alert'] })).data.deleted, 2);
  assert.ok(!db.alerts.some(a => a.id.startsWith('w_b') && a.id !== 'w_back' && a.id !== 'w_bulk'));
  // A case holds several alerts: each one says so (cases) and is kept while it is in one.
  const k = (await admin.post('/api/cases?siteId=' + site, { title: 'Register 1 shortage', type: 'investigation', alertIds: ['w_front', 'w_back', 'no_such_alert'] })).data;
  assert.deepEqual([k.alertIds, k.alerts.map(a => a.id), k.by], [['w_front', 'w_back'], ['w_front', 'w_back'], 'owner']);
  assert.deepEqual((await one('w_back')).cases, [{ id: k.id, title: 'Register 1 shortage' }]);
  assert.deepEqual((await one('w_bulk')).cases, []);
  // The clerk sees the case with her camera's alert in it only, and what she changes leaves the other one where it is.
  assert.deepEqual((await gail.get('/api/cases?siteId=' + site)).data.find(c => c.id === k.id).alertIds, ['w_front']);
  assert.deepEqual((await gail.put('/api/cases/' + k.id, { removeAlerts: ['w_back'] })).data.alertIds, ['w_front']);
  assert.deepEqual(db.cases.find(c => c.id === k.id).alertIds, ['w_front', 'w_back']);
  assert.deepEqual((await gail.put('/api/cases/' + k.id, { removeAlerts: ['w_front'] })).data.alertIds, []);
  assert.ok(!(await gail.get('/api/cases?siteId=' + site)).data.some(c => c.id === k.id), 'a case with none of her alerts is not hers to see');
  assert.deepEqual((await admin.put('/api/cases/' + k.id, { addAlerts: ['w_front'] })).data.alertIds, ['w_front', 'w_back'], 'oldest first');
  // Kept alerts outlive ALERT_DAYS: the ones in a case and the ones kept by hand. The rest go.
  const old = Date.now() - (ALERT_DAYS + 2) * 864e5;
  db.alerts.unshift({ ...mk('w_hand', front, old), keep: { by: 'owner', t: old, why: 'Police asked' } }, mk('w_old', front, old));
  for (const id of ['w_front', 'w_back']) db.alerts.find(a => a.id === id).time = old;
  cleanupAlerts();
  assert.deepEqual(['w_front', 'w_back', 'w_hand', 'w_old'].map(id => !!db.alerts.find(a => a.id === id)), [true, true, true, false]);
  // A deleted alert leaves its case; a deleted case keeps nothing.
  assert.equal((await admin.del('/api/alerts/w_back')).status, 200);
  assert.deepEqual(db.cases.find(c => c.id === k.id).alertIds, ['w_front']);
  assert.equal((await admin.del('/api/cases/' + k.id)).status, 200);
  cleanupAlerts();
  assert.deepEqual(['w_front', 'w_hand'].map(id => !!db.alerts.find(a => a.id === id)), [false, true]);
  db.alerts = db.alerts.filter(a => a.id !== 'w_hand');
});

test('Reports: the alerts of a period by rule, camera, shift and day, a user\'s cameras only, the AI cost for administrators', async () => {
  const site = db.sites[0].id, [front, back] = ['Front', 'Back'].map(n => db.cameras.find(c => c.name === n));
  const cash = db.rules.find(r => r.siteId === site && r.key === 'cash'), now = Date.now();
  // Only this test's alerts: five of the last two days (none in the 2 minutes the next test's transactions are in),
  // the AI 10 to 50 s on each.
  db.alerts = db.alerts.filter(a => a.siteId !== site);
  const mk = (id, cam, ago, delay, extra = {}) => ({ id, time: now - ago - delay * 1000, camId: cam.id, siteId: site, kind: 'rule', ruleId: cash.id, severity: 'critical', title: 'Suspicious cash movement', summary: '', status: 'resolved', verdict: 'safe', comments: [], objects: [], log: [{ t: now - ago - delay * 1000, msg: 'Seen' }, { t: now - ago, msg: 'Sent' }], ...extra });
  db.alerts.unshift(
    mk('r_f1', front, 600e3, 10, { actedAt: now - 600e3 + 90e3 }), mk('r_f2', front, 900e3, 20, { verdict: 'suspicious', keep: { by: 'owner', t: now, auto: true } }),
    mk('r_f3', front, 2 * 864e5 - 3600e3, 30, { status: 'open', verdict: null, ack: { by: 'gail', t: now } }), mk('r_b1', back, 1200e3, 40), mk('r_b2', back, 1500e3, 50));
  const gail = client(); await login(gail, 'gail', PW);
  const all = (await admin.get(`/api/reports?siteId=${site}&days=7`)).data, hers = (await gail.get(`/api/reports?siteId=${site}&days=7`)).data;
  assert.equal(all.days.length, 7);
  const t = all.totals;
  assert.deepEqual([t.alerts, t.reviewed, t.confirmed, t.falseAlarms, t.open, t.acked, t.kept, t.falseRate, t.delaySec, t.responseSec], [5, 4, 1, 3, 1, 1, 1, 0.75, 30, 90]);
  assert.deepEqual(all.byRule.map(r => [r.key, r.name, r.alerts]), [[cash.id, cash.name, 5]]);
  assert.deepEqual(all.byCam.map(r => [r.name, r.alerts]), [['Front', 3], ['Back', 2]]);
  assert.deepEqual(all.byShift.map(r => r.id), ['morning', 'evening', 'night']);
  assert.equal(all.byShift.reduce((n, r) => n + r.alerts, 0), 5); assert.equal(all.byDay.reduce((n, r) => n + r.alerts, 0), 5);
  assert.ok(all.attention.some(a => a.href === '#alerts' && /1 alert has been open for more than a day/.test(a.text)), JSON.stringify(all.attention));
  assert.equal(all.ai.length, 7); assert.equal(typeof all.ai[0].cost, 'number');
  // Her cameras only, without the AI cost.
  assert.deepEqual([hers.totals.alerts, hers.byCam.map(r => r.name), hers.ai], [3, ['Front'], null]);
  // Who may open it: alerts.view.
  const lookout = client(); await login(lookout, 'carl', PW);
  assert.equal((await lookout.get(`/api/reports?siteId=${site}&days=7`)).status, 403);
  // The shifts are the site's (Settings → Reports): 1 to 6, each a name and a start, kept in the order of the day.
  // A change is in the next report.
  const shifts = list => admin.put('/api/settings?siteId=' + site, { reports: { shifts: list } });
  for (const bad of [[], Array.from({ length: 7 }, (_, i) => ({ name: 'S' + i, start: `0${i}:00` })), [{ name: 'Late', start: '25:00' }], [{ name: '', start: '06:00' }], [{ name: 'A', start: '06:00' }, { name: 'B', start: '06:00' }]])
    assert.equal((await shifts(bad)).status, 400, JSON.stringify(bad));
  const saved = await shifts([{ name: 'Night', start: '23:00' }, { id: 'day', name: 'Day', start: '07:00' }]);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.reports.shifts.map(s => [s.name, s.start]), [['Day', '07:00'], ['Night', '23:00']]);
  assert.equal(saved.data.reports.shifts[0].id, 'day'); assert.match(saved.data.reports.shifts[1].id, /^g_/);
  assert.equal((await gail.put('/api/settings?siteId=' + site, { reports: { shifts: [{ name: 'X', start: '01:00' }] } })).status, 403, 'shifts need alerts.configure');
  assert.deepEqual((await admin.get(`/api/reports?siteId=${site}&days=7`)).data.byShift.map(r => r.name), ['Day', 'Night']);
});

test('the POS feed: a site token, transactions taken once, exceptions in Reports with what the camera saw', async () => {
  const { posLog, observations } = await import('../server/db.js'), { posText } = await import('../server/pos.js');
  const site = db.sites[0].id, [front, back] = ['Front', 'Back'].map(n => db.cameras.find(c => c.name === n));
  const send = async (token, body) => { const r = await fetch(BASE + '/api/pos/transactions', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  const set = pos => admin.put('/api/settings?siteId=' + site, { pos });
  // Off at first: no token works, and Reports has no POS part.
  assert.equal((await send('', { type: 'sale' })).status, 401);
  assert.equal((await admin.get(`/api/reports?siteId=${site}&days=7`)).data.pos, null);
  // Turning it on makes the site's token, answered whole this once; everywhere else it is masked.
  let r = await set({ enabled: true, registers: [{ name: 'Front till', camId: front.id }, { name: 'Ghost', camId: 'no_such_camera' }], exceptions: ['no_sale', 'void', 'bogus'], windowSec: 5000 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const first = r.data.posToken;
  assert.match(first, /^pos_[\w-]{32}$/); assert.equal(r.data.pos.token, '********' + first.slice(-4));
  assert.deepEqual(r.data.pos.registers.map(x => [x.name, x.camId]), [['Front till', front.id]], 'a register is kept with a camera of the site only');
  assert.deepEqual([r.data.pos.exceptions, r.data.pos.windowSec], [['no_sale', 'void'], 900]);
  assert.ok(!JSON.stringify((await admin.get('/api/bootstrap?siteId=' + site)).data).includes(first), 'never sent whole again');
  assert.equal((await set({ windowSec: 120 })).data.posToken, undefined, 'a save keeps the token');
  const token = (await set({ newToken: true })).data.posToken;
  assert.ok(token && token !== first);
  assert.equal((await send(first, { type: 'sale' })).status, 401, 'the old token stops working');
  assert.equal((await send('pos_not-the-token', { type: 'sale' })).status, 401);
  assert.equal((await send(token, Array.from({ length: 2001 }, () => ({ type: 'sale' })))).status, 413);
  const gail = client(); await login(gail, 'gail', PW);
  assert.equal((await gail.put('/api/settings?siteId=' + site, { pos: { enabled: false } })).status, 403, 'the POS settings need ai.configure');
  // The POS's own words for a type; taken once by their id (a connector may send again what it is not sure arrived).
  const now = Date.now();
  r = await send(token, { transactions: [
    { id: 'R1-1', time: new Date(now - 30e3).toISOString(), register: 'front till', type: 'NO SALE', cashier: 'Sam' },
    { id: 'R1-2', time: Math.round((now - 20e3) / 1000), register: 'Front till', type: 'Sale', amount: 12.5, payment: 'cash', cashier: 'Sam' },
    { id: 'R1-3', time: 'about noon', type: 'void' },
    { id: 'R1-4', time: now - 40 * 864e5, type: 'void' },
    { id: 'R1-1', type: 'no_sale' }] });
  assert.deepEqual([r.status, r.data.taken, r.data.duplicates, r.data.refused.length], [200, 2, 1, 2], JSON.stringify(r.data));
  assert.equal((await send(token, [{ id: 'R1-2', type: 'sale' }])).data.duplicates, 1);
  assert.deepEqual(posLog.items.filter(x => x.siteId === site).map(x => [x.ext, x.type, x.amount]), [['R1-2', 'sale', 12.5], ['R1-1', 'no_sale', 0]]);
  // A look at the till's camera is told its register's transactions, for a rule about the cash only.
  const cash = db.rules.find(x => x.siteId === site && x.key === 'cash'), fire = db.rules.find(x => x.siteId === site && x.key === 'fire');
  assert.match(posText(front, [cash], now), /register Front till .*No sale \(drawer opened without a sale\), cashier Sam; .*Sale \$12\.50 cash, cashier Sam\. .*never evidence by itself/);
  assert.equal(posText(front, [fire], now), '', 'not for a rule that is not about the register');
  assert.equal(posText(back, [cash], now), '', 'nor for a camera that sees no register');
  // Reports: each exception with the look at its camera nearest after it and the alerts around it.
  const tx = posLog.items.find(x => x.ext === 'R1-1');
  // 1 ms after it: the analytics test's look on this camera can be a few seconds after the transaction.
  observations.items.unshift({ id: 'o_till', t: tx.t + 1, camId: front.id, siteId: site, frame: `${front.id}/1.jpg`, description: 'The clerk opens the drawer and hands change to a customer.', people: 2, vehicles: 0, objects: [], rules: [], tags: [], cue: 'pos' });
  db.alerts.unshift({ id: 'p_alert', time: tx.t + 6000, camId: front.id, siteId: site, kind: 'rule', ruleId: cash.id, severity: 'critical', title: 'Suspicious cash movement', summary: '', status: 'open', verdict: null, comments: [], objects: [], log: [] });
  const pos = (await admin.get(`/api/reports?siteId=${site}&days=7`)).data.pos;
  assert.deepEqual([pos.enabled, pos.total, pos.byType, pos.byCashier, pos.registers], [true, 2, { sale: 1, no_sale: 1 }, { Sam: 1 }, 1]);
  const ex = pos.exceptions[0];
  assert.deepEqual([pos.exceptions.length, ex.type, ex.cams, ex.look.id, ex.look.cue, ex.alerts.map(a => a.id)], [1, 'no_sale', [front.id], 'o_till', 'pos', ['p_alert']]);
  // The feed off: nothing is taken, the transactions stay in Reports.
  await set({ enabled: false });
  assert.equal((await send(token, { type: 'void' })).status, 401);
  assert.equal((await admin.get(`/api/reports?siteId=${site}&days=7`)).data.pos.total, 2);
});

test("AI Search finds a record the server's own detectors made by its objects, never by its fixed sentence", async () => {
  const { observations } = await import('../server/db.js');
  const site = db.sites[0].id, front = db.cameras.find(c => c.name === 'Front'), t = Date.now(), mine = ['o_ai', 'o_local'];
  observations.items.unshift(
    { id: 'o_local', t, camId: front.id, siteId: site, local: true, model: 'local', description: "Seen by the server's own detectors, with no AI look: 1 person, backpack in view.", people: 1, vehicles: 0, objects: [{ label: 'person', attributes: '' }, { label: 'backpack', attributes: '' }], rules: [], tags: ['person', 'backpack'] },
    { id: 'o_ai', t, camId: front.id, siteId: site, description: 'A man in a red jacket looks at the server rack.', people: 1, vehicles: 0, objects: [{ label: 'person', attributes: 'red jacket' }], rules: [], tags: ['person'] });
  const find = async q => (await admin.post(`/api/search?siteId=${site}`, { q })).data.items.map(o => o.id).filter(id => mine.includes(id)).sort();
  try {
    assert.deepEqual(await find('backpack'), ['o_local']);
    assert.deepEqual(await find('a man'), mine, 'both show a person');
    assert.deepEqual(await find('red jacket'), ['o_ai'], 'what someone wears is only in an AI description');
    assert.deepEqual(await find('server look'), ['o_ai'], "the words of the local record's own sentence find no local record");
  } finally { observations.items = observations.items.filter(o => !mine.includes(o.id)); }
});
