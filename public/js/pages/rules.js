// Alert rules: plain-language conditions. The vision model judges them at its looks; the ones the server's own
// detectors can decide are decided there (each card says how: howPill).
import { $, esc, ic, S, api, camOf, camsOfSite, camChecks, aiWatched, onAct, onChange, onForm, modal, closeModal, toast, confirmBox, cap, platesOn, plateCams, ZONE_NAME, more } from '../core.js';
import { setTop } from '../app.js';
import { openZones, zoneField, zonePic, zoneShow, zoneCams, zonesOut } from '../zoneedit.js';

const ICON = { shoplift: 'cases', grazing: 'cases', cash: 'zap', intrusion: 'shield', behavior: 'user', weapon: 'shield', fire: 'fire', abandoned: 'cases', crowd: 'watchlist', unattended: 'user', spill: 'zap', keyword: 'search' };
const DESC = { 'Loss prevention & theft': 'Detect theft, fraud, and suspicious activities that lead to retail shrink.', 'Security & safety': 'Protect people, assets, and premises from security threats and safety incidents.', 'Store operations': 'Improve store efficiency, enforce operational standards, and reduce disruptions.', Custom: 'Describe anything in plain words and get alerted when the AI sees it.' };

export default {
  title: 'Alert Rules',
  render(view) {
    setTop({ title: 'Manage Alerts', crumb: 'Alerts', actions: `<button class="btn primary" data-act="rule-new">${ic('plus', 'sm')} New rule</button>` });
    const watched = camsOfSite().filter(aiWatched).length;
    const groups = [...new Set([...S.ruleGroups, ...S.rules.map(r => r.group)])];
    view.innerHTML = `${!S.ai.hasKey ? '<div class="note" style="margin-bottom:12px">Rules run only when an AI provider key is set (Settings → AI models).</div>' : ''}${!watched ? '<div class="note info" style="margin-bottom:12px">No camera is analyzed by the AI yet: open a rule with Configure, tick its cameras and turn the rule on.</div>' : ''}
    <p class="muted" style="margin-top:0">${more(`The AI analyzes only the cameras ticked in a rule that is on: a camera that no enabled rule ticks makes no AI call. Each rule is a sentence, judged on the cameras ticked in it (during its hours, when it has some). The vision model judges it at each of its looks at a camera: with <i>The AI looks: On cues</i> (<a href="#settings/ai">Settings → AI models → Monitoring</a>) those are made only when something on the server asks for one, else at every interval of a movement. A rule the server's own detectors can decide (a number of people in view, a person in a marked zone, a customer waiting with nobody in the staff area, a bag left alone, a fall) is decided on the server with no AI call, when its words are just that; each card that is on says how it is decided now. A match above the confidence threshold creates an alert with a snapshot. Each rule that is on is an AI agent, named after it, with a sub-agent for each camera ticked in it, named after the camera: each one watches only its camera, and only for what its rule's <i>What should the AI watch for?</i> box describes (<a href="#settings/ai">Settings → AI models → AI agents</a>). A camera in several rules has a sub-agent in each, each judging and alerting on its own rule, and they all go through one AI call a look while their agents ask the same model: more rules on a camera do not cost more calls, only a little more text. License plates are read by the server's own plate reader, with no AI call, on the cameras ticked on the <a href="#vehicles">Vehicles</a> page: no rule is needed for that, and a rule about vehicles only adds the alerts the AI judges.`)}</p>`
    + groups.map(g => { const rs = S.rules.filter(r => r.group === g); return rs.length ? `<h3 style="font-size:16px;margin:20px 0 2px">${esc(g)}</h3><p class="muted small" style="margin:0 0 10px">${esc(DESC[g] || '')}</p><div class="cards3">${rs.map(card).join('')}</div>` : ''; }).join('');
  }
};

// A rule about vehicles (the AI's reading of its text says so: actions.plates; a reading of an older text does not
// count). License plates are not its work: the server's plate reader reads them on the cameras ticked on the Vehicles
// page (plateCams), with no AI call, and the rule's card says so.
const vehicleRule = r => r.actions?.text === r.prompt && r.actions.plates === true;
const ticked = r => (r.cameraIds || []).filter(id => camOf(id)).length;

