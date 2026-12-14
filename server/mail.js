// Outgoing email over SMTP, for the account emails (password reset, email verification, invitations; accounts.js).
// Plain text only, one recipient. The server is set in Settings → Security (db.settings.auth smtp*): port 465 with
// "secure" speaks TLS from the start, any other port upgrades with STARTTLS when the server offers it. A login is
// never sent over a connection that is not encrypted, except to this computer itself.
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import crypto from 'node:crypto';
import { clock, stamp } from '../public/js/time.js';

// An email's Date header, in New York time: 'Mon, 14 Dec 2026 09:05:33 -0500'.
export const mailDate = (ms = Date.now()) => new Date(ms + clock(ms).offset * 60e3).toUTCString().replace('GMT', stamp(ms).slice(-6).replace(':', ''));

const TIMEOUT = 20000;
export const mailReady = cfg => !!(cfg.smtpHost && cfg.smtpFrom);
export const validEmail = s => /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(String(s)) && String(s).length <= 254;
const addressOf = from => (/<([^>]+)>/.exec(from)?.[1] || from).trim();
const clean = s => String(s).replace(/[\r\n]+/g, ' ').trim();

// Reads the server's replies off a socket: one reply is any number of "250-…" lines and a final "250 …" line.
function replies(sock) {
  let buf = '', waiter = null, failed = null;
  const give = () => {
    const m = /^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\n/.exec(buf);
    if (!m || !waiter) return;
    buf = buf.slice(m[0].length);
    const w = waiter; waiter = null; w.resolve({ code: Number(m[1]), text: m[0].trim() });
  };
  const fail = e => { failed = e; waiter?.reject(e); waiter = null; };
  const onData = d => { buf += d; give(); };
  const onClose = () => fail(new Error('The mail server closed the connection.'));
  const onTimeout = () => { fail(new Error('The mail server did not answer in time.')); sock.destroy(); };
  sock.setEncoding('utf8'); sock.setTimeout(TIMEOUT);
  sock.on('data', onData); sock.on('error', fail); sock.on('close', onClose); sock.on('timeout', onTimeout);
  return {
    read: () => new Promise((resolve, reject) => { if (failed) return reject(failed); waiter = { resolve, reject }; give(); }),
    detach: () => { sock.off('data', onData); sock.off('error', fail); sock.off('close', onClose); sock.off('timeout', onTimeout); }
  };
}
const connect = (mod, opts) => new Promise((resolve, reject) => {
  const s = mod.connect(opts, () => { s.off('error', reject); resolve(s); });
  s.once('error', reject);
  s.setTimeout(TIMEOUT, () => s.destroy(new Error('Could not reach the mail server in time.')));
});

export async function sendMail(cfg, { to, subject, text }) {
  if (!mailReady(cfg)) throw new Error('Email is not set up yet (Settings → Security → Outgoing email).');
  const host = cfg.smtpHost.trim(), port = Number(cfg.smtpPort) || 587, from = addressOf(cfg.smtpFrom);
  if (!validEmail(to) || !validEmail(from)) throw new Error('The email address is not valid.');
  let sock = await connect(cfg.smtpSecure ? tls : net, { host, port, servername: host });
  let io = replies(sock), encrypted = !!cfg.smtpSecure;
  const cmd = async (line, ...ok) => {
    if (line !== null) sock.write(line + '\r\n');
    const r = await io.read();
    if (!ok.includes(r.code)) throw new Error(`The mail server refused: ${r.text.split('\n').pop()}`);
    return r;
  };
  try {
    await cmd(null, 220);
    const name = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
    let hello = await cmd(`EHLO ${name}`, 250);
    if (!encrypted && /^250[- ]STARTTLS\s*$/im.test(hello.text)) {
      await cmd('STARTTLS', 220);
      io.detach();
      sock = await connect(tls, { socket: sock, servername: host });
      io = replies(sock); encrypted = true;
      hello = await cmd(`EHLO ${name}`, 250);
    }
    if (cfg.smtpUser) {
      if (!encrypted && !/^(localhost|127\.0\.0\.1|::1)$/.test(host)) throw new Error('The mail server offers no encryption, so the login was not sent. Use port 465 with "secure", or a server with STARTTLS.');
      await cmd(`AUTH PLAIN ${Buffer.from(`\0${cfg.smtpUser}\0${cfg.smtpPass}`).toString('base64')}`, 235);
    }
    await cmd(`MAIL FROM:<${from}>`, 250);
    await cmd(`RCPT TO:<${to}>`, 250, 251);
    await cmd('DATA', 354);
    const b64 = s => `=?UTF-8?B?${Buffer.from(clean(s)).toString('base64')}?=`;
    const head = [
      `From: ${clean(cfg.smtpFrom)}`, `To: <${to}>`, `Subject: ${b64(subject)}`, `Date: ${mailDate()}`,
      `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1]}>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64'
    ];
    const body = Buffer.from(String(text)).toString('base64').match(/.{1,76}/g) || [];
    await cmd([...head, '', ...body, '.'].join('\r\n'), 250);
    sock.write('QUIT\r\n');
  } finally { sock.end(); setTimeout(() => sock.destroy(), 2000).unref(); }
}
