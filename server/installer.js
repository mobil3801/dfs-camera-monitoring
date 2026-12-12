// One-click Windows installer for a store PC: DFS-Camera-Setup.cmd = a batch header that asks for administrator
// rights once and runs scripts/setup-windows.ps1, plus a base64 zip of this app's code (no data, no secrets) in a
// PowerShell comment block that the script unpacks. Built from the running copy, so it installs this exact version.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT } from './config.js';

const APP_FILES = ['package.json', 'package-lock.json', 'README.md', 'server', 'public', 'scripts'];

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

function listFiles(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  if (!fs.statSync(abs).isDirectory()) return [rel];
  return fs.readdirSync(abs).flatMap(n => listFiles(path.join(rel, n)));
}

// Minimal zip writer (deflate), enough for PowerShell's Expand-Archive.
function zip(entries) {
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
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

export function buildInstaller() {
  const files = APP_FILES.flatMap(listFiles).map(f => ({ name: f.split(path.sep).join('/'), data: fs.readFileSync(path.join(ROOT, f)) }));
  const b64 = zip(files).toString('base64').replace(/.{1,100}/g, '$&\r\n');
  const setup = fs.readFileSync(path.join(ROOT, 'scripts', 'setup-windows.ps1'), 'utf8').replace(/\r?\n/g, '\r\n');
  // The batch part stops at "exit /b"; the PowerShell part starts at the SETUP-START marker (spelled in two pieces
  // in the command so the command itself does not match).
  return [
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
  ].join('\r\n');
}