// How a rule that is on is judged now (server: analyzer.js agentsOf how, why): [the card's pill, its title, the
// sentence of the rule form].
const HOW = {
  local: ['Local', 'Decided on this server by its own detectors: no AI call', 'on this server, by its own detectors, with no AI call'],
  part: ['Local + AI on cues', 'This server alerts on what its detectors can measure; the AI judges the rest at its looks on cues', 'on this server for what its detectors can measure, and by the AI at its looks on cues for the rest'],
  cues: ['AI on cues', 'The AI judges it, at looks made only when something on this server asks for one', 'by the AI, at looks made only when something on this server asks for one'],
  looks: ['AI every look', 'The AI judges it at every interval while a camera moves', 'by the AI, at every interval while a camera moves']
};
const howOf = r => (r.enabled && S.ai.agents?.[r.id]) || null;
const howPill = r => { const h = HOW[howOf(r)?.how]; return h ? `<span class="pill" title="${esc(h[1])}">${h[0]}</span>` : ''; };

function card(r) {
  const n = ticked(r);
  return `<div class="card rule"><div class="ill">${ic(ICON[r.key] || 'ai')}</div><div class="row"><b style="flex:1">${esc(r.name)}</b><label class="sw"><input type="checkbox" data-chg="rule-toggle" data-id="${r.id}" ${r.enabled ? 'checked' : ''} aria-label="Enable ${esc(r.name)}"><span></span></label></div>
  <div class="muted small">${esc(r.description || r.prompt)}</div>
  <div class="row"><span class="pill ${r.severity}">${cap(r.severity)}</span><span class="small"><i class="dot ${r.enabled && n ? '' : 'idle'}"></i> ${!r.enabled ? 'Off' : n ? `${n} active camera${n === 1 ? '' : 's'}` : 'No camera ticked'}</span>${r.schedule?.mode === 'hours' ? `<span class="pill">${esc(r.schedule.start)}–${esc(r.schedule.end)}</span>` : ''}${Object.keys(r.zones || {}).length ? '<span class="pill">Zones</span>' : ''}${howPill(r)}<span class="sp"></span><button class="btn sm" data-act="rule-open" data-id="${r.id}">Configure</button></div></div>`;
}

// What the AI read from the rule's text when it was saved (server: analyzer.js readRuleText).
const CH = { browser: 'browser pop-up', telegram: 'Telegram', webhook: 'webhook' };
function understood(r) {
  const a = r.actions;
  if (!a || a.text !== r.prompt) return '';
  if (a.pending) return '<div class="note info small">The AI is reading the instructions. Until it finishes, the whole text is used as what to watch for.</div>';
  if (a.error) return `<div class="note err small">The AI could not read the instructions (${esc(a.error)}). The whole text is used as what to watch for; marks and notifications follow the defaults, and its cameras read no license plates. Save again to retry.</div>`;
  const notify = !a.notify ? 'the notification settings' : Object.keys(CH).filter(k => a.notify[k]).map(k => CH[k]).join(', ') || 'nobody';
  const mark = a.mark === 'none' ? 'nothing' : a.mark === 'auto' ? 'what shows the event' : a.mark;
  const ag = howOf(r), decided = HOW[ag?.how] ? `<br><span class="muted">Decided:</span> ${HOW[ag.how][2]}${ag.why ? ` (not on this server: ${esc(ag.why)})` : ''}${ag.how === 'local' || ag.how === 'part' ? '. What the server decides carries the detector\'s own score as its confidence, and is held to the minimum confidence below like the AI\'s answers' : ''}` : '';
  const pc = plateCams().length, plates = !vehicleRule(r) ? '' : `<br><span class="muted">License plates:</span> ${!platesOn() ? 'not read: License plate reading is off for this site (<a href="#vehicles">Vehicles</a>)' : `read by the server's plate reader with no AI call, on the ${pc} camera${pc === 1 ? '' : 's'} ticked on the <a href="#vehicles">Vehicles</a> page, whether this rule is on or off. This rule only adds the alerts the AI judges, which cost AI calls`}`;
  return `<div class="note info small"><b>The AI understood:</b> ${esc(a.understood || a.detect)}<br><span class="muted">Watch for:</span> ${esc(a.detect)}<br><span class="muted">Mark on video:</span> ${esc(mark)} · <span class="muted">Notify:</span> ${esc(a.alert ? notify : 'no alert, marks only')}${a.zones ? `<br><span class="muted">Marked zones:</span> ${a.zones === 'named' ? 'used as the words say' : 'only what is inside each camera\'s own zones counts (a camera without zones: its whole picture)'}` : ''}${plates}${decided}</div>`;
}

