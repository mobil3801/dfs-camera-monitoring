// An existing database, as db.js upgrades it when it loads one: each site gets the built-in alert rules added to
// the catalog since the database last saw it (rules-catalog.js RULES_ADDED), once, off and with no camera ticked;
// a rule the owner deleted earlier is not brought back; a case made from one alert (alertId) holds it in alertIds;
// settings saved before the POS feed and the Reports shifts get their defaults; the 20 AI agent slots become one
// agent per alert rule, keeping the model the calls asked; the vision model server (a machine with a graphics card)
// is gone, with every pick of its models; the face settings become one set for every site; every site gets its own
// folder (its records, pictures and clips) and its own count of people. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-upgrade-test-')), DB_FILE = path.join(DATA, 'database', 'db.json');
process.env.DATA_DIR = DATA;
// A store from before the larger catalog: its site has two of the built-in rules (the owner deleted the others),
// one of them watching the till camera, a report made from one alert, and the AI agent slots of automatic mode, agent 1
// with a model of its own.
const rule = key => ({ id: 'r_' + key, key, siteId: 's_old', name: key, prompt: 'x', severity: 'warning', enabled: true, cameraIds: ['c_till'], cooldownSec: 180, minConfidence: 0.65, schedule: { mode: 'always', start: '22:00', end: '06:00' } });
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
fs.writeFileSync(DB_FILE, JSON.stringify({
  sites: [{ id: 's_old', name: 'Old store', address: '' }, { id: 's_gpu', name: 'GPU store', address: '' }], sitesSeeded: true, rolesSeeded: true, aiByRules: true,
  cameras: [{ id: 'c_till', siteId: 's_old', name: 'Till', sourceType: 'demo', ai: {} }],
  siteSettings: { s_old: { faces: { enabled: true, cameraIds: ['c_till'], fps: 3, minFacePx: 24, modelV: 1 }, openrouter: { model: 'old/vision', chatModel: 'old/text' }, agents: { mode: 'auto', maxAgents: 20, slots: [{ id: 'a1', name: 'Agent 1', enabled: true, model: 'old/vision', cameraIds: [], calls: 2 }, { id: 'a2', name: 'Agent 2', enabled: false, model: 'other/model', cameraIds: ['c_till'], calls: 1 }] } },
    s_gpu: { faces: { enabled: false, fps: 1, minFacePx: 40, alertCooldownSec: 900, modelV: 1 }, openrouter: { model: 'local:nemotron-3.5-bolt:74b-a9b' }, analysis: { shadowModel: 'local:gemma3:12b' }, agents: { models: { r_a: 'local:nemotron-3.5-bolt:74b-a9b', r_b: 'google:gemini-2.5-flash' } } } },
  rules: [rule('cash'), rule('shoplift')],
  // The vision model server of 1.0.87-1.0.88, and a site that picked its model everywhere a model is picked.
  modelServer: { host: '203.0.113.10', port: 11443, cert: 'x', addedAt: 1 }, modelClient: { cert: 'x', key: 'x' },
  cases: [{ id: 'k_old', siteId: 's_old', type: 'report', title: 'Old report', notes: '', alertId: 'a_old', status: 'open', created: 1 }],
  alerts: [{ id: 'a_old', time: Date.now(), siteId: 's_old', camId: 'c_till', kind: 'rule', ruleId: 'r_cash', severity: 'critical', title: 'Cash', summary: '', status: 'open', verdict: null, comments: [], log: [], objects: [] }]
}));
// The same store's people, numbered by one count for the whole server, and every site's pictures and clips in one
// images/ and one videos/ folder; a camera and a person that no record names a site for.
const person = (id, siteId, num, createdAt) => ({ id, siteId, num, name: '', createdAt, firstSeen: createdAt, lastSeen: createdAt, count: 1, templates: [], cover: `faces/${id}/cover-1.jpg`, sightings: [] });
fs.writeFileSync(path.join(DATA, 'database', 'faces.json'), JSON.stringify({ seq: 7, people: [person('f_a', 's_old', 1, 10), person('f_b', 's_old', 2, 20), person('f_c', 's_gpu', 3, 30), person('f_d', 's_gpu', 4, 40), person('f_e', 's_old', 5, 50), person('f_f', 's_gpu', 7, 35)] }));
for (const f of ['images/c_till/1.jpg', 'videos/c_till/1.mp4', 'images/faces/f_a/cover-1.jpg', 'images/faces/f_c/cover-1.jpg', 'images/c_nobody/9.jpg', 'images/faces/f_nobody/1.jpg']) { fs.mkdirSync(path.dirname(path.join(DATA, f)), { recursive: true }); fs.writeFileSync(path.join(DATA, f), f); }
const realLog = console.log; console.log = () => {};
const { db, siteSettings, shareFaces, posLog, DEFAULTS, flushAll } = await import('../server/db.js');
const { RULES_ADDED, CATALOG_V } = await import('../server/rules-catalog.js');
after(() => { console.log = realLog; fs.rmSync(DATA, { recursive: true, force: true }); });

