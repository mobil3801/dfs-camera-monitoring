// The screens before the console: first administrator setup, sign in, registration, forgotten password, and the
// pages of emailed links (#reset/<token>, #invite/<token>, #verify/<token>); plus the "My account" dialog.
// Server: server/accounts.js.
import { $, esc, ic, api, onAct, onForm, toast, modal, closeModal, fmt, ago } from './core.js';

let sess = {}; // GET /api/session: which screen applies and the sign-in options
const brand = `<div class="brand" style="padding:0"><i>${ic('live')}</i><div><b>DFS</b><small>Camera Monitoring</small></div></div>`;
const card = inner => `<div class="login"><div class="card stack">${brand}${inner}</div></div>`;
const back = `<a href="#" data-act="auth-go" data-v="login" class="small">Back to sign in</a>`;
const note = (text, kind = 'info') => (text ? `<div class="note ${kind}">${esc(text)}</div>` : '');
// The two password fields of every form that chooses a password, with the rule said under them.
const newPw = (label = 'Password') => `<label class="f">${label}<input type="password" name="password" required autocomplete="new-password"><small>${esc(sess.passwordPolicy || '')}</small></label>
  <label class="f">Repeat the password<input type="password" name="confirm" required autocomplete="new-password"></label>`;
const pwBody = fd => ({ password: fd.get('password'), confirm: fd.get('confirm') });
const who = `<label class="f">Your name<input name="name" maxlength="80" autocomplete="name"></label>
  <label class="f">User name<input name="username" required minlength="3" maxlength="32" pattern="[A-Za-z0-9._\\-]+" autocomplete="username" autocapitalize="none" spellcheck="false"><small>Letters, digits, dots, dashes or underscores.</small></label>
  <label class="f">Email address<input type="email" name="email" required maxlength="254" autocomplete="email"></label>`;
const whoBody = fd => ({ name: fd.get('name'), username: fd.get('username'), email: fd.get('email') });

// An emailed link: #reset/<token>, #invite/<token> or #verify/<token>.
const linkOf = () => /^#(reset|invite|verify)\/([a-f0-9]{64})$/.exec(location.hash);
export const hasAuthLink = () => !!linkOf();

const SCREENS = {
  setup: () => {
    const p = sess.setup.proof;
    return card(`<h3 style="margin:0">${sess.setup.recovery ? 'Recover the administrator account' : 'Create the administrator account'}</h3>
      <p class="muted small" style="margin:0">${sess.setup.recovery ? 'Enter the setup code from the server log. Use an existing user name to give that account a new password and the Administrator role, or a new one to add an administrator.' : 'This account manages the console: users, roles and every setting. It can be created only once.'}</p>
      <form class="stack" data-form="auth-setup">
      ${p === 'secret' ? '<label class="f">Current login PIN or password<input type="password" name="proof" required autocomplete="off"><small>The PIN or password this console used until now. It proves you are the owner, and is replaced by the account below.</small></label>' : ''}
      ${p === 'code' ? '<label class="f">Setup code<input name="proof" required autocomplete="off" class="mono" placeholder="XXXX-XXXX-XXXX"><small>Printed in the server log when the server starts. Or open this page on the server\'s own network.</small></label>' : ''}
      ${who}${newPw()}<button class="btn primary">${sess.setup.recovery ? 'Recover' : 'Create account'}</button></form>`);
  },
  login: msg => card(`${note(msg)}<form class="stack" data-form="login">
      <label class="f">User name or email<input name="username" required autofocus autocomplete="username" autocapitalize="none" spellcheck="false"></label>
      <label class="f">Password<input type="password" name="password" required autocomplete="current-password"></label>
      ${sess.remember ? '<label class="ck"><input type="checkbox" name="remember"> Keep me signed in on this device</label>' : ''}
      <button class="btn primary">Sign in</button><div id="authmsg"></div></form>
      <div class="row small"><a href="#" data-act="auth-go" data-v="forgot">Forgot password?</a><span class="sp"></span>${sess.registration ? '<a href="#" data-act="auth-go" data-v="register">Create an account</a>' : ''}</div>`),
  register: () => card(`<h3 style="margin:0">Create an account</h3><form class="stack" data-form="auth-register">${who}${newPw()}<button class="btn primary">Create account</button></form>${back}`),
  forgot: () => card(`<h3 style="margin:0">Forgot password</h3>${sess.mail
    ? `<form class="stack" data-form="auth-forgot"><label class="f">User name or email<input name="login" required autofocus autocomplete="username" autocapitalize="none"></label><button class="btn primary">Email me a reset link</button></form>`
    : note('This console cannot send email yet. Ask an administrator to reset your password in the Admin Panel.', '')}${back}`),
  // The page of a reset or invitation link: the server first says whose link it is.
  link: (kind, token, username) => card(`<h3 style="margin:0">${kind === 'invite' ? 'Welcome' : 'Choose a new password'}</h3>
    <p class="muted small" style="margin:0">${kind === 'invite' ? 'Choose the password of your account' : 'For the account'} <b>${esc(username)}</b>.</p>
    <form class="stack" data-form="auth-reset" data-kind="${kind}" data-token="${token}">${newPw('New password')}<button class="btn primary">${kind === 'invite' ? 'Start' : 'Save password'}</button></form>`),
  message: (text, kind) => card(`${note(text, kind)}${back}`)
};
const draw = html => { $('#app').hidden = true; $('#login').hidden = false; $('#login').innerHTML = html; };
const leaveLink = () => history.replaceState(null, '', location.pathname);

