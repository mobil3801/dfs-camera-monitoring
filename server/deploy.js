// Automatic update after a git push, for a copy that runs from a git clone (README "Automatic updates").
// Every CHECK_MS the app fetches its branch's upstream (origin/main). When that commit is not the one this process
// started on, it brings the clone up to it (fast-forward only; npm install when package-lock.json changed), checks
// the new server code for syntax errors and restarts (index.js restart). The copy the pushes come from is already
// at that commit, so it only restarts. Commits that are not pushed yet change nothing: the upstream decides.
// The browsers follow by themselves: the restarted server announces its new BUILD (events.js, app.js).
// A Docker install has no .git inside the container; there the host's timer does this (scripts/setup-server.sh).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT } from './config.js';

const CHECK_MS = 60e3;
const run = promisify(execFile);
const git = async (...args) => (await run('git', args, { cwd: ROOT, windowsHide: true, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
const ok = p => p.then(() => true, () => false);

async function npmInstall() {
  const win = process.platform === 'win32';
  const npm = path.join(path.dirname(process.execPath), win ? 'npm.cmd' : 'npm');
  // .cmd files need a shell on Windows; quoted because Node.js usually lives in "C:\Program Files".
  await run(win ? `"${npm}"` : npm, ['install', '--no-fund', '--no-audit'], { cwd: ROOT, windowsHide: true, timeout: 600000, shell: win });
}

// A syntax error in the pushed server code would leave nothing running: keep the old process instead.
async function checkSyntax() {
  for (const f of fs.readdirSync(path.join(ROOT, 'server')).filter(f => f.endsWith('.js')))
    await run(process.execPath, ['--check', path.join(ROOT, 'server', f)], { windowsHide: true, timeout: 60000 });
}

// restart: starts a new copy of the server and ends this one.
export async function startDeploy(restart) {
  // AUTO_UPDATE=0 turns it off. Under "node --watch" (npm run dev) the watcher already restarts on changed files.
  if (process.env.AUTO_UPDATE === '0' || process.env.WATCH_REPORT_DEPENDENCIES || process.execArgv.some(a => a.startsWith('--watch'))) return;
  if (!fs.existsSync(path.join(ROOT, '.git'))) return;
  let running;
  try { running = await git('rev-parse', 'HEAD'); await git('rev-parse', '@{u}'); } catch { return; } // no git, or a branch without an upstream
  console.log(`[update] Watching ${await git('rev-parse', '--abbrev-ref', '@{u}')} for pushed commits (running ${running.slice(0, 7)}).`);

  let busy = false, failed = '', lastError = '';
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await git('fetch', '--quiet');
      const target = await git('rev-parse', '@{u}');
      if (target === running || target === failed) return;
      const head = await git('rev-parse', 'HEAD');
      if (head !== target) {
        if (!(await ok(git('merge-base', '--is-ancestor', head, target)))) return; // local commits that are not pushed yet
        failed = target; // a pull or install that fails is tried again only for a newer push
        console.log(`[update] New commit ${target.slice(0, 7)} on GitHub: updating this copy.`);
        await git('merge', '--ff-only', '--quiet', target);
        if (!(await ok(git('diff', '--quiet', head, target, '--', 'package-lock.json')))) { console.log('[update] Installing packages...'); await npmInstall(); }
      }
      failed = target;
      await checkSyntax();
      console.log(`[update] Restarting on ${target.slice(0, 7)}.`);
      restart();
    } catch (e) {
      const msg = String(e.stderr || e.message).trim().split(/\r?\n/).slice(-2).join(' ');
      if (msg !== lastError) console.warn(`[update] ${msg}`); // an offline PC says so once, not every minute
      lastError = msg;
    } finally { busy = false; }
  };
  setInterval(tick, CHECK_MS).unref();
}