// ---------- zones ----------
// Per camera, the areas of the picture the rule looks at (rule.zones: { camId: [[[x, y], ...], ...] }, corners as
// fractions of the picture; server: zones.js), drawn with the shared zone editor (zoneedit.js). No zone on a camera =
// its whole picture. The cameras offered are the ones the form has ticked.
const ZONE_OPTS = {
  cams: ids => camsOfSite().filter(c => ids.includes(c.id)), numbering: true,
  legend: 'Zones (no zone on a camera = the AI watches its whole picture)', none: 'Tick a camera above to mark zones on it.',
  help: 'Pick a camera, then click its picture to place the corners of a zone; click the first corner (or Close zone) to finish it. A camera can have several zones. Say in the rule\'s words what a zone is, e.g. "I marked the register zone", or with numbering on, "Zone 1 is the register, zone 2 is the cash drawer" (removing a zone renumbers the ones after it): the AI uses the zones as you describe them. When the words don\'t mention zones, the AI judges this rule on that camera only by what is inside them.'
};
// A camera ticked or unticked in the rule form: the zone picker lists the cameras the rule now runs on.
document.addEventListener('change', e => {
  const f = e.target.form; if (e.target.name !== 'cam' || f?.dataset.form !== 'rule') return;
  const ids = new FormData(f).getAll('cam');
  $('#zonefs').outerHTML = zoneField(ids); zonePic(zoneCams(ids).map(c => c.id)); zoneShow();
});
function openRule(title, r) {
  openZones(r.zones || {}, r.zoneNums || [], ZONE_OPTS); modal(title, ruleForm(r));
  zonePic(zoneCams(r.cameraIds || []).map(c => c.id)); zoneShow();
}