// Shows the screen that applies. session: a fresh GET /api/session.
export async function showAuth(session) {
  sess = session;
  const link = linkOf();
  if (link) {
    const [, kind, token] = link;
    try {
      if (kind === 'verify') { await api('/auth/verify', { body: { token } }); leaveLink(); return sess.authed ? location.reload() : draw(SCREENS.login('Your email address is confirmed. You can sign in.')); }
      const t = await api(`/auth/token?kind=${kind}&token=${token}`);
      sess.passwordPolicy = t.passwordPolicy;
      return draw(SCREENS.link(kind, token, t.username));
    } catch (e) { leaveLink(); return draw(SCREENS.message(e.message, 'err')); }
  }
  draw(sess.setup ? SCREENS.setup() : SCREENS.login());
}
// "Back to sign in" from the page of a link that did not work: someone who is signed in goes back to the console.
onAct('auth-go', t => (sess.authed && t.dataset.v === 'login' ? location.reload() : draw(SCREENS[t.dataset.v]())));
onForm('auth-setup', async fd => { await api('/auth/setup', { body: { proof: fd.get('proof') || '', ...whoBody(fd), ...pwBody(fd) } }); location.reload(); });
onForm('login', async fd => {
  try { await api('/login', { body: { username: fd.get('username'), password: fd.get('password'), remember: fd.get('remember') === 'on' } }); location.reload(); }
  catch (e) {
    // An account whose email address is not confirmed yet can ask for the email again.
    if (!e.data?.verify) throw e;
    $('#authmsg').innerHTML = `${note(e.message, '')}<button type="button" class="btn sm" data-act="auth-resend" data-login="${esc(fd.get('username'))}" style="margin-top:8px">${ic('mail', 'sm')} Send the email again</button>`;
  }
});
onAct('auth-resend', async t => { const r = await api('/auth/resend', { body: { login: t.dataset.login } }); toast(r.message); });
onForm('auth-register', async fd => { const r = await api('/auth/register', { body: { ...whoBody(fd), ...pwBody(fd) } }); draw(SCREENS.login(r.message)); });
onForm('auth-forgot', async fd => { const r = await api('/auth/forgot', { body: { login: fd.get('login') } }); draw(SCREENS.message(r.message, 'info')); });
onForm('auth-reset', async (fd, f) => {
  await api('/auth/reset', { body: { kind: f.dataset.kind, token: f.dataset.token, ...pwBody(fd) } });
  await api('/logout', { body: {} }); // a session of someone else on this browser must not stay open
  leaveLink(); sess = await api('/session'); draw(SCREENS.login('Your password is saved. Sign in with it.'));
});

// ---------- My account ----------
const device = ua => (/Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser')
  + (/iPhone|iPad/.test(ua) ? ' on iOS' : /Android/.test(ua) ? ' on Android' : /Windows/.test(ua) ? ' on Windows' : /Mac OS/.test(ua) ? ' on Mac' : /Linux/.test(ua) ? ' on Linux' : '');
export async function openAccount() {
  const me = await api('/me');
  sess.passwordPolicy = me.passwordPolicy;
  modal('My account', `<div class="stack">
    <div class="row"><b>${esc(me.username)}</b>${me.roles.map(r => `<span class="pill accent">${esc(r)}</span>`).join('') || '<span class="pill">No role</span>'}<span class="sp"></span><span class="muted small">${me.lastLogin ? 'Signed in ' + ago(me.lastLogin) : ''}</span></div>
    <form class="stack" data-form="me-profile"><div class="formgrid"><label class="f">Name<input name="name" value="${esc(me.name)}" maxlength="80"></label>
      <label class="f">Email address<input type="email" name="email" value="${esc(me.email)}" required maxlength="254"></label></div>
      <label class="f">Current password <small>needed only to change the email address</small><input type="password" name="current" autocomplete="current-password"></label>
      <div class="row"><button class="btn">Save profile</button></div></form>
    <fieldset><legend>${ic('key', 'sm')} Change password</legend><form class="stack" data-form="me-password">
      <label class="f">Current password<input type="password" name="current" required autocomplete="current-password"></label>${newPw('New password')}
      <div class="row"><button class="btn">Change password</button><span class="muted small">Your other devices are signed out.</span></div></form></fieldset>
    <fieldset><legend>${ic('lock', 'sm')} Where you are signed in</legend><div class="stack" style="gap:6px">${me.sessions.map(s => `<div class="row small"><span style="flex:1;min-width:0">${esc(device(s.ua))} · ${esc(s.ip || '')}<br><span class="muted">Since ${fmt(s.created)}${s.remember ? ' · kept signed in' : ''}</span></span>${s.current ? '<span class="pill ok">This device</span>' : `<button class="btn sm" data-act="me-session-end" data-id="${s.id}">Sign out</button>`}</div>`).join('')}</div>
      ${me.sessions.length > 1 ? '<div class="row" style="margin-top:10px"><button class="btn sm" data-act="me-sessions-end">Sign out everywhere else</button></div>' : ''}</fieldset></div>`);
}
onAct('account', openAccount);
onForm('me-profile', async fd => { await api('/me', { method: 'PUT', body: { name: fd.get('name'), email: fd.get('email'), current: fd.get('current') } }); toast('Profile saved'); closeModal(); window.dispatchEvent(new Event('dfs:me')); });
onForm('me-password', async fd => { await api('/me/password', { body: { current: fd.get('current'), ...pwBody(fd) } }); toast('Password changed'); closeModal(); });
onAct('me-session-end', async t => { await api('/me/sessions/' + t.dataset.id, { method: 'DELETE' }); openAccount(); });
onAct('me-sessions-end', async () => { await api('/me/sessions/end-others', { body: {} }); toast('Signed out everywhere else'); openAccount(); });
