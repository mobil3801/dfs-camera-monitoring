// Run by the "DFS Camera Update" task (setup-windows.ps1) at 03:00, after logon, and when Settings > Updates asks.
// Checks GitHub Releases and installs a newer signed version (server/updater.js), or only checks when automatic
// updates are off and nobody pressed "Update now". Also: node scripts/update.js --check | --apply [--force]
import { apply, check, loadConfig, takeRequest, writeStatus } from '../server/updater.js';

const log = m => console.log(`${new Date().toISOString()} ${m}`);
const args = process.argv.slice(2);
const request = takeRequest();
const action = args.includes('--check') ? 'check' : args.includes('--apply') || request?.action === 'apply' ? 'apply'
  : request?.action === 'check' || !loadConfig().auto ? 'check' : 'apply';

try {
  if (action === 'check') {
    const s = await check();
    log(s.latest && s.latest === s.badVersion ? `Version ${s.latest} failed here before; waiting for a newer release.`
      : s.error ? `Check failed: ${s.error}` : s.available ? `Version ${s.latest} is available (this PC has ${s.current}).` : `Up to date (${s.current}).`);
  } else {
    const s = await apply({ force: args.includes('--force'), log });
    if (s.error) log(s.error);
  }
} catch (e) {
  log(`Update stopped: ${e.message}`);
  writeStatus({ state: 'failed', checkedAt: Date.now(), error: e.message });
  process.exitCode = 1;
}