test('a site gets the built-in rules added since, once, off and with no camera ticked', () => {
  const mine = db.rules.filter(r => r.siteId === 's_old'), added = Object.keys(RULES_ADDED);
  assert.deepEqual(mine.map(r => r.key).sort(), ['cash', 'shoplift', ...added].sort(), 'the rules deleted before stay deleted');
  for (const key of added) {
    const r = mine.find(x => x.key === key);
    assert.deepEqual([r.enabled, r.cameraIds, r.id.startsWith('r_')], [false, [], true], key);
  }
  const cash = mine.find(r => r.key === 'cash');
  assert.deepEqual([cash.enabled, cash.cameraIds], [true, ['c_till']], 'what the site had stays as it was');
  assert.equal(db.rulesCatalogV, CATALOG_V);
  // Loaded again, by a second process (this one's lock on the data folder, instance.js, taken away): nothing is
  // added twice.
  flushAll(true);
  fs.rmSync(path.join(DATA, 'server.pid'), { force: true });
  const script = `const { db } = await import(${JSON.stringify(new URL('../server/db.js', import.meta.url).href)}); process.stdout.write('\\nrules ' + JSON.stringify(db.rules.filter(r => r.siteId === 's_old').map(r => r.key)));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, DATA_DIR: DATA }, encoding: 'utf8' });
  const again = JSON.parse(out.split('\n').find(l => l.startsWith('rules ')).slice(6)); // what it logs as it loads comes before
  assert.deepEqual(again.sort(), mine.map(r => r.key).sort());
});

test('the 20 AI agent slots become one agent per alert rule, whose calls keep the model they asked', () => {
  // Automatic mode: agent 1 began every plan, so each rule the site had asks its model; agent 2's is not kept, and
  // nothing else of the slots is (mode, cameras, calls at once).
  assert.deepEqual(siteSettings('s_old').agents, { models: { r_cash: 'old/vision', r_shoplift: 'old/vision' } });
});

test('a text model saved apart is dropped: the default vision model is the site\'s one AI model', () => {
  const o = siteSettings('s_old').openrouter;
  assert.deepEqual([o.model, 'chatModel' in o], ['old/vision', false]);
});

test('the vision model server is gone: its address and certificates are dropped, and a pick of its models is no model', () => {
  assert.deepEqual([db.modelServer, db.modelClient], [undefined, undefined]);
  const s = siteSettings('s_gpu');
  assert.deepEqual([s.openrouter.model, s.analysis.shadowModel, s.agents.models], ['', '', { r_b: 'google:gemini-2.5-flash' }]);
  assert.equal(siteSettings('s_old').openrouter.model, 'old/vision', 'a hosted model stays');
});

test('a case made from one alert holds it', () => {
  assert.deepEqual(db.cases[0].alertIds, ['a_old']);
  assert.equal('alertId' in db.cases[0], false);
});

test('settings saved before the POS feed and the Reports shifts get their defaults', () => {
  const s = siteSettings('s_old');
  assert.deepEqual(s.pos, DEFAULTS.pos);
  assert.deepEqual(s.reports.shifts.map(x => [x.id, x.start]), [['morning', '06:00'], ['evening', '14:00'], ['night', '22:00']]);
  assert.deepEqual(posLog.items, []);
});

test('the face settings are one set for every site; a site keeps its own switch and cameras', () => {
  // Loaded with two sites that differed: both have the first one's (neither has seen a face yet).
  const old = siteSettings('s_old').faces, gpu = siteSettings('s_gpu').faces;
  assert.deepEqual([gpu.fps, gpu.minFacePx, gpu.alertCooldownSec], [3, 24, DEFAULTS.faces.alertCooldownSec]);
  assert.deepEqual([old.enabled, old.cameraIds, gpu.enabled, gpu.cameraIds], [true, ['c_till'], false, []], 'each its own');
  // Saved in one site (api.js PUT /settings): the others take it, and their settings' revision moves on.
  const rev = siteSettings('s_old').rev || 0;
  gpu.fps = 5; gpu.matchThreshold = 0.5;
  assert.deepEqual(shareFaces('s_gpu').map(x => x.id), ['s_old']);
  assert.deepEqual([old.fps, old.matchThreshold, old.enabled, siteSettings('s_old').rev], [5, 0.5, true, rev + 1]);
  assert.deepEqual(shareFaces('s_gpu'), [], 'nothing to change the second time');
});

test("every site gets its own folder and its own count of people: nothing of one site is in another's", async () => {
  const { faceDb } = await import('../server/db.js'), { numberBySite } = await import('../server/faces.js');
  const at = f => fs.existsSync(path.join(DATA, f)), read = f => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
  // The pictures and clips: moved into the folder of the site their camera or person belongs to.
  assert.deepEqual(['sites/s_old/images/c_till/1.jpg', 'sites/s_old/videos/c_till/1.mp4', 'sites/s_old/images/faces/f_a/cover-1.jpg', 'sites/s_gpu/images/faces/f_c/cover-1.jpg'].map(at), [true, true, true, true]);
  assert.deepEqual(['images/c_till', 'videos', 'images/faces/f_a', 'sites/s_gpu/images/c_till'].map(at), [false, false, false, false], 'moved, not copied, and into one site only');
  assert.deepEqual(['images/c_nobody/9.jpg', 'images/faces/f_nobody/1.jpg'].map(at), [true, true], 'what no record names a site for stays where it was');
  // The people: the site the shared count began in keeps its numbers, the other is numbered again from 1 in the
  // order its people were first seen.
  const nums = id => faceDb.people.filter(p => p.siteId === id).map(p => [p.id, p.num]);
  for (let i = 0; i < 2; i++) { // once: a second start changes nothing
    numberBySite();
    assert.deepEqual(nums('s_old'), [['f_a', 1], ['f_b', 2], ['f_e', 5]]);
    assert.deepEqual(nums('s_gpu'), [['f_c', 1], ['f_d', 3], ['f_f', 2]]);
    assert.deepEqual([faceDb.seqs, 'seq' in faceDb], [{ s_old: 7, s_gpu: 3 }, false]);
  }
  // The records: each site's in its own files.
  flushAll(true);
  const old = read('sites/s_old/database/db.json'), gpu = read('sites/s_gpu/database/db.json'), own = read('database/db.json');
  assert.deepEqual([old.cameras.map(c => c.id), old.alerts.map(a => a.id), old.cases.map(k => k.id), old.siteSettings.openrouter.model], [['c_till'], ['a_old'], ['k_old'], 'old/vision']);
  assert.deepEqual([gpu.cameras, gpu.alerts, gpu.cases], [[], [], []]);
  assert.ok(old.rules.length && old.rules.every(r => r.siteId === 's_old') && gpu.rules.every(r => r.siteId === 's_gpu'));
  assert.deepEqual([own.bySite, own.cameras, own.alerts, own.rules, own.siteSettings, own.sites.map(x => x.id)], [1, [], [], [], {}, ['s_old', 's_gpu']]);
  const faces = id => read(`sites/${id}/database/faces.json`);
  assert.deepEqual([faces('s_old').people.map(p => p.id), faces('s_old').seqs, faces('s_gpu').people.map(p => p.id), faces('s_gpu').seqs], [['f_a', 'f_b', 'f_e'], 7, ['f_c', 'f_d', 'f_f'], 3]);
  assert.deepEqual([read('database/faces.json').people, read('database/faces.json').bySite], [[], 1]);
  // Read back by a second process: the sites' files joined are what was in memory.
  fs.rmSync(path.join(DATA, 'server.pid'), { force: true });
  const script = `const { db, faceDb } = await import(${JSON.stringify(new URL('../server/db.js', import.meta.url).href)}); process.stdout.write('\\nback ' + JSON.stringify([db.cameras.map(c => [c.id, c.siteId]), db.alerts.map(a => a.id), db.rules.length, faceDb.people.map(p => [p.id, p.siteId, p.num]), faceDb.seqs, db.siteSettings.s_old.openrouter.model]));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, DATA_DIR: DATA }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.split('\n').find(l => l.startsWith('back ')).slice(5)),
    [[['c_till', 's_old']], ['a_old'], db.rules.length, [...nums('s_old'), ...nums('s_gpu')].map(([id, num]) => [id, faceDb.people.find(p => p.id === id).siteId, num]), { s_old: 7, s_gpu: 3 }, 'old/vision']);
});
