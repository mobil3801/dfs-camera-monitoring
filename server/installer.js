// One-click Windows installer for a store PC: DFS-Camera-Setup.cmd = a batch header that asks for administrator
// rights once and runs scripts/setup-windows.ps1, plus a base64 zip of this app's code (no data, no secrets) in a
// PowerShell comment block that the script unpacks. Built from the running copy, so it installs this exact version.
// The one-line install (irm '<url>/api/setup/install.ps1?t=…' | iex) serves scripts/install.ps1 with this app's
// address, a signed download token and the installer's SHA-256 filled in; it downloads, checks and runs the .cmd.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT } from './config.js';

// The app's code: what the installer and update packages carry, and what an update replaces (never data/, bin/,
// node_modules/).
export const APP_FILES = ['package.json', 'package-lock.json', 'README.md', 'server', 'public', 'scripts'];

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

function listFiles(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  if (!fs.statSync(abs).isDirectory()) return [rel];
  return fs.readdirSync(abs).flatMap(n => listFiles(path.join(rel, n)));
}

// Minimal zip writer (deflate), enough for .NET's ZipFile, which setup-windows.ps1 uses to unpack it.
// Entry times come from the files, so the same files always give the same bytes (and the same SHA-256).
function zip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data, mtime: d } of entries) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const nameBuf = Buffer.from(name), comp = zlib.deflateRawSync(data), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); central.writeUInt16LE(time, 12); central.writeUInt16LE(date, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, comp); centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// Minimal reader for the zips written above (deflate or stored, sizes in the headers): name -> Buffer.
export function unzip(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Not a zip file');
  const files = new Map();
  for (let i = 0, at = buf.readUInt32LE(end + 16); i < buf.readUInt16LE(end + 10); i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('Damaged zip directory');
    const method = buf.readUInt16LE(at + 10), crc = buf.readUInt32LE(at + 16), size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen), local = buf.readUInt32LE(at + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    const data = method === 8 ? zlib.inflateRawSync(raw) : method === 0 ? Buffer.from(raw) : null;
    if (!data || crc32(data) !== crc) throw new Error(`Damaged file in zip: ${name}`);
    if (name.split(/[\\/]/).includes('..') || path.isAbsolute(name)) throw new Error(`Unsafe path in zip: ${name}`);
    if (!name.endsWith('/')) files.set(name, data);
    at += 46 + nameLen + extra + comment;
  }
  return files;
}

// Zip of the app's code (APP_FILES) as it is on disk: the installer's payload and a release's update package.
export function appZip() {
  return zip(APP_FILES.flatMap(listFiles).sort().map(f => {
    const abs = path.join(ROOT, f);
    return { name: f.split(path.sep).join('/'), data: fs.readFileSync(abs), mtime: fs.statSync(abs).mtime };
  }));
}

export function buildInstaller() {
  const b64 = appZip().toString('base64').replace(/.{1,100}/g, '$&\r\n');
  const setup = fs.readFileSync(path.join(ROOT, 'scripts', 'setup-windows.ps1'), 'utf8').replace(/\r?\n/g, '\r\n');
  // The batch part stops at "exit /b"; the PowerShell part starts at the SETUP-START marker (spelled in two pieces
  // in the command so the command itself does not match).
  return Buffer.from([
    '@echo off',
    'title DFS Camera Monitoring setup',
    'rem One-click installer for DFS Camera Monitoring. Asks for administrator rights once, then sets everything up.',
    'net session >nul 2>&1 || (powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs" & exit /b)',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText(\'%~f0\'); $i=$s.IndexOf(\'#SETUP\'+\'-START\'); $t=Join-Path $env:TEMP \'dfs-setup.ps1\'; [IO.File]::WriteAllText($t, $s.Substring($i)); & $t -Installer \'%~f0\'"',
    'exit /b',
    '#SETUP-START',
    setup,
    '<#APP-ZIP',
    b64 + '#>',
    ''
  ].join('\r\n'));
}

// ---------- one-line install ----------
// A token lets one PowerShell command fetch the installer without a browser login. It is signed with a key that
// lives only in this process (a restart voids every token), names the address it was made for, and expires.
const KEY = crypto.randomBytes(32);
export const TOKEN_MINUTES = 30;
const sign = body => crypto.createHmac('sha256', KEY).update(body).digest('base64url');
// http(s)://host[:port] only: the address is written into a PowerShell string, so nothing else may get through.
export const validOrigin = o => /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(String(o || ''));

export function installToken(origin) {
  const body = Buffer.from(JSON.stringify({ o: origin, e: Date.now() + TOKEN_MINUTES * 60e3 })).toString('base64url');
  return `${body}.${sign(body)}`;
}
// The token's address, or null when the token is missing, altered or expired.
export function tokenOrigin(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const want = Buffer.from(sign(body)), got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const { o, e } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return e > Date.now() && validOrigin(o) ? o : null;
  } catch { return null; }
}

export const installCommand = (origin, token) => `irm '${origin}/api/setup/install.ps1?t=${token}' | iex`;

export function buildBootstrap(origin, token) {
  const sha = crypto.createHash('sha256').update(buildInstaller()).digest('hex').toUpperCase();
  return fs.readFileSync(path.join(ROOT, 'scripts', 'install.ps1'), 'utf8')
    .replace('__ORIGIN__', origin).replace('__TOKEN__', token).replace('__SHA256__', sha);
}