// A rule that follows the main site's (r.follows: that site's name; server db.js syncRules): its words and settings
// are shown and not changed here (off), its cameras, zones and switch are this site's own.
function ruleForm(r) {
  const hrs = r.schedule?.mode === 'hours'; // From/To apply only to "Only between"; hidden for "Always"
  const off = r.follows ? 'disabled' : '';
  return `<form data-form="rule" data-id="${r.id || ''}" class="stack">${r.follows ? `<div class="note info small">This rule follows the same rule of <b>${esc(r.follows)}</b>: its name, words, severity, confidence, cooldown and hours are changed there and reach this site by themselves. The cameras, the zones and the switch below are this site's own.</div>` : ''}
    <div class="formgrid"><label class="f">Name<input name="name" required ${off} value="${esc(r.name || '')}"></label><label class="f">Group<input name="group" list="rgroups" ${off} value="${esc(r.group || 'Custom')}"><datalist id="rgroups">${S.ruleGroups.map(g => `<option value="${esc(g)}">`).join('')}</datalist></label></div>
    <label class="f">What should the AI watch for? <small>Describe what is visible when this happens. You can also say what to mark on the video and how to notify, e.g. "Mark only the hand. Send to Telegram only." The AI follows these words exactly.</small><textarea name="prompt" rows="3" required ${off} placeholder="A person is carrying a gas can away from the pumps. Mark the person and the can. Notify by Telegram.">${esc(r.prompt || '')}</textarea></label>
    ${understood(r)}
    <label class="f">Short description<input name="description" ${off} value="${esc(r.description || '')}"></label>
    <div class="formgrid"><label class="f">Severity<select name="severity" ${off}>${['info', 'warning', 'critical'].map(s => `<option ${r.severity === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      <label class="f">Min. confidence <small id="mcv">${Math.round((r.minConfidence ?? 0.65) * 100)}%</small><input type="range" name="minConfidence" ${off} min="0.3" max="0.95" step="0.05" value="${r.minConfidence ?? 0.65}" oninput="mcv.textContent=Math.round(this.value*100)+'%'"></label>
      <label class="f">Cooldown per camera (s)<input type="number" name="cooldownSec" ${off} min="0" value="${r.cooldownSec ?? 180}"></label></div>
    <div class="formgrid"><label class="f">Schedule<select name="mode" data-chg="rule-mode" ${off}><option value="always" ${hrs ? '' : 'selected'}>Always (24 hours)</option><option value="hours" ${hrs ? 'selected' : ''}>Only between</option></select></label><label class="f" data-hours ${hrs ? '' : 'hidden'}>From <small>${ZONE_NAME}</small><input type="time" name="start" ${off} value="${esc(r.schedule?.start || '22:00')}"></label><label class="f" data-hours ${hrs ? '' : 'hidden'}>To <small>${ZONE_NAME}</small><input type="time" name="end" ${off} value="${esc(r.schedule?.end || '06:00')}"></label></div>
    ${camChecks('cam', r.cameraIds || [], 'Cameras the AI watches for this rule (only the ticked ones: none ticked = none)')}
    ${zoneField(r.cameraIds || [])}
    <label class="ck"><span class="sw"><input type="checkbox" name="enabled" ${r.enabled !== false ? 'checked' : ''}><span></span></span> Enabled</label>
    <div class="row"><button class="btn primary">Save rule</button><span class="sp"></span>${r.id ? `<button type="button" class="btn" data-act="rule-del" data-id="${r.id}">${ic('trash', 'sm')} Delete</button>` : ''}</div></form>`;
}
const again = () => window.dispatchEvent(new Event('hashchange'));
onAct('rule-open', t => { const r = S.rules.find(x => x.id === t.dataset.id); openRule(r.name, r); });
onAct('rule-new', () => openRule('New rule', { group: 'Custom', severity: 'warning', enabled: true, cameraIds: [] }));
onForm('rule', async (fd, f) => {
  const body = { ...zonesOut(), name: fd.get('name'), group: fd.get('group') || 'Custom', prompt: fd.get('prompt'), description: fd.get('description'), severity: fd.get('severity'), minConfidence: +fd.get('minConfidence'), cooldownSec: +fd.get('cooldownSec'), schedule: { mode: fd.get('mode'), start: fd.get('start'), end: fd.get('end') }, cameraIds: fd.getAll('cam'), enabled: fd.get('enabled') === 'on' };
  const r = f.dataset.id ? await api('/rules/' + f.dataset.id, { method: 'PUT', body }) : await api('/rules', { body });
  const i = S.rules.findIndex(x => x.id === r.id); if (i >= 0) S.rules[i] = r; else S.rules.push(r);
  closeModal(); toast(r.enabled && !r.cameraIds?.length ? 'Rule saved. No camera is ticked, so it watches nothing yet.' : r.actions?.pending ? 'Rule saved. The AI is reading its instructions.' : 'Rule saved'); again();
});
// The AI finished reading a saved rule's text in the background (server: api.js readRule).
window.addEventListener('dfs:rule', ({ detail: r }) => {
  const i = S.rules.findIndex(x => x.id === r.id); if (i < 0) return; S.rules[i] = r;
  toast(r.actions?.error ? `"${r.name}": the AI could not read its instructions` : r.actions?.understood ? `"${r.name}": the AI understood: ${r.actions.understood}` : `"${r.name}": instructions read`);
  if (location.hash.startsWith('#rules')) again();
});
onChange('rule-mode', t => t.form.querySelectorAll('[data-hours]').forEach(l => { l.hidden = t.value !== 'hours'; }));
onChange('rule-toggle', async t => {
  // A switch the server did not take goes back to where it was: it must never show a rule as on that is off.
  let r; try { r = await api('/rules/' + t.dataset.id, { method: 'PUT', body: { enabled: t.checked } }); } catch (e) { t.checked = !t.checked; throw e; }
  Object.assign(S.rules.find(x => x.id === r.id), r); again();
});
onAct('rule-del', async t => { if (!await confirmBox('Delete this rule?', { ok: 'Delete', danger: true })) return; await api('/rules/' + t.dataset.id, { method: 'DELETE' }); S.rules = S.rules.filter(r => r.id !== t.dataset.id); closeModal(); again(); });
