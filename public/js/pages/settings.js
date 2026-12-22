// Settings hub: AI models (the providers a site has a key for), notifications, POS (cash registers), Reports shifts, sites, local storage,
// security (how people sign in), appearance. Each section shows for the users who may read it (SECTIONS).
import { $, esc, ic, S, api, ago, plural, sevPill, DETECTOR_STATES, reload, saveSettings, savedToast, appliedText, onAct, onChange, onForm, toast, confirmBox, fmt, fmtT, fmtWD, fmtHMZ, utcStart, pref, busy, camsOfSite, camOf, aiInterval, aiWatched, SENSITIVITY_OPTS, siteOf, modal, closeModal, can, canPage, dateField, fmtDayLong, kpi, copyText, camOptions, checkList, money, frameUrl, hint, more, hubList, backLink, quickDays } from '../core.js';
import { setTop, drawShell } from '../app.js';
import { POS_TYPES } from '../pos.js';
import { marksSwitch } from './grid.js';
import { onWake } from '../update.js';

// [key, title, description, icon, who sees it (true = everyone)]
const SECTIONS = [
  ['ai', 'AI models', 'AI providers (OpenRouter, OpenAI-compatible, Google, Anthropic), models, an AI agent per alert rule, analysis frequency, cost controls and the usage the providers report', 'ai', () => can('ai.configure')],
  ['devices', 'DVR / NVR & Cameras', 'Connect recorders and cameras, streams and per-camera AI', 'recorder', () => canPage('devices')],
  ['notifications', 'Notifications', 'Browser, webhook and Telegram alert channels', 'bell', () => can('notifications.view')],
  ['pos', 'POS (cash registers)', 'Take the store\'s register transactions and match each register to the cameras that see it', 'cash', () => can('ai.configure')],
  ['reports', 'Reports', 'The store\'s shifts that Reports counts the alerts by', 'file', () => can('alerts.configure')],
  ['sites', 'Sites', 'Locations, each independent: its own recorders, cameras, settings, alert rules and watchlists', 'site', () => can('settings.view')],
  ['storage', 'Local storage', 'Folder for alert images, videos, logs and the database', 'folder', () => can('settings.view')],
  ['security', 'Security', 'Registration, password rules, sessions, lockout, invitations and outgoing email', 'shield', () => can('security.view')],
  ['appearance', 'Appearance', 'Theme and display preferences', 'palette', () => true],
  ['audit', 'Audit log', 'Sign-ins, security events and changes made in this console (Admin Panel)', 'log', () => can('security.view')]
];
// Each site has its own AI models, notifications and alert clip settings (server: db.js siteSettings);
// those pages edit the selected site's and say so with its name. The other sections are the server's.
const siteName = () => esc(siteOf(S.site)?.name || 'No site');
const sitePill = () => `<span class="pill accent" title="These settings belong to this site only">${ic('site', 'sm')} ${siteName()}</span>`;
const siteNote = what => `<div class="note info" style="margin-bottom:12px">${what} of <b>${siteName()}</b>. Every site has its own: a change here leaves the other sites as they are. Switch sites with the site button in the sidebar.</div>`;
let models = null, modelsFailed = [], modelsSite = ''; // the model list of modelsSite (each site lists its own providers' models) and the providers whose list could not be read

export default {
  title: 'Settings',
  async render(view, [sec]) {
    if (sec === 'devices') { location.hash = '#devices'; return; }
    if (sec === 'audit') { location.hash = '#admin/logs'; return; } // the one log is the Admin Panel's
    const shown = SECTIONS.filter(s => s[4]()), meta = shown.find(s => s[0] === sec);
    setTop({ title: meta ? meta[1] : 'Settings', crumb: meta ? 'Settings' : '' });
    if (!meta) { view.innerHTML = `${siteNote('AI models, Notifications, POS, the Reports shifts and the alert clip settings under Local storage are those')}${hubList(shown.map(([k, t, d, i]) => [`#${k === 'devices' ? 'devices' : k === 'audit' ? 'admin/logs' : 'settings/' + k}`, t, d, i]))}`; return; }
    view.innerHTML = `<div style="max-width:980px">${backLink('#settings', 'Settings')}<div id="sec"></div></div>`;
    return ({ ai, notifications, pos: posSection, reports: shiftsSection, sites, storage, security, appearance })[sec]($('#sec'));
  }
};

// ---------- AI ----------
// Every field says in one line what it changes. AI agents (analyzer.js): one per enabled alert rule, with a sub-agent
// per camera ticked in it.
async function ai(el) {
  const o = S.settings.openrouter, pv = S.settings.providers, a = S.settings.analysis, ag = S.settings.agents;
  if (modelsSite !== S.site) { models = null; modelsSite = S.site; }
  // The providers the site can call (server: openrouter.js keyedProviders), by name: the closed section's summary says which are in use.
  const keyed = (S.ai.keyed || []).map(p => providerName({ provider: p }));
  // Fields of a provider's own besides its key: the OpenAI-compatible server's name and address, OpenRouter's referer.
  const extra = {
    openai: `<label class="f">Name<input name="pv_openai_label" value="${esc(pv.openai.label)}" placeholder="OpenAI" maxlength="40">${hint('Shown in the model lists, e.g. OpenAI, Groq, Ollama.')}</label><label class="f">Base URL<input name="pv_openai_baseUrl" value="${esc(pv.openai.baseUrl)}" class="mono" placeholder="https://api.openai.com/v1">${hint('Any server with the OpenAI chat completions API: https://api.openai.com/v1, https://api.groq.com/openai/v1, http://localhost:11434/v1 (Ollama, no key needed), http://localhost:1234/v1 (LM Studio).')}</label>`,
    openrouter: `<label class="f">HTTP-Referer sent to OpenRouter<input name="referer" value="${esc(o.referer)}">${hint('Affects: only how this app is named in your OpenRouter activity. Leave as is.')}</label>`
  };
  el.innerHTML = `${siteNote('AI keys, models, agents and analysis settings')}<form data-form="set-ai" class="stack">
  <section class="card"><details class="fold"><summary><h3>${ic('ai', 'sm')} AI providers</h3> <span class="muted small">${keyed.length ? `Set up: ${esc(keyed.join(', '))}` : 'None set up yet'}</span></summary><div class="stack">
    <p class="muted" style="margin:0">Add the API key of each provider you want to use and leave the others empty: no provider is the default. Every model list on this page then shows the models of the providers that have a key here, and only those, read live with that key and marked with the provider's name; each call goes to the provider of the model it uses, with its key. OpenRouter is one key for hundreds of models of many makers; a maker's own key (Google, Anthropic, OpenAI or any OpenAI-compatible server) calls that maker directly. Camera analysis needs a model that accepts <b>images</b>. Keys are stored on this server only (database/db.json in the storage folder); the browser sees the last 4 characters.</p>
    ${Object.keys(S.aiProviders).map(p => providerBlock(p, extra[p])).join('')}
  </div></details></section>

  <section class="card stack"><div class="hd"><h3>${ic('ai', 'sm')} Models</h3></div>
    <label class="f">Default vision model<select name="model" class="agmodel" data-nodefault="1" data-chg="default-model">${agentModelOptions(o.model, false)}</select>${hint('Affects: every agent whose model is <i>Default</i>, plus <b>Analyze</b>, <b>Ask AI</b>, AI Search re-ranking, incident reports and the reading of alert rules. Must accept images. Picking one asks whether the agents should use it too.')}</label>
    <div id="mbrowse"><div class="row"><button type="button" class="btn sm" data-act="models-load">${ic('refresh', 'sm')} Browse models</button><span class="muted small">Shows the models of every provider that has an API key above, read live with that key: prices, context and reply limit, to compare models. The agents' model lists load by themselves.</span></div></div>
    <details><summary class="small"><b>Reply options</b> (rarely changed)</summary><div class="stack" style="margin-top:10px">
      <div class="formgrid"><label class="f">Max output tokens<input type="number" name="maxTokens" min="100" value="${o.maxTokens}">${hint('Affects: every AI call. The longest reply a model may write; never below 4096, so thinking models do not run out before answering. A higher limit can cost more.')}</label>
        <label class="f">Thinking limit (tokens)<input type="number" name="thinkingTokens" min="128" max="4096" step="1" value="${o.thinkingTokens}">${hint('Affects: OpenRouter models that think before answering, in this site only. The most tokens one call may spend thinking (128–4096), on top of the reply. Thinking is paid as output and slows every call: lower it if the AI falls behind the cameras, raise it for harder rules.')}</label>
        <label class="f">Temperature<input type="number" name="temperature" min="0" max="2" step="0.1" value="${o.temperature}">${hint('Affects: every AI call. 0–0.3 gives steady, factual answers; higher gives more varied ones.')}</label></div>
      <label class="ck"><input type="checkbox" name="thinking" ${o.thinking ? 'checked' : ''}> Let the model think before answering (this site only). Off answers straight away: fastest and cheapest. A model that thinks its whole reply limit away is asked once more without thinking, so the camera still gets its answer, but that is a slow call and a second one: if AI usage shows many thinking tokens or the AI falls behind the cameras, turn this off.</label>
      <label class="ck"><input type="checkbox" name="jsonMode" ${o.jsonMode ? 'checked' : ''}> Ask the model for strict JSON (response_format). Affects camera analysis and search; automatically retried without it if a model does not support it.</label></div></details>
    <div id="ortest"></div>
    <div class="row"><button type="button" class="btn" data-act="or-test">${ic('check', 'sm')} Test the default model</button><span class="muted small">Asks the default vision model one question through its provider's key, as saved or as typed above.</span></div></section>

  <section class="card stack" id="agcard"><div class="hd"><h3>${ic('cameras', 'sm')} AI agents <span class="pill" id="agcount"></span></h3></div>
    <p class="muted" style="margin:0">${more(`Every enabled <a href="#rules">alert rule</a> is an AI agent, named after the rule, and every camera ticked in it is one of its sub-agents, named after the camera. A sub-agent watches only its camera, and only for what its rule's <i>What should the AI watch for?</i> box describes, and raises only that rule's alerts: a camera in several rules has a sub-agent in each, each on its own. They follow the rules by themselves: turning a rule on or off, ticking or unticking a camera, and a rule's hours add, remove or pause them. Here you only pick the model each agent asks.`)}</p>
    <div class="tablewrap"><table class="agtable rtable"><thead><tr><th>Agent (alert rule)</th><th>Model <small class="muted" id="agmodelcount"></small></th><th>Sub-agents (cameras)</th></tr></thead><tbody>
    ${agentRules().map(r => `<tr data-rule="${r.id}">
      <td><div><b>${esc(r.name)}</b> ${sevPill(r.severity)}<div class="small" id="agst-${r.id}"></div></div></td>
      <td data-l="Model"><div class="row agmodelrow" style="gap:6px;flex-wrap:nowrap"><select name="models_${r.id}" class="agmodel" data-label="${esc(r.name)}: model">${agentModelOptions(ag.models?.[r.id] || '')}</select><button type="button" class="btn sm" data-act="ag-copy" data-id="${r.id}" title="Copy this agent's model to other agents">Copy to…</button></div></td>
      <td data-l="Sub-agents" class="small"><details class="fold agsubs"><summary id="agsubn-${r.id}"></summary><div id="agsub-${r.id}"></div></details></td></tr>`).join('') || '<tr><td colspan="3"><div class="empty">No alert rule is on, so there is no agent and no camera is analyzed. Turn rules on in <a href="#rules">Alerts</a>.</div></td></tr>'}</tbody></table></div>
    ${(off => off.length ? `<div class="muted small">${more(`Off, so no agent: ${off.map(r => esc(r.name)).join(', ')}. Turning a rule on in <a href="#rules">Alerts</a> gives it its agent, with the model picked for it before.`)}</div>` : '')(S.rules.filter(r => !r.enabled))}
    <div class="muted small">${more(`<b>Model</b>: which AI the agent asks, from the live list of the models your API keys can use (vision models first: camera analysis needs one; <i>Default</i> follows the default vision model). <b>Copy to…</b> gives the same model to the agents you pick. Sub-agents make no AI calls of their own: all of a camera's sub-agents go through one AI call a look while their agents ask the same model, and in it each rule is judged, counted and alerted on its own. So a camera in several rules costs one call a look, as with one rule. An agent given a different model adds a call a look on its cameras (one call asks one model).`)}</div></section>

  <section class="card stack" id="moncard" data-mon="${a.motionGate ? 'motion' : 'continuous'}"><div class="hd"><h3>${ic('cameras', 'sm')} Monitoring</h3></div>
    <p class="muted" style="margin:0">How the AI watches this site's cameras. Every agent follows what is set here, on every camera ticked in an enabled <a href="#rules">alert rule</a>: the AI analyzes no other camera.</p>
    ${ownDetectNote()}
    <label class="ck"><input type="radio" name="monMode" value="continuous" ${a.motionGate ? '' : 'checked'}> ${more(`<b>Continuous</b>: every camera is analyzed at every interval, around the clock, whether its picture moves or not. Nothing is skipped; the most AI calls.`)}</label>
    <label class="ck"><input type="radio" name="monMode" value="motion" ${a.motionGate ? 'checked' : ''}> ${more(`<b>On motion</b> (event-driven): every camera is watched for movement on the server, for free. A camera whose picture is still is idle and makes no AI call. A movement starts a motion event: the camera is analyzed as the movement begins, every interval for as long as it goes on, and once more as it ends. If that last look saw people, the still picture is looked at one more time, so the count on the live tile is what the camera shows while it is idle. Then it is idle again until the next movement (unless you set a heartbeat below).`)}</label>
    <label class="f motion-only">The AI looks<select name="lookMode"><option value="cues" ${a.lookMode === 'motion' ? '' : 'selected'}>On cues: only when something on this server asks for a look (fewest AI calls)</option><option value="motion" ${a.lookMode === 'motion' ? 'selected' : ''}>At every interval while a movement goes on (most AI calls)</option></select>${hint('Affects: <i>On motion</i> mode, with Person tracking on. <b>On cues</b>: a movement alone makes no AI call. The server follows the people and vehicles in view itself, for free, and asks the AI only on a cue: someone or a vehicle arriving, a long stay, a hand to the body after reaching out, an item out of sight, a scuffle, the cash watch, a knife or bat its detector finds, a part of the picture that looks like flames, a spill, a blocked doorway or a weapon to its picture model, and the still picture after a movement when it has changed. Rules its detectors can decide are decided on the server with no AI call: a number of people in view, a person in a marked zone, a customer waiting with nobody in the staff area, a bag left alone, a fall (each rule\'s card on the Alerts page says how it is decided). A zone nobody has been in for a rule\'s time (an unattended counter) is measured on the server in both modes. What no cue points to is not looked at: a rule can miss what it caught before. <b>At every interval</b> is how it worked before: every movement is looked at, every interval, and the AI decides every rule.', true)}</label>
    <div class="formgrid"><label class="f">Analyze every (s)<input type="number" name="defaultIntervalSec" min="5" value="${a.defaultIntervalSec}">${hint('Affects: how often one camera is looked at, at most: one AI call per interval. It is also the wait between two AI calls while a camera keeps moving, so one long movement is not sent again and again. A camera that was idle keeps up to two unused calls in hand, so the start and the end of a movement are analyzed at once, not an interval later. Shorter catches more and costs more calls; 5 s is the shortest.', true)}</label>
      <label class="f">Interval applies to<select name="cameraIntervals"><option value="" ${a.cameraIntervals ? '' : 'selected'}>All cameras (the interval set here)</option><option value="1" ${a.cameraIntervals ? 'selected' : ''}>Each camera's own interval</option></select>${hint('Affects: where a camera\'s interval comes from. <i>Each camera\'s own</i> uses the value under DVR / NVR &amp; Cameras → edit camera → Analyze every; this one is then only for cameras without one.', true)}</label>
      <label class="f">Frame width sent to AI (px)<input type="number" name="frameWidth" min="320" max="1920" step="64" value="${a.frameWidth || ''}" placeholder="Automatic">${hint('Affects: picture size of every AI call. Blank = automatic: each camera\'s own picture width, as its recorder sends the stream the AI reads, at most 1280. A number (320 to 1920) makes every picture at most that wide: less detail (faces, plates, labels), fewer tokens and less time.', true)}</label>
      <label class="f">Keep frames and observations (days)<input type="number" name="retentionDays" min="1" max="90" value="${a.retentionDays}">${hint(`Affects: AI Search and storage space. Pictures that belong to alerts are kept, and the Vehicles page's plates with their pictures are kept ${S.plateDays} days.`, true)}</label></div>
    <div class="formgrid motion-only"><label class="f">Motion threshold: smallest moving area (% of picture)<input type="number" name="motionThreshold" min="0.1" max="50" step="0.1" value="${a.motionThreshold}">${hint('Affects: <i>On motion</i> mode. How much of the picture must really move (grain, flicker and brightness changes are filtered out). Lower = smaller movement counts, for small or distant people; higher = only big movement counts. 0.5 suits most cameras. While a person is in view, any real movement keeps the camera being analyzed.', true)}</label>
      <label class="f">Motion sensitivity<select name="motionSensitivity">${SENSITIVITY_OPTS.map(([v, l]) => `<option value="${v}" ${a.motionSensitivity === v ? 'selected' : ''}>${l}</option>`).join('')}</select>${hint('Affects: <i>On motion</i> mode. How strongly a part of the picture must change to count as moving. <i>High</i> for dark or low-contrast pictures; <i>Low</i> when shadows, reflections or screens cause AI calls.', true)}</label>
      <label class="f">Heartbeat: analyze a still camera every (s)<input type="number" name="heartbeatSec" min="0" value="${a.heartbeatSec}">${hint('Affects: idle cameras. <b>0 = off</b>: no AI call outside a motion event. Set 30 or more to have every camera looked at this often even when nothing moves (a lens that was covered, something that appeared without movement).', true)}</label></div>
    <label class="ck motion-only"><span class="sw"><input type="checkbox" name="personCheck" ${a.personCheck !== false ? 'checked' : ''}><span></span></span> ${more(`Person check: before the AI is asked about a movement in a view that was empty, a detector on this server checks the picture for people (and vehicles, on a camera in an alert rule about vehicles), for free, and the AI is asked only when it finds someone. Night noise, shadows and flicker in an empty aisle then make no AI call. It applies to cameras whose rules all need someone in view (not fire, spills, bags left behind or an unattended counter), and on each camera only once it has proven itself there: it first learns by checking what the AI sees, and takes over once it has found someone in 95% of 50 looks that saw someone. When the whole picture shows nobody, it looks once more at the part that moved, enlarged, so a person far down an aisle is found too.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="personTrack" ${a.personTrack !== false ? 'checked' : ''}><span></span></span> ${more(`Person tracking: while a camera may have someone in view, the same detector finds the people in one of its pictures a second (two on a camera in a shoplifting rule while a shopper is in view) and follows each of them, for free: how long they have been in view and stood still, how fast they move, whether someone went from upright to lying, and how long they stood in the rules' zones. The AI gets these times with its look (for loitering, a customer left waiting), and a camera is looked at once, even when its picture is still, when someone has stayed 2 minutes (then every 5) on a camera in a loitering or waiting rule, or seems to fall or scuffle on one in a falls or fights rule. On a camera in a shoplifting rule a pose model also follows each person's arms, and a hand that reaches out and then goes to the waist, a pocket or the chest gets the camera a look at that moment; it also follows the merchandise people take: a second detector, made for goods (bottles, cans, chips, candy, boxes, packages and more), looks at each person's hands enlarged while the server has time, a thing this server saw being taken from a shelf, a rack, a cooler or a stack is followed from there on (never a phone, or what they came in with), and one that goes out of sight at a bag, the waist, a pocket or the chest gets the camera a look at once (one laid into a store basket or cart does not). A shoplifting alert is sent only when both the AI and this server saw an item being taken; when only one of them did it is a quiet check, and when neither did nothing is sent. The AI still decides every alert. With Detection marks on, the live tiles draw each person it follows (dashed, with their letter and time in view, and their pose where the pose model looks) and each item in a hand in red with the way it went, from when it is picked up until it is put down or back (dashed on the person once out of sight); the alert clips and their extended videos show the items too. Not on cameras whose rules are only fire or spills.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="plateZoom" ${a.plateZoom ? 'checked' : ''}><span></span></span> ${more(`Plate close-up: on a camera that reads license plates (one in the Outside group, or one ticked in an alert rule about vehicles; the Vehicles page's switch on), each vehicle this server's detector finds is cut out of the camera's full-size picture, and the server's plate reader reads its plate from that close-up. Far fewer wrong or missed plates. Off: the plate is read from the camera's frame itself. No AI call either way; a parked vehicle is read again every 10 minutes.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="cashZoom" ${a.cashZoom !== false ? 'checked' : ''}><span></span></span> ${more(`Bank note close-up: on a camera in the <i>Suspicious cash movement</i> rule, each look while someone is at the counter also gets a second picture, the cash area cut from the camera's full-resolution video (the rule's zones on that camera, the registers, and the people at them; without zones, around the people in view), and the AI finds the bank notes in it. Bills in a hand are much sharper there than in the frame, and receipts or lottery tickets are not taken for cash. No extra call, but more tokens on those looks. Needs alert video clips from the main stream.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="motionStrip" ${a.motionStrip !== false ? 'checked' : ''}><span></span></span> ${more(`Motion strip: on a camera in the <i>Shoplifting detection</i> rule (or a rule of your own about theft or concealment), each look while someone is in view also gets six moments from a second and a quarter before its frame to as long after it, cut around the people. Hiding an item takes about a second and one picture rarely catches it; the strip shows the hand going there and how it ended, and an item still in the hand afterwards is no alert. No extra call, but more tokens on those looks. Made from the alert clips' video (sharpest from the main stream), else from the AI's own pictures, on every camera of those rules. A look the cash-to-pocket gesture asked for on a camera in the <i>Suspicious cash movement</i> rule gets one too.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="lookVideo" ${a.lookVideo === true ? 'checked' : ''}><span></span></span> ${more(`Video for the AI: a model that takes video gets the motion strip as a short video in its place: fifteen moments from 3.3 seconds before the look's picture to 1.3 seconds after it, cut around the people, with the same boxes, slowed down so that each moment lasts one second (a model reads a video at about one picture a second, so at its real speed it would miss a hand that hides an item within a second). Only an OpenRouter model whose entry in OpenRouter's list says it takes video gets one (<b>Browse models</b> marks them <i>video</i>; mostly Google's Gemini models); every other model, and a look whose video could not be made, keeps the motion strip. Made from the same video as the strip, on this server: no extra AI call, one more step on the server for each such look, and more tokens on those looks (a video costs what its fifteen pictures cost the model). Off by default: whether a model sees more in the video than in the strip is not measured yet. Needs <i>Motion strip</i> on.`)}<span class="muted small" id="videonote"></span></label>
    <label class="ck"><span class="sw"><input type="checkbox" name="trackReview" ${a.trackReview !== false ? 'checked' : ''}><span></span></span> ${more(`Person track review: on a camera in the <i>Shoplifting detection</i> rule (or a rule of your own about taking merchandise), a look also gets one shopper's track: up to twelve moments of their last 20 seconds in view, each cut around that person and enlarged, in order. Taking an item and hiding it takes ten to twenty seconds, and no single picture shows it; the track shows the item in a hand, the hand going into a jacket or a bag, and the hand coming out empty. A shopper who leaves the view before a look judged their last moments gets a look of their own. A theft the AI sees in the track without the item being seen taken from a shelf is sent quietly, to check. Staff are not reviewed. Made from the person tracker's own pictures, so the person tracker must be on; no extra call but those looks, and more tokens on the looks that carry a track.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="lookMarks" ${a.lookMarks !== false ? 'checked' : ''}><span></span></span> ${more(`Detections on the AI's pictures: every picture a look gives the AI has what this server's own detectors found drawn on it, each as a box with its name: <i>Person A</i>, <i>Employee B</i> (staff, by a recognized face or the camera's staff area), <i>Merchandise A</i> (an item that person was seen taking, in their hand), <i>Hand 3</i> with what it holds or <i>Hand 3 Cash 90%</i>, a vehicle with its license plate, a bag. The motion strip's moments have the same boxes. The AI then sees who and what the measurements in its instructions are about, that a zone it might call empty has a person in it, and that a hand it might see cash in holds a phone; its own boxes of people, vehicles and bags take the detectors' size. No extra AI call (the pictures stay the same size, the instructions get a few lines that say what the boxes are); the stored pictures stay clean. The rules' zones are always outlined and lightly filled. Off: only the cash watch's hands and cash, on a cash rule's pictures.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="cashWatch" ${a.cashWatch !== false ? 'checked' : ''}><span></span></span> ${more(`Cash watch: on a camera in the <i>Suspicious cash movement</i> rule, the server itself finds every hand and the bank notes in it a few times a second while someone is in view, and draws them on the live picture and the alert clips: each hand with its number and how much it looks like it holds cash (blue, red once it does), a green box around the cash, and the state of the cash (inside or outside the rule's zones, into the register, lost). The AI is told what it saw and gets the hands and the cash drawn as labeled boxes on its picture, a cash mark of the AI's that is no bank note is dropped, an alert of that rule is sent only when this server saw bank notes there too (else it is a quiet check), and cash taken from a register zone that goes out of sight outside it gets a look at once. Free (two small models on this server, no AI call); uses some of the server's processor while someone is at the counter.`)}</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="sharpPose" ${a.sharpPose !== false ? 'checked' : ''}><span></span></span> ${more(`Sharper poses: on a camera in a theft or cash rule, a person too small in the tracker's picture for the pose model (a shopper far down an aisle) is cut out of the camera's full-resolution video at the same moment, and their pose and the items in their hands are found there, so the concealment gesture is seen on aisle cameras too. Free (on this server), at most one cut per camera every 2 seconds. Needs alert video clips from the main stream; a camera whose clips come from the sub-stream is left as it is.`)}</label>
    <div id="agcost"></div><div id="aiengine" class="muted small" style="margin-top:8px">${more('')}</div></section>

  <section class="card" id="shadowcard"><details class="fold"><summary><h3>${ic('ai', 'sm')} Compare a model</h3> <span class="muted small">${a.shadowModel ? `Comparing: ${esc(a.shadowModel)}` : 'Off'}</span></summary><div class="stack">
    <p class="muted" style="margin:0">${more(`Try a model on this site's real looks before any agent uses it. Each look's prompt and pictures also go to the model picked here, and its answers are kept beside the real ones below. Its answers raise no alert and send nothing. One look at a time: a look that comes while it is still answering is not compared, so a slow model never holds the cameras up. Its calls are in AI usage like any call.`)}</p>
    <label class="f">Model to compare<select name="shadowModel" class="agmodel" data-none="Off: no model is compared">${agentModelOptions(a.shadowModel || '', false, 'Off: no model is compared')}</select>${hint('Save to start or stop. The last 300 compared looks of the site are kept.')}</label>
    <div class="row"><button type="button" class="btn sm" data-act="shadow-refresh">${ic('refresh', 'sm')} Refresh</button></div><div id="shadowbody" class="stack"></div></div></details></section>
  <div class="row"><button class="btn primary">Save AI settings</button></div></form>${S.me.admin ? `
  <section class="card stack" id="aiusage" style="margin-top:14px"><div class="hd"><h3>${ic('ai', 'sm')} AI usage</h3><span class="sp"></span><span id="usageat" class="muted small"></span><button type="button" class="btn sm" data-act="usage-refresh">${ic('refresh', 'sm')} Refresh</button></div>
    <div id="usagebody" class="stack"><span class="muted">Reading the usage…</span></div></section>` : ''}`;
  const f = $('form[data-form="set-ai"]');
  const draw = () => { if (f.isConnected) { drawAgents(); drawCost(f); drawEngine(); } };
  draw(); if (S.me.admin) loadUsage();
  loadShadow();
  if (models) fillModels();
  else loadModels().then(() => { if (f.isConnected) { fillModels(); fillAgentModels(); } })
    .catch(e => { if (f.isConnected) $('#agmodelcount').textContent = `(model list not loaded: ${e.message})`; });
  const onInput = e => { if (e.target.form !== f) return; if (e.target.name === 'monMode') $('#moncard').dataset.mon = e.target.value; draw(); };
  document.addEventListener('input', onInput); window.addEventListener('dfs:status', draw);
  return () => { document.removeEventListener('input', onInput); window.removeEventListener('dfs:status', draw); };
}

// The compared looks of the site (server: analyzer.js shadowReport): the numbers, then the looks the two models
// disagreed on or the compared one failed, newest first.
const secs = ms => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
async function loadShadow() {
  const out = $('#shadowbody'); if (!out) return;
  let r; try { r = await api('/ai/shadow'); } catch (e) { if ($('#shadowbody')) $('#shadowbody').innerHTML = `<div class="note err small">${esc(e.message)}</div>`; return; }
  if (!$('#shadowbody')) return;
  const ok = r.looks - r.failed, verdict = v => v ? `${v[0] ? '<b>match</b>' : 'no match'} ${Math.round(v[1] * 100)}%` : '—';
  const odd = r.rows.filter(x => x.error || !x.agree).slice(0, 40);
  $('#shadowbody').innerHTML = !r.rows.length ? `<div class="muted small">${r.model ? 'No look has been compared yet. The next looks of this site\'s cameras will be.' : 'Nothing is compared. Pick a model above and save.'}</div>` : `
    <div class="kpis">${kpi('Looks compared', String(r.looks), r.failed ? `${r.failed} the compared model could not answer` : r.model ? `with ${esc(r.model)}` : 'comparing is off now')}
      ${kpi('Same answer', ok ? `${Math.round(r.agreed / ok * 100)}%` : '—', `${r.agreed} of ${ok} looks: every rule matched for both or for neither`)}
      ${kpi('Compared model answers in', ok ? secs(r.otherMs.avg) : '—', ok ? `slowest ${secs(r.otherMs.max)}` : '')}
      ${kpi('Model in use answers in', ok ? secs(r.ms.avg) : '—', ok ? `slowest ${secs(r.ms.max)}` : '')}</div>
    ${odd.length ? `<div class="tablewrap" style="max-height:420px;overflow:auto"><table class="rtable"><thead><tr><th>Look</th><th>Rule</th><th>Model in use</th><th>Compared model</th></tr></thead><tbody>${odd.map(x => {
      const rows = x.error ? x.rules.slice(0, 1) : x.rules.filter(q => q.a[0] !== q.b[0]);
      return rows.map((q, i) => `<tr>${i ? '' : `<td rowspan="${rows.length}" data-l="Look"><a href="${frameUrl(x.frame)}" target="_blank" rel="noopener">${esc(fmt(x.t))}</a><br><span class="muted small">${esc(camOf(x.camId)?.name || 'a camera that was removed')}</span></td>`}
        <td data-l="Rule">${x.error ? '<span class="muted">all</span>' : esc(q.name)}</td><td data-l="Model in use" class="small">${x.error ? `<span class="mono">${esc(x.model)}</span>` : verdict(q.a)}<br><span class="muted">${secs(x.ms)}</span></td>
        <td data-l="Compared model" class="small">${x.error ? `<span class="err">${esc(x.error)}</span>` : verdict(q.b)}<br><span class="muted">${secs(x.otherMs)}</span></td></tr>`).join('');
    }).join('')}</tbody></table></div><div class="muted small">The looks the two models answered differently, or the compared one could not answer, newest first. A look's time opens its picture (kept as long as the site's frames are).</div>` : '<div class="muted small">The two models gave the same answer on every look compared so far.</div>'}`;
}
onAct('shadow-refresh', t => busy(t, loadShadow));

// Cameras with detection settings of their own (camera.ai.detect): those come before the Monitoring card's.
function ownDetectNote() {
  const own = camsOfSite().filter(c => aiWatched(c) && Object.keys(c.ai?.detect || {}).length);
  return own.length ? `<div class="note small"><b>${own.length} camera${own.length === 1 ? ' has' : 's have'} detection settings of ${own.length === 1 ? 'its' : 'their'} own</b>, which come before the ones here: ${own.map(c => esc(c.name)).join(', ')}. To make ${own.length === 1 ? 'it' : 'them'} follow this card, clear them in <a href="#devices/cameras">DVR / NVR &amp; Cameras</a> → Edit → Detection settings.</div>` : '';
}

// One provider's fields, the same for every provider; names and key pages come from the server (providers.js
// ALL_PROVIDERS, S.aiProviders). OpenRouter's key is kept with the model settings (S.settings.openrouter.apiKey).
// extra: more fields of its own before the key.
const KEY_LOOKS = { openrouter: 'sk-or-v1-…', openai: 'sk-…', google: 'AIza…', anthropic: 'sk-ant-…' };
const savedKey = p => p === 'openrouter' ? S.settings.openrouter.apiKey : S.settings.providers[p]?.apiKey || '';
const providerBlock = (p, extra = '') => `<fieldset><legend>${esc(S.aiProviders[p].label)}</legend><div class="stack">
  ${extra ? `<div class="formgrid">${extra}</div>` : ''}
  <div class="row"><label class="f" style="flex:1">API key<input type="password" name="pv_${p}_apiKey" value="${esc(savedKey(p))}" placeholder="${KEY_LOOKS[p] || ''}" autocomplete="off"></label><button type="button" class="btn sm" data-act="pv-test" data-p="${p}">${ic('check', 'sm')} Test</button><a class="btn sm ghost" href="${S.aiProviders[p].keyUrl}" target="_blank" rel="noopener">Get a key ↗</a></div>
  <div id="pvtest-${p}"></div></div></fieldset>`;
// The provider a model id belongs to: "google:…" is Google's; an id without a provider's prefix is OpenRouter's (server: providers.js splitModel).
const modelProvider = id => Object.keys(S.aiProviders).find(p => p !== 'openrouter' && String(id).startsWith(p + ':')) || 'openrouter';
// A provider's name as the lists label it ("anthropic" -> Anthropic Claude; the OpenAI-compatible server by the name given it).
const providerName = m => { const p = m.provider || 'openrouter'; return p === 'openai' && S.settings.providers.openai.label || S.aiProviders[p]?.label || p; };
// The site's model list (server: openrouter.js listModels): the models of the providers it has a key for, and the
// providers whose list could not be read. refresh: read again from the providers, not the server's hour-old copy.
const loadModels = async refresh => { const r = await api('/openrouter/models' + (refresh ? '?refresh=1' : '')); models = r.models; modelsFailed = r.failed; };
// Price of a model as the model lists show it: per 1M input / output tokens, and per call for a model that charges
// one (openrouter.js requestPrice: music models, never free); a router's depends on the model it picks (a price of
// -1). A direct provider's model has its list price when the server found one (m.listPrice, openrouter.js
// withListInfo); otherwise it depends on your plan with the provider.
const modelPrice = m => m.priced === false ? 'your plan' : m.promptPrice < 0 || m.completionPrice < 0 ? 'varies with the model it picks'
  : [m.promptPrice || m.completionPrice ? `$${m.promptPrice.toFixed(2)} / $${m.completionPrice.toFixed(2)}` : '', m.requestPrice ? `$${m.requestPrice} a call` : ''].filter(Boolean).join(' + ') || 'free';
// A model dropdown (an agent's, and the default vision model's without Default): Default, then the models of each
// provider that has a key here, the same way for every provider: vision (free and paid apart where both are
// listed), then text-only, then the ones no answer of the provider has placed yet (vision null: its list does not
// say, and the picture check has not asked them, or its call failed: checkError). A saved model that is not in the
// lists stays selectable and says why it is not there.
// none: what the empty choice is called where it does not mean Default ("Off": the compare model).
function agentModelOptions(cur, withDefault = true, none = '') {
  const opt = (v, t) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`;
  const list = models || [], group = (label, ms) => ms.length ? `<optgroup label="${esc(label)}">${ms.map(m => opt(m.id, `${m.name} · ${modelPrice(m)}`)).join('')}</optgroup>` : '';
  const free = m => modelPrice(m) === 'free';
  const groups = Object.keys(S.aiProviders).map(p => {
    const ms = list.filter(m => (m.provider || 'openrouter') === p), eye = ms.filter(m => m.vision), name = ms.length ? providerName(ms[0]) : '';
    return (eye.some(free) ? group(`${name} · vision, free`, eye.filter(free)) + group(`${name} · vision, paid (input / output per 1M tokens)`, eye.filter(m => !free(m))) : group(`${name} · vision`, eye))
      + group(`${name} · text only: cannot see camera frames`, ms.filter(m => m.vision === false))
      + group(`${name} · pictures not checked yet: check them under Browse models`, ms.filter(m => m.vision == null && !m.checkError))
      + group(`${name} · could not be checked: the reason is under Browse models`, ms.filter(m => m.vision == null && m.checkError));
  }).join('');
  const why = id => (S.ai.keyed || []).includes(modelProvider(id)) ? 'not in the model lists' : `${providerName({ provider: modelProvider(id) })} has no API key here`;
  // No provider has a key: there is no default model. Its field is blank (a model saved while a key was there is not
  // shown, and a save then stores none), and the agents' Default names none.
  const noKey = !(S.ai.keyed || []).length, isDefault = !none && !withDefault;
  if (isDefault && noKey) return opt('', 'Add a provider\'s API key above first');
  return (none ? opt('', none) : withDefault ? opt('', `Default: ${agForm()?.model.value || (!noKey && S.settings.openrouter.model) || 'none picked'}`) : '')
    + (isDefault && !cur ? opt('', list.length ? 'Pick a vision model' : models ? 'Add a provider\'s API key above first' : 'Loading the models…') : '')
    + (cur && !list.some(m => m.id === cur) ? opt(cur, cur + (models ? ` (${why(cur)})` : '')) : '')
    + groups;
}
function fillAgentModels() {
  document.querySelectorAll('select.agmodel').forEach(sel => { sel.innerHTML = agentModelOptions(sel.value, !sel.dataset.nodefault, sel.dataset.none); });
  const open = models.filter(m => m.vision == null), failed = open.filter(m => m.checkError).length, fresh = open.length - failed;
  $('#agmodelcount').textContent = `(${models.length} models, ${models.filter(m => m.vision).length} with vision${fresh ? `, ${fresh} not checked yet` : ''}${failed ? `, ${failed} could not be checked` : ''})`;
  // Under "Video for the AI": whether the default vision model, as picked in the form, takes video.
  const def = models.find(m => m.id === (agForm()?.model.value || S.settings.openrouter.model)), note = $('#videonote');
  if (note) note.textContent = !def ? '' : def.video ? ` ${def.name} takes video.` : ` ${def.name} takes no video: its looks keep the motion strip.`;
}

// The server's one AI engine (analyzer.js aiStatus engine): what runs, who listens, and what sharing saved.
function drawEngine() {
  const e = S.ai.engine, mine = Object.values(S.ai.cameras || {}); if (!e) return;
  const restarts = mine.reduce((n, c) => n + (c.restarts || 0) + (c.stuck || 0), 0), saved = e.joined + e.reused;
  $('#aiengine .more > span').textContent = `AI engine: runs on this server only, one worker per camera (${mine.length} here, ${e.workers} on the server), with or without a browser open. ${e.viewers} browser${e.viewers === 1 ? '' : 's'} connected now; every browser gets the same results and adds no AI calls.`
    + (saved ? ` ${saved} repeated request${saved === 1 ? ' was' : 's were'} answered from a shared result.` : '') + (restarts ? ` ${restarts} automatic recover${restarts === 1 ? 'y' : 'ies'} of a camera's AI worker.` : '') + cueLine(e.detector, mine) + checkLine(e.detector, mine) + trackLine(e.detector, mine) + plateLine(e.detector);
}
// The server's plate reader (server/detector.js plates, plateRuns, plateMs: for every site of the server): '' until a
// camera has read plates since the server started.
function plateLine(d) {
  if (!d || (d.plates === 'off' && !d.plateRuns)) return '';
  const state = d.plates === 'ready' ? 'running' : d.plates === 'downloading' ? 'downloading its models' : d.plates === 'off' ? 'stopped (no camera reads plates now)' : `not running (${d.plates})`;
  return ` License plate reader: ${state}; ${(d.plateRuns || 0).toLocaleString()} vehicle picture${d.plateRuns === 1 ? '' : 's'} read on the server since it started${d.plateRuns ? `, ${d.plateMs} ms each` : ''}, with no AI call.`;
}
// The looks on cues (server/analyzer.js stage 1d) on this site: on how many of its cameras the AI is asked only on a
// cue now, the motion events that began with no look there since the server started, and the scene pictures the server's picture
// model compared. '' when no camera is on motion.
function cueLine(d, mine) {
  const on = mine.filter(c => c.onMotion); if (!d || !on.length) return '';
  const cues = on.filter(c => c.onCues).length, spared = on.reduce((n, c) => n + (c.unlooked || 0), 0);
  return ` Looks on cues: on ${cues} of ${on.length} camera${on.length === 1 ? '' : 's'} on motion${cues < on.length ? ' (the others are looked at every interval of a movement: the setting, Person tracking off, or the server\'s detectors not running)' : ''}; ${spared.toLocaleString()} motion event${spared === 1 ? '' : 's'} began with no AI call since the server started (a look is made in one only when a cue asks)${d.sceneRuns ? `; ${d.sceneRuns} pictures compared by the picture model, ${d.sceneMs} ms each` : ''}.`;
}
// The person check (server/analyzer.js stage 1b) on this site: its detector, on how many cameras it decides, and the
// looks it skipped. '' when no camera has it (or the server is older than this page).
function checkLine(d, mine) {
  const cs = mine.map(c => c.check).filter(Boolean); if (!d || !cs.length) return '';
  const on = cs.filter(c => c.state === 'on').length, skipped = cs.reduce((n, c) => n + c.skipped, 0);
  return ` Person check: ${DETECTOR_STATES[d.status] || d.status}${d.status === 'ready' && d.avgMs ? ` (${d.avgMs} ms a picture)` : d.status === 'error' && d.error ? ` (${d.error})` : ''}; it decides on ${on} of ${cs.length} camera${cs.length === 1 ? '' : 's'}${on < cs.length ? ' and is still learning on the others' : ''}; ${skipped} look${skipped === 1 ? '' : 's'} with nobody in view skipped since the server started.`;
}
// The person tracker (server/analyzer.js stage 1c, people.js) on this site: on how many cameras it runs, the people
// it follows in view now and the items in their hands, the looks its cues asked for and the pictures it gave the
// detector. '' when it runs on none.
// The pose model (detector.js: d.pose, poses, poseMs): ready with its numbers, or why it is missing; then the goods
// detector (d.goods, and the hands pass: hands, handsMs) the same way.
const poseLine = d => (!d.pose || d.pose === 'off' ? '' : d.pose === 'ready' ? ` Pose model: ${d.poses || 0} people looked at for hand gestures on theft-rule cameras${d.poses ? `, ${d.poseMs} ms a picture` : ''}.` : ` The pose model is missing (${esc(d.pose)}), so no hand gestures are seen.`)
  + (!d.hands && (!d.goods || d.goods === 'off') ? '' : ` Goods detector: ${d.goods === 'ready' ? '' : `${d.goods === 'downloading' ? 'being downloaded' : `missing (${esc(d.goods || 'off')})`}, the person check looks in its place; `}${d.hands || 0} people's hands looked at enlarged for the merchandise in them${d.hands ? `, ${d.handsMs} ms a picture` : ''}.`);
function trackLine(d, mine) {
  const ps = mine.map(c => c.people).filter(Boolean); if (!d || !ps.length) return '';
  const now = ps.reduce((n, p) => n + p.now, 0), items = ps.reduce((n, p) => n + (p.items || 0), 0), cues = ps.reduce((n, p) => n + p.cues, 0);
  return ` Person tracking: on ${ps.length} camera${ps.length === 1 ? '' : 's'}, ${now} ${now === 1 ? 'person' : 'people'} in view now${items ? ` with ${items} item${items === 1 ? '' : 's'} in hand` : ''}; ${cues} look${cues === 1 ? '' : 's'} asked for (a long stay, a fall, a scuffle, a hand to the body after reaching out, an item out of sight) and ${d.tracked || 0} pictures checked for it since the server started (with the license plate watch's)${d.busy ? ` (${d.busy} left out while the detector was busy)` : ''}.${poseLine(d)}${foundLine(ps)}`;
}
// What the item tracker found on the theft-rule cameras since the server started (people.js itemCounts).
function foundLine(ps) {
  const f = ps.map(p => p.found).filter(Boolean); if (!f.length) return '';
  const sum = k => f.reduce((n, x) => n + (x[k] || 0), 0);
  return ` Items in hand: ${sum('goods')} goods found near people in its pictures, ${sum('inHand')} of them in a hand (${sum('shelf')} lying still there); ${sum('followed')} followed, ${sum('held')} held and drawn, ${sum('hidden')} gone out of sight, ${sum('basket')} laid into a store basket.`;
}

// The agents: the site's enabled alert rules (one agent each), and an agent's sub-agents: the site's cameras ticked in
// its rule, each named after its camera.
const agentRules = () => S.rules.filter(r => r.enabled);
const subCams = r => camsOfSite().filter(c => r.cameraIds?.includes(c.id));
// Live state of the agents from /status (analyzer.js aiStatus agents): each agent's, and each sub-agent's under its camera's name.
function drawAgents() {
  const list = agentRules(), n = list.reduce((k, r) => k + subCams(r).length, 0);
  $('#agcount').textContent = `${plural(list.length, 'agent')} · ${plural(n, 'sub-agent')}`;
  for (const r of list) {
    const st = S.ai.agents?.[r.id];
    const state = $('#agst-' + r.id), subs = $('#agsub-' + r.id);
    if (!state || !subs) continue; // a rule another console just enabled: its row comes with the page's next drawing
    state.innerHTML = agentState(st);
    const cams = subCams(r), working = cams.filter(c => st?.cameras?.[c.id]?.busy).length, failing = cams.filter(c => st?.cameras?.[c.id]?.lastError).length;
    // The closed section's heading: how many, and what is worth opening it for.
    $('#agsubn-' + r.id).innerHTML = `<b>${plural(cams.length, 'sub-agent')}</b>${working ? ` · ${working} working` : ''}${failing ? ` · <span style="color:var(--crit)">${failing} with an error</span>` : ''}`;
    subs.innerHTML = cams.map(c => subLine(c, st?.cameras?.[c.id])).join('') || '<span class="muted">No camera ticked: tick cameras in the rule to give it sub-agents.</span>';
  }
}
// An agent's state: resting after a rate limit, outside its rule's hours, its sub-agents' looks added up.
const agentState = st => !st ? '' : [
  st.resting && '<span class="pill warning">Resting: rate limit</span>', st.active === false && '<span class="pill">Outside its hours</span>',
  st.runs && `${plural(st.runs, 'look')}${st.avgMs ? ` · ~${(st.avgMs / 1000).toFixed(1)} s each` : ''}${st.matches ? ` · ${plural(st.matches, 'match', 'matches')}` : ''}`, st.busy && `${st.busy} working`
].filter(Boolean).join(' ');
// One sub-agent: its camera's name, then what it did since the server started, or why it does nothing.
const subLine = (c, s) => `<div class="agsub"><b>${esc(c.name)}</b> ${c.enabled === false ? '<span class="muted">Camera off</span>'
  : !s || (!s.runs && !s.errors && !s.busy) ? '<span class="muted">Waiting for a look</span>'
  : [s.busy && 'working', s.runs && plural(s.runs, 'look'), s.matches && plural(s.matches, 'match', 'matches'), s.lastAt && 'last ' + ago(s.lastAt)].filter(Boolean).join(' · ')}${s?.lastError ? `<div style="color:var(--crit)" title="${esc(s.lastError)}">${esc(s.lastError.slice(0, 90))}</div>` : ''}</div>`;

// A camera's interval and the monitoring mode as the form shows them now (unsaved).
const camInterval = (f, c) => aiInterval(c, { cameraIntervals: !!f.cameraIntervals.value, defaultIntervalSec: f.defaultIntervalSec.value });
const onMotion = f => f.monMode.value === 'motion';
// The most calls a day of the cameras in enabled alert rules, as the form shows them now: a look's calls are one per
// model their agents ask (agents on the same model share it: analyzer.js callGroups).
function drawCost(f) {
  const aiCams = camsOfSite().filter(aiWatched), def = f.model.value;
  const perLook = c => new Set(agentRules().filter(r => r.cameraIds?.includes(c.id)).map(r => f[`models_${r.id}`]?.value || def)).size || 1;
  const calls = aiCams.reduce((n, c) => n + Math.floor(86400 / camInterval(f, c)) * perLook(c), 0), more = aiCams.filter(c => perLook(c) > 1);
  $('#agcost').innerHTML = `<div class="note info"><b>Cost estimate:</b> ${plural(aiCams.length, 'camera')} in enabled alert rules (any other camera makes no AI call). ${onMotion(f) ? 'Worst case (constant motion) that is up to' : 'Continuous monitoring makes'} <b>${calls.toLocaleString()}</b> calls a day${onMotion(f) ? (+f.heartbeatSec.value > 0 ? '; a still camera costs one call per heartbeat' : '; a still camera costs nothing') : ', moving or not'}.${onMotion(f) && f.lookMode.value === 'cues' && f.personTrack.checked ? ' With <i>The AI looks: On cues</i> far fewer are made: only the looks a cue asks for, at most one every 8 seconds a camera.' : ''} A camera's sub-agents go through one call a look while their agents ask the same model, so more rules on a camera cost no more calls${more.length ? `; ${more.map(c => esc(c.name)).join(', ')} make${more.length === 1 ? 's' : ''} one call a look per model ${more.length === 1 ? 'its' : 'their'} agents ask` : ''}. ${S.me.admin ? 'Real spend is under <b>AI usage</b> below.' : ''}</div>`;
}

// The agents' model fields only fill the form: Save applies them.
const agForm = () => $('form[data-form="set-ai"]');
// Redraws status and cost through the form's input listener (ai()).
const agChanged = msg => { agForm().elements[0].dispatchEvent(new Event('input', { bubbles: true })); toast(msg + ' Save to apply.'); };
// Dialog that gives a model ('' = Default) to the agents ticked in it, every one ticked to start (but the one copied
// from). Used by Copy to… and by a new default vision model.
function modelDialog({ title, value, label, exclude = '', apply = 'Copy model', cancel = 'Cancel' }) {
  const f = agForm(), others = agentRules().filter(r => r.id !== exclude && f[`models_${r.id}`]);
  if (!others.length) { if (exclude) toast('There is no other agent'); return; }
  modal(title, `<div class="stack"><p style="margin:0">Model: <b>${esc(label)}</b></p>
    <div class="row"><button type="button" class="btn sm" data-act="agc-pick" data-v="all">All</button><button type="button" class="btn sm" data-act="agc-pick" data-v="none">None</button></div>
    <div class="agcamlist" id="agclist" style="max-height:320px">${others.map(r => `<label class="ck small"><input type="checkbox" value="${r.id}" checked> <b>${esc(r.name)}</b> <span class="muted">· now ${esc(f[`models_${r.id}`].selectedOptions[0]?.textContent || '')}</span></label>`).join('')}</div>
    <div class="row"><button type="button" class="btn primary" data-act="agc-apply" data-value="${esc(value)}">${apply}</button><button type="button" class="btn ghost" data-act="modal-x">${cancel}</button></div></div>`);
}
onAct('ag-copy', t => { const sel = agForm()[`models_${t.dataset.id}`]; modelDialog({ title: 'Copy model to other agents', value: sel.value, label: sel.selectedOptions[0]?.textContent || 'Default', exclude: t.dataset.id }); });
// A new default vision model: the agents' Default entries now name it, and the dialog offers it to every agent.
onChange('default-model', t => {
  if (models) fillAgentModels();
  modelDialog({ title: 'Use the new default model for the agents?', value: '', label: t.selectedOptions[0]?.textContent || t.value, apply: 'Use it for the ticked agents', cancel: 'Keep agents as they are' });
});
onAct('agc-pick', t => document.querySelectorAll('#agclist input').forEach(x => { x.checked = t.dataset.v === 'all'; }));
onAct('agc-apply', t => {
  const f = agForm(), model = t.dataset.value;
  const ids = [...document.querySelectorAll('#agclist input:checked')].map(x => x.value);
  if (!ids.length) return toast('Tick at least one agent');
  for (const id of ids) {
    const sel = f[`models_${id}`];
    if (![...sel.options].some(o => o.value === model)) sel.innerHTML = agentModelOptions(model);
    sel.value = model;
  }
  closeModal(); agChanged(`Model set on ${plural(ids.length, 'agent')}.`);
});
const tokens = n => n ? n.toLocaleString() : '—';
// Whether a model sees pictures, only as its provider said it (server: providers.js providerModels, openrouter.js
// checkPictures): vision, no pictures, or nothing yet; and what the picture check was answered, when it says more.
// video: an OpenRouter model whose list entry says it takes video (the look's video goes only to those).
const sees = m => (m.vision ? ' <span class="pill accent">vision</span>' : m.vision === false ? ' <span class="pill">no pictures</span>' : m.checkError ? '' : ' <span class="pill">not checked</span>') + (m.video ? ' <span class="pill">video</span>' : '');
const checkNote = m => !m.checkError ? '' : m.vision === false ? `<br><span class="muted small">${esc(m.checkError)}</span>`
  : `<br><span class="small" style="color:var(--crit)">Check failed: ${esc(m.checkError)}</span>`;
// The model browser: the site's models, filtered by words, vision and provider ('' = every provider that has a key),
// in the providers' order or by price (MODEL_ORDERS). It reads its own fields; before they exist: no filter, vision only.
// Vision only: the models whose provider said they see pictures, and no others.
// A model's price to sort by: input first (a look is mostly its pictures), then output, then a price per call. A
// model with no price to compare (your plan with the provider, a router's) comes last in either order.
const priceKey = m => m.priced === false || m.promptPrice < 0 || m.completionPrice < 0 ? null : [m.promptPrice || 0, m.completionPrice || 0, m.requestPrice || 0];
const byPrice = dir => (x, y) => { const a = priceKey(x), b = priceKey(y); return !a || !b ? !a - !b : dir * (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]); };
const MODEL_ORDERS = [['', 'Order: as the providers list them'], ['cheap', 'Cheapest first'], ['dear', 'Most expensive first']];
function fillModels() {
  const filter = $('#mfilter')?.value || '', visionOnly = $('#mvision')?.checked ?? true, order = $('#mprice')?.value || '';
  let prov = $('#mprov')?.value || '';
  const provs = Object.keys(S.aiProviders).filter(p => models.some(m => (m.provider || 'openrouter') === p));
  if (!provs.includes(prov)) prov = '';
  const list = models.filter(m => (!visionOnly || m.vision === true) && (!prov || (m.provider || 'openrouter') === prov) && (!filter || (m.id + ' ' + m.name + ' ' + providerName(m)).toLowerCase().includes(filter.toLowerCase())));
  if (order) list.sort(byPrice(order === 'cheap' ? 1 : -1));
  // The providers shown with models no answer has placed yet: their list does not say which see pictures.
  const unchecked = (prov ? [prov] : provs).map(p => [p, models.filter(m => (m.provider || 'openrouter') === p && m.vision == null)]).filter(([, ms]) => ms.length);
  $('#mbrowse').innerHTML = `<div class="row" style="margin-bottom:8px"><input id="mfilter" placeholder="Filter models (gemini, gpt, claude, qwen, anthropic…)" value="${esc(filter)}" style="flex:1;min-width:180px" data-chg="models-filter"><select id="mprov" data-chg="models-filter"><option value="">All providers set up (${provs.length})</option>${provs.map(p => `<option value="${p}" ${p === prov ? 'selected' : ''}>${esc(providerName({ provider: p }))}</option>`).join('')}</select><select id="mprice" data-chg="models-filter" aria-label="Order of the models">${MODEL_ORDERS.map(([v, t]) => `<option value="${v}" ${v === order ? 'selected' : ''}>${t}</option>`).join('')}</select><label class="ck"><input type="checkbox" id="mvision" ${visionOnly ? 'checked' : ''} data-chg="models-filter"> Vision only</label><span class="muted small">${list.length} models</span></div>
  ${modelsFailed.map(x => `<div class="note err small" style="margin-bottom:8px"><b>${esc(x.provider)}: its models could not be read</b> (${esc(x.error)}), so none of them are listed. Check its key with <b>Test</b> under AI providers, then <b>Browse models</b> again.</div>`).join('')}
  ${unchecked.map(([p, ms]) => {
    const failed = ms.filter(m => m.checkError).length, fresh = ms.length - failed, name = esc(providerName({ provider: p }));
    return `<div class="note info small" style="margin-bottom:8px"><b>${name}'s model list does not say which of its models see pictures.</b> ${fresh ? `${fresh} ${fresh === 1 ? 'is' : 'are'} not checked yet` : ''}${failed ? `${fresh ? ' and ' : ''}${failed} could not be checked (the reason is under each)` : ''}, so <b>Vision only</b> leaves ${ms.length === 1 ? 'it' : 'them'} out. <button type="button" class="btn sm" data-act="models-check" data-p="${p}">${fresh ? 'Check them with its key' : 'Check them again'}</button> <span id="mcheck-${p}" class="muted"></span><br>The check sends each model one small red picture through ${name}'s key and asks its colour: the model that names it sees pictures. One short call per model, counted in AI usage like any other.</div>`;
  }).join('')}
  ${models.length || modelsFailed.length ? '' : '<div class="note info small" style="margin-bottom:8px">No provider has an API key here yet. Add one under AI providers above and save: its models are then listed here.</div>'}
  <div class="tablewrap" style="max-height:300px;overflow:auto;border:1px solid var(--line);border-radius:10px"><table><thead><tr><th>Model</th><th>Input / output per 1M tokens</th><th>Context</th><th>Max reply</th><th></th></tr></thead><tbody>${list.slice(0, 300).map(m => `<tr><td><b>${esc(m.name)}</b> <span class="pill">${esc(providerName(m))}</span><br><span class="mono muted small">${esc(m.id)}</span>${sees(m)}${checkNote(m)}</td><td class="mono small">${modelPrice(m)}${m.listPrice ? '<br><span class="muted">list price</span>' : ''}</td><td class="mono small">${tokens(m.context)}</td><td class="mono small">${tokens(m.maxOutput)}</td><td style="white-space:nowrap">${m.vision ? `<button type="button" class="btn sm" data-act="model-use" data-v="${esc(m.id)}">Use as default</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
}
onAct('models-load', async t => busy(t, async () => { await loadModels(true); fillModels(); fillAgentModels(); }));
// The picture check of one provider's models (server: openrouter.js checkPictures), a few models a call until none
// is left, the count shown as it goes; then the lists show the answers.
onAct('models-check', async t => busy(t, async () => {
  const p = t.dataset.p, n = { checked: 0, vision: 0, noPictures: 0, failed: 0 };
  for (let r = { left: 1 }, since = 0; r.left;) {
    r = await api('/openrouter/models/check', { body: { provider: p, since } });
    since = r.since; for (const k in n) n[k] += r[k];
    const out = $('#mcheck-' + p); if (out) out.textContent = `${n.checked} checked, ${r.left} to go…`;
    if (!r.checked) break;
  }
  await loadModels(); fillModels(); fillAgentModels();
  toast(`${providerName({ provider: p })}: ${n.checked} model${n.checked === 1 ? '' : 's'} checked. ${n.vision} ${n.vision === 1 ? 'sees' : 'see'} pictures, ${n.noPictures} ${n.noPictures === 1 ? 'does' : 'do'} not${n.failed ? `, ${n.failed} could not be checked` : ''}.`, n.failed ? 'plain' : undefined);
}));
onChange('models-filter', fillModels);
document.addEventListener('input', e => { if (e.target.id === 'mfilter' && models) { const pos = e.target.selectionStart; fillModels(); const f = $('#mfilter'); f.focus(); f.setSelectionRange(pos, pos); } });
onAct('model-use', t => {
  const f = $('form[data-form="set-ai"]'); f.model.value = t.dataset.v;
  f.model.dispatchEvent(new Event('change', { bubbles: true })); // asks about the agents
});
// Test a provider's key from the form (saved or not): the server lists its models with it.
onAct('pv-test', async t => {
  const f = t.form, p = t.dataset.p, out = $('#pvtest-' + p);
  await busy(t, async () => {
    const r = await api(`/ai/providers/${p}/test`, { body: { apiKey: f[`pv_${p}_apiKey`]?.value, baseUrl: f.pv_openai_baseUrl?.value } });
    out.innerHTML = r.ok ? `<div class="note info small">✓ Works: ${r.models} models${r.vision == null ? ' (its list does not say which see pictures: once saved, <b>Browse models</b> can check them with the key)' : `, ${r.vision} can see images`}. Save to add them to the model lists.</div>` : `<div class="note err small">${esc(r.error)}</div>`;
  });
});
onAct('or-test', async t => {
  const f = t.form, out = $('#ortest');
  await busy(t, async () => {
    const r = await api('/openrouter/test', { body: { apiKey: f.pv_openrouter_apiKey.value, model: f.model.value } });
    out.innerHTML = r.ok ? `<div class="note info">✓ ${r.key ? 'Key works' : 'Model works'}${r.key?.label ? ` (${esc(r.key.label)})` : ''}. Model <span class="mono">${esc(r.model)}</span> replied “${esc(String(r.reply).trim().slice(0, 40))}”.${r.key?.limit != null ? ` Credit limit $${r.key.limit}, used $${Number(r.key.usage || 0).toFixed(2)}.` : r.key?.usage != null ? ` Used $${Number(r.key.usage).toFixed(2)}.` : ''}</div>` : `<div class="note err">${esc(r.error)}</div>`;
  });
});
onForm('set-ai', async (fd, f) => {
  const b = Object.fromEntries(fd);
  const r = await saveSettings({
    providers: Object.fromEntries(Object.keys(S.aiProviders).filter(p => p !== 'openrouter').map(p => [p, { apiKey: b[`pv_${p}_apiKey`] ?? '', ...(p === 'openai' ? { baseUrl: b.pv_openai_baseUrl, label: b.pv_openai_label } : {}) }])),
    openrouter: { apiKey: b.pv_openrouter_apiKey, model: b.model.trim(), maxTokens: b.maxTokens, temperature: b.temperature, referer: b.referer, thinking: fd.get('thinking') === 'on', thinkingTokens: b.thinkingTokens, jsonMode: fd.get('jsonMode') === 'on' },
    analysis: { motionGate: fd.get('monMode') === 'motion', cameraIntervals: !!b.cameraIntervals, plateZoom: fd.get('plateZoom') === 'on', cashZoom: fd.get('cashZoom') === 'on', motionStrip: fd.get('motionStrip') === 'on', lookVideo: fd.get('lookVideo') === 'on', trackReview: fd.get('trackReview') === 'on', sharpPose: fd.get('sharpPose') === 'on', cashWatch: fd.get('cashWatch') === 'on', lookMarks: fd.get('lookMarks') === 'on', personCheck: fd.get('personCheck') === 'on', personTrack: fd.get('personTrack') === 'on', lookMode: b.lookMode, shadowModel: b.shadowModel || '', defaultIntervalSec: b.defaultIntervalSec, frameWidth: b.frameWidth, retentionDays: b.retentionDays, motionThreshold: b.motionThreshold, motionSensitivity: b.motionSensitivity, heartbeatSec: +b.heartbeatSec || 0 },
    // Each agent's model, by its rule's id ('' = Default); a rule that is off keeps the one it had (server: api.js).
    agents: { models: Object.fromEntries(agentRules().filter(r => fd.has('models_' + r.id)).map(r => [r.id, fd.get('models_' + r.id) || ''])) }
  });
  // A key that was added, changed or removed changes the model lists: the page reads them again (the server's copy was dropped with the save).
  models = null;
  savedToast('AI settings saved.', r.notes, f, appliedText(r.applied)); drawShell(); window.dispatchEvent(new Event('hashchange'));
});

// ---------- AI usage ----------
// Only what the providers report (server: GET /api/ai/usage); nothing here is estimated. The account part is read
// live from OpenRouter with the site's key. The calls are the site's own, as counted from every provider reply per
// day (a New York day), camera and model: the filters and the grouping only choose which of those rows are added up. The card is
// the administrators' only, like every AI usage figure (server: api.js siteTotals).
let usage = null; // the last answer: { at, key, keyError, rows, allTime }
const ANY = '*', NONE = '-'; // filter values: everything; calls without a camera, or counted without their model
const uf = { from: '', to: '', model: ANY, cam: ANY, prov: ANY, group: 'day' };
const isNum = v => typeof v === 'number';
const count = n => Number(n || 0).toLocaleString();
// The direct provider a row's model belongs to ("google:…"), none for an OpenRouter model.
const directOf = r => { const p = r.model == null ? 'openrouter' : modelProvider(r.model); return p === 'openrouter' ? undefined : p; };
const rowProvider = r => r.model == null ? '' : providerName({ provider: directOf(r) });
// Direct providers send no cost with their replies: such calls have none to show.
const noCost = r => !!directOf(r) && !r.cost;
const camCell = id => id ? esc(camOf(id)?.name || 'Deleted camera') : '<span class="muted">No camera (search, reports, Ask AI)</span>';
const modelCell = m => m == null ? '<span class="muted">Not recorded (counted by an earlier version)</span>' : `<span class="mono">${esc(m)}</span>`;
const USAGE_COLS = { day: ['Day', r => r.day], camId: ['Camera', r => camCell(r.camId)], model: ['Model', r => modelCell(r.model) + (r.model == null ? '' : ` <span class="pill">${esc(rowProvider(r))}</span>`)] };
const USAGE_GROUPS = [['day', 'Day'], ['model', 'Model'], ['camId', 'Camera'], ['day,model', 'Day and model'], ['day,camId,model', 'Day, camera and model']];
const USAGE_SUMS = ['calls', 'errors', 'promptTokens', 'completionTokens', 'reasoningTokens', 'cachedTokens', 'tokens', 'cost'];
const USAGE_MAX_ROWS = 500;

// The card keeps itself current: while it is on screen it is read again every USAGE_LIVE_MS, and at once when the
// page comes back on screen (a hidden tab asks for nothing). live: such a read. While someone is using a filter
// (focus inside the card) it redraws the figures only, not the filter fields; when it fails, the last figures stay
// and say so.
const USAGE_LIVE_MS = 15000;
let usageLoading = ''; // the site whose usage is being read
async function loadUsage(live = false) {
  const site = S.site; if (usageLoading === site) return; usageLoading = site;
  try {
    const u = await api('/ai/usage'); if (site !== S.site) return;
    usage = u;
    if (live && $('#usageacct') && $('#usagebody').contains(document.activeElement)) { $('#usageacct').innerHTML = usageAccount(usage); drawUsageRows(); }
    else drawUsage();
    const at = $('#usageat'); if (at) at.textContent = `Live · updated ${fmtT(u.at)}`;
  } catch (e) {
    const at = $('#usageat');
    if (live && usage) { if (at) at.textContent = `Not updated since ${fmtT(usage.at)}: ${e.message}`; return; }
    const el = $('#usagebody'); if (el) el.innerHTML = `<div class="note err">The usage could not be read: ${esc(e.message)}</div>`;
  } finally { if (usageLoading === site) usageLoading = ''; }
}
const liveUsage = () => { if (!document.hidden && $('#usagebody')) loadUsage(true); };
setInterval(liveUsage, USAGE_LIVE_MS); onWake(liveUsage);

// The OpenRouter account as GET /key reports it for the site's key. A field OpenRouter did not send is left out.
function usageAccount({ key: k, keyError, at }) {
  if (keyError) return `<div class="note err"><b>OpenRouter did not report on this site's key:</b> ${esc(keyError)}</div>`;
  if (!k) return `<div class="note info">This site has no OpenRouter key, so there is no OpenRouter account to read. Google, Anthropic and OpenAI-compatible servers report no spend or limits for an API key; the calls and tokens they reported are in the table below.</div>`;
  const fr = k.free_model_daily_requests, b = k.effective_budget, when = t => fmt(Date.parse(t));
  // OpenRouter counts UTC days, weeks from Monday and months: each is said here as where it starts in New York time.
  const since = unit => `since ${fmtWD(utcStart(unit, at))}, ${fmtHMZ(utcStart(unit, at))}`, nextDay = fmtHMZ(utcStart('day', at) + 864e5);
  const tiles = [
    isNum(k.usage_daily) && kpi('Spent today', money(k.usage_daily), `OpenRouter's day, ${since('day')}`),
    isNum(k.usage_weekly) && kpi('Spent this week', money(k.usage_weekly), since('week')),
    isNum(k.usage_monthly) && kpi('Spent this month', money(k.usage_monthly), since('month')),
    isNum(k.usage) && kpi('Spent, all time', money(k.usage), 'by this key'),
    isNum(k.limit) ? kpi('Credit limit of the key', money(k.limit), `${isNum(k.limit_remaining) ? money(k.limit_remaining) + ' left, ' : ''}${k.limit_reset ? `resets ${esc(k.limit_reset)} at ${nextDay}` : 'never resets'}`)
      : k.limit === null && kpi('Credit limit of the key', 'None', 'the key has no limit of its own'),
    fr && isNum(fr.used) && isNum(fr.limit) && kpi('Free-model requests today', `${count(fr.used)} / ${count(fr.limit)}`, isNum(fr.remaining) ? `${count(fr.remaining)} left until ${nextDay}` : ''),
    isNum(k.byok_usage) && k.byok_usage > 0 && kpi('Through your own provider keys', money(k.byok_usage), 'all time (BYOK)')
  ].filter(Boolean).join('');
  const facts = [
    k.is_free_tier === true ? 'Free tier: no credits bought yet' : k.is_free_tier === false ? 'Credits have been bought on this account' : '',
    k.expires_at ? `the key expires ${when(k.expires_at)}` : '',
    b && isNum(b.remaining_usd) ? `the limit that blocks requests first: ${esc(b.scope)}, ${money(b.remaining_usd)} of ${money(b.limit_usd)} left${b.resets_at ? `, resets ${when(b.resets_at)}` : ''}` : ''
  ].filter(Boolean).join(' · ');
  const budgets = (k.budgets || []).length ? `<div class="tablewrap"><table><thead><tr><th>Budget</th><th>Limit</th><th>Spent</th><th>Left</th><th>Resets</th></tr></thead><tbody>${k.budgets.map(x =>
    `<tr><td>${esc(x.scope)}</td><td class="mono small">${money(x.limit_usd)}</td><td class="mono small">${money(x.spend_usd)}</td><td class="mono small">${money(x.remaining_usd)}</td><td class="small">${x.resets_at ? `${when(x.resets_at)}${x.reset_interval ? ` (${esc(x.reset_interval)})` : ''}` : 'never'}</td></tr>`).join('')}</tbody></table></div>` : '';
  return `<div class="muted small"><b>OpenRouter account</b>, read from OpenRouter with this site's key${k.label ? ` <span class="mono">${esc(k.label)}</span>` : ''} at ${fmt(at)}. This is what OpenRouter charged the key, for everything that uses it (every site and app with the same key).</div>
    <div class="kpis" style="margin:0">${tiles}</div>
    ${facts ? `<div class="muted small">${facts}</div>` : ''}${budgets}
    <div class="muted small">OpenRouter gives an API key neither the account's credit balance nor its list of calls per model: both need a management key. The models, tokens and calls below are this site's own, as each reply reported them.</div>`;
}

function drawUsage() {
  const el = $('#usagebody'); if (!el || !usage) return;
  const rows = usage.rows, uniq = fn => [...new Set(rows.map(fn))].sort(), days = uniq(r => r.day), a = usage.allTime;
  const opts = list => list.map(([v, t]) => `<option value="${esc(v)}">${t}</option>`).join('');
  const select = (k, label, list) => `<label class="f">${label}<select data-uf="${k}" data-chg="usage-filter">${opts(list)}</select></label>`;
  // An empty day filter means every day kept: it shows the first or the last of them.
  const day = (k, label, empty) => dateField(label, `data-uf="${k}" data-chg="usage-filter" min="${days[0]}" max="${days.at(-1)}"`, uf[k], fmtDayLong(empty));
  const open = $('#usagecalls')?.open; // a redraw (the live read, a cleared filter) leaves the section as the reader has it
  el.innerHTML = `<div id="usageacct" class="stack">${usageAccount(usage)}</div>
    <details class="fold" id="usagecalls" ${open ? 'open' : ''}><summary><h3>This site's AI calls</h3> <span class="muted small">${rows.length ? `${count(a.calls)} calls, ${money(a.cost)} since this site's counters began` : 'None counted yet'}</span></summary><div class="stack">
    ${!rows.length ? '<div class="note info">No AI call has been counted for this site yet.</div>' : `<div class="formgrid">${day('from', 'From', days[0])}${day('to', 'To', days.at(-1))}
      ${select('model', 'Model', [[ANY, 'All models'], ...uniq(r => r.model ?? NONE).map(m => [m, m === NONE ? 'Not recorded (earlier version)' : esc(m)])])}
      ${select('cam', 'Camera', [[ANY, 'All cameras and other calls'], ...uniq(r => r.camId || NONE).map(c => [c, c === NONE ? 'No camera (search, reports, Ask AI)' : esc(camOf(c)?.name || 'Deleted camera')])])}
      ${select('prov', 'Provider', [[ANY, 'All providers'], ...uniq(rowProvider).filter(Boolean).map(p => [p, esc(p)])])}
      ${select('group', 'One row per', USAGE_GROUPS)}${quickDays(uf.from, uf.to, days[0], days.at(-1))}</div>
    <div class="row"><button type="button" class="btn sm ghost" data-act="usage-clear">Clear filters</button></div>
    <div id="usageres"></div>
    <div class="muted small">Counted on this server from the usage every provider sends with its reply, kept for 60 days (${days[0]} to ${days.at(-1)}); a day is a New York day, midnight to midnight (OpenRouter's own figures above count its days from midnight UTC, which is ${fmtHMZ(utcStart('day', usage.at))} here). Since this site's counters began: ${count(a.calls)} calls, ${count(a.errors)} failed, ${count(a.promptTokens)} input and ${count(a.completionTokens)} output tokens, ${money(a.cost)}. A failed call reports no tokens and no cost. Cost is what OpenRouter charged for the call; providers called with their own key send none.</div>`}</div></details>`;
  // The filters as they were (a refresh keeps them); one that names something no longer in the list shows everything.
  for (const i of el.querySelectorAll('[data-uf]')) { i.value = uf[i.dataset.uf]; if (i.selectedIndex < 0) i.value = ANY; }
  drawUsageRows();
}

function drawUsageRows() {
  const box = $('#usageres'); if (!box) return;
  for (const i of document.querySelectorAll('[data-uf]')) uf[i.dataset.uf] = i.value;
  const list = usage.rows.filter(r => (!uf.from || r.day >= uf.from) && (!uf.to || r.day <= uf.to) && (uf.model === ANY || (r.model ?? NONE) === uf.model)
    && (uf.cam === ANY || (r.camId || NONE) === uf.cam) && (uf.prov === ANY || rowProvider(r) === uf.prov));
  // known: calls whose model and token kinds were recorded; unpriced: calls a provider sent no cost for.
  const blank = () => ({ ...Object.fromEntries(USAGE_SUMS.map(k => [k, 0])), known: 0, unpriced: 0 });
  const add = (g, r) => { for (const k of USAGE_SUMS) g[k] += r[k] || 0; if (r.model != null) g.known += r.calls; if (noCost(r)) g.unpriced += r.calls; };
  const fields = uf.group.split(','), groups = new Map(), total = blank();
  for (const r of list) {
    const key = fields.map(f => r[f] ?? '').join('\n');
    if (!groups.has(key)) groups.set(key, { ...blank(), row: r });
    add(groups.get(key), r); add(total, r);
  }
  const sorted = [...groups.values()].sort((x, y) => (fields[0] === 'day' ? y.row.day.localeCompare(x.row.day) : 0) || y.calls - x.calls);
  const cost = g => g.calls && g.unpriced === g.calls ? '<span class="muted">not reported</span>' : money(g.cost) + (g.unpriced ? ` <span class="muted small">+ ${count(g.unpriced)} calls with no cost reported</span>` : '');
  const cells = g => [count(g.calls), g.errors ? `<span style="color:var(--crit)">${count(g.errors)}</span>` : '0',
    ...(g.known ? [g.promptTokens, g.completionTokens, g.reasoningTokens, g.cachedTokens].map(count) : ['—', '—', '—', '—']), count(g.tokens), cost(g)].map(c => `<td class="mono small">${c}</td>`).join('');
  const old = total.calls - total.known;
  box.innerHTML = `<div class="kpis" style="margin:12px 0">${kpi('AI calls', count(total.calls), `${count(total.errors)} failed`)}
      ${kpi('Tokens', count(total.tokens), total.known ? `${count(total.promptTokens)} input, ${count(total.completionTokens)} output` : '')}
      ${kpi('Cost', total.calls && total.unpriced === total.calls ? 'Not reported' : money(total.cost), total.unpriced ? `${count(total.unpriced)} calls with no cost reported` : 'as charged by OpenRouter')}</div>
    ${!list.length ? '<div class="note info">No call matches these filters.</div>' : `<div class="tablewrap" style="max-height:420px;overflow:auto;border:1px solid var(--line);border-radius:10px"><table><thead><tr>${fields.map(f => `<th>${USAGE_COLS[f][0]}</th>`).join('')}<th>Calls</th><th>Failed</th><th>Input tokens</th><th>Output tokens</th><th>of which thinking</th><th>Cached input</th><th>All tokens</th><th>Cost</th></tr></thead>
      <tbody>${sorted.slice(0, USAGE_MAX_ROWS).map(g => `<tr>${fields.map(f => `<td>${USAGE_COLS[f][1](g.row)}</td>`).join('')}${cells(g)}</tr>`).join('')}
      <tr style="font-weight:600"><td colspan="${fields.length}">Total of ${count(sorted.length)} row${sorted.length === 1 ? '' : 's'}</td>${cells(total)}</tr></tbody></table></div>
    ${sorted.length > USAGE_MAX_ROWS ? `<div class="muted small">The first ${USAGE_MAX_ROWS} rows are listed; the total covers all ${count(sorted.length)}. Narrow the filters to see the rest.</div>` : ''}
    ${old > 0 ? `<div class="muted small">${count(old)} of these calls were counted by an earlier version, without their model or the kind of token: they are in Calls, Failed, All tokens and Cost only.</div>` : ''}`}`;
}
onChange('usage-filter', drawUsageRows);
onAct('usage-refresh', t => busy(t, loadUsage));
onAct('usage-clear', () => { Object.assign(uf, { from: '', to: '', model: ANY, cam: ANY, prov: ANY }); drawUsage(); });

// ---------- notifications ----------
function notifications(el) {
  const n = S.settings.notifications;
  el.innerHTML = `${siteNote('Notification settings')}<form data-form="set-notif" class="stack"><section class="card stack">
    <div class="row"><b style="flex:1;font-weight:550">Browser notifications <span class="muted small">(desktop pop-ups while this tab is in the background)</span></b><button type="button" class="btn sm" data-act="notif-perm">${permLabel()}</button><label class="sw"><input type="checkbox" name="browser" ${n.browser ? 'checked' : ''} aria-label="Browser notifications"><span></span></label></div>
    <label class="f">Send alerts at or above<select name="minSeverity">${['info', 'warning', 'critical'].map(s => `<option ${n.minSeverity === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
    <label class="f">Webhook URL <small>JSON POST for every alert (Slack/Discord bridges, Home Assistant, n8n, Zapier…)</small><input name="webhookUrl" type="url" value="${esc(n.webhookUrl)}" placeholder="https://example.com/hooks/cameras"></label>
    <div class="formgrid"><label class="f">Telegram bot token <small>from @BotFather</small><input type="password" name="telegramToken" value="${esc(n.telegramToken)}" autocomplete="off"></label><label class="f">Telegram chat ID<input name="telegramChatId" value="${esc(n.telegramChatId)}"></label></div>
    <small class="muted">Telegram alerts include the snapshot. Every alert also plays a sound in this app at full volume (a rising chime; critical alerts first play an urgent high-low call three times), even with the tab in the background; click anywhere on the page once after opening it so the browser allows sound. The PC's own volume still applies.</small>
    <div class="row"><button class="btn primary">Save</button><button type="button" class="btn" data-act="notif-test">Send test alert</button></div></section></form>`;
}
// The browser asks for permission only once: after "Block" (or closing its prompt several times), a page can no
// longer ask, and only the user can undo it in the browser's site settings. So a blocked click says how.
const permLabel = () => !('Notification' in window) ? 'Not supported'
  : { granted: 'Allowed in this browser', denied: 'Blocked in this browser' }[Notification.permission] || 'Allow in this browser';
const UNBLOCK = 'Notifications are blocked for this site, and the browser does not let a page ask again. To allow them: click the icon left of the address (lock or settings), set Notifications to Allow, then reload this page.';
onAct('notif-perm', async t => {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'denied') return toast(UNBLOCK, 'error');
  await Notification.requestPermission(); t.textContent = permLabel();
  if (Notification.permission === 'denied') toast(UNBLOCK, 'error');
});
// The test goes to the saved channels (save first) and says what each one answered.
onAct('notif-test', async t => busy(t, async () => {
  const { results = [] } = await api('/notifications/test', { body: {} }), failed = results.filter(r => !r.ok);
  toast(!results.length ? 'Test alert shown in this app. No webhook or Telegram is saved for this site, so nothing was sent out.'
    : results.map(r => `${r.channel === 'webhook' ? 'Webhook' : 'Telegram'}: ${r.ok ? 'delivered' : `failed (${r.error})`}.`).join(' '), failed.length ? 'error' : 'plain', 10000);
}));
onForm('set-notif', async (fd, f) => {
  const r = await saveSettings({ notifications: { browser: fd.get('browser') === 'on', minSeverity: fd.get('minSeverity'), webhookUrl: fd.get('webhookUrl'), telegramToken: fd.get('telegramToken'), telegramChatId: fd.get('telegramChatId') } });
  savedToast('Notification settings saved.', r.notes, f);
});

// ---------- POS (cash registers) ----------
// The store's POS system sends its transactions to the server (server/pos.js); each register is matched to the
// cameras that see it. The token is shown whole once, when it is made (the save's answer), and masked after that.
const POS_OFF = ['sale', 'other']; // types that are never offered as exceptions
// A row of a settings table (table.rowtable: POS registers, shifts): its cells, made with the row's id (the stored one, or a new one
// for a row added here, which the server keeps: api.js rowIds), and a Remove button. rowsOf reads the rows back.
function tableRow(r, cells) {
  const id = r.id || 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  return `<tr data-row="${id}">${cells(id).map(c => `<td>${c}</td>`).join('')}<td><button type="button" class="iconbtn sm" data-act="row-del" aria-label="Remove">${ic('trash', 'sm')}</button></td></tr>`;
}
onAct('row-del', t => t.closest('tr').remove());
// The rows of a settings table: { id, ...fields } from the inputs named "<row id>_<field>".
const rowsOf = (f, fields) => [...f.querySelectorAll('tr[data-row]')].map(tr => Object.fromEntries([['id', tr.dataset.row], ...fields.map(k => [k, String(f.elements[`${tr.dataset.row}_${k}`]?.value || '').trim()])]));
const regRow = (r = {}) => tableRow(r, id => [`<input name="${id}_name" value="${esc(r.name || '')}" maxlength="40" size="6" placeholder="1" aria-label="Register name" required>`, `<select name="${id}_camId" aria-label="Camera that sees it">${camOptions(r.camId)}</select>`]);
function posSection(el) {
  const p = S.settings.pos, url = `${location.origin}/api/pos/transactions`;
  el.innerHTML = `${siteNote('POS settings')}<form data-form="set-pos" class="stack"><section class="card stack">
    <div class="row"><b style="flex:1;font-weight:550">Take this site's POS transactions</b><label class="sw"><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''} aria-label="POS feed"><span></span></label></div>
    <p class="muted small" style="margin:0">Each transaction is matched to the camera that sees its register. A look at that camera is told the register's transactions around its frame, for the alert rules about the cash, so a drawer opened for a sale the POS shows is register work and cash handled with no sale is looked at closely. An exception below gets that camera one AI look at once, when an alert rule about the cash watches it. A transaction is never an alert by itself: the AI judges what the camera shows. Reports lists the exceptions with what the camera saw.</p>
    <fieldset><legend>Registers (as the POS names them) and the cameras that see them</legend>${camsOfSite().length ? `<div class="tablewrap"><table class="rowtable"><thead><tr><th>Register</th><th>Camera</th><th></th></tr></thead><tbody id="posregs">${p.registers.map(regRow).join('')}</tbody></table></div>
      <button type="button" class="btn sm" data-act="pos-reg-add" style="margin-top:8px">${ic('plus', 'sm')} Add register</button>` : '<p class="muted small" style="margin:0">Add this site\'s cameras first: each register is matched to a camera that sees it.</p>'}</fieldset>
    ${checkList('exceptions', Object.entries(POS_TYPES).filter(([k]) => !POS_OFF.includes(k)), p.exceptions, 'Exceptions (one AI look at once, and listed in Reports)')}
    <label class="f">Transactions told to each look <small>seconds before the frame (30-900)</small><input type="number" name="windowSec" min="30" max="900" value="${p.windowSec}"></label>
    <fieldset><legend>Connector</legend><div class="stack small" style="overflow-wrap:anywhere">
      ${siteOf(S.site)?.server ? `<div class="note err">${esc(siteOf(S.site).name)} runs on its own server (${esc(siteOf(S.site).server.name)}). The address below is this console's, which does not pass transactions on to that server: a connector cannot send this site's transactions yet.</div>` : ''}
      <div>The store's POS connector sends JSON to <span class="mono">${esc(url)}</span> with the header <span class="mono">Authorization: Bearer &lt;token&gt;</span>${p.token ? ` (this site's token ends in <span class="mono">${esc(p.token.slice(-4))}</span>)` : ' (no token yet: turn the feed on and save, or make one)'}.</div>
      <pre class="mono" style="white-space:pre-wrap;margin:0">{"transactions": [{"id": "R1-1043", "time": "2026-12-19T15:41:20-05:00", "register": "1", "type": "no_sale", "amount": 0, "cashier": "Sam"}]}</pre>
      <div class="muted">type: ${Object.keys(POS_TYPES).join(', ')}, or the POS's own word for it. A transaction id the site already has is taken once, so the connector may send again what it is not sure arrived.</div>
      <div><button type="button" class="btn sm" data-act="pos-token">${ic('key', 'sm')} ${p.token ? 'Make a new token (the old one stops working)' : 'Make a token'}</button></div></div></fieldset>
    <div class="row"><button class="btn primary">Save</button></div></section></form>`;
}
// The token a save made, shown this once.
function showToken(token) {
  if (!token) return;
  modal('POS token', `<div class="stack"><p class="small">Copy it into the store's POS connector now: it is not shown again (a new one can be made at any time).</p><input class="mono" readonly value="${esc(token)}" aria-label="POS token"><div class="row"><button class="btn primary" data-act="pos-copy" data-v="${esc(token)}">Copy</button></div></div>`);
}
onAct('pos-copy', t => copyText(t, t.dataset.v));
onAct('pos-reg-add', () => { $('#posregs').insertAdjacentHTML('beforeend', regRow()); });
onAct('pos-token', async t => busy(t, async () => { const r = await saveSettings({ pos: { newToken: true } }); posSection($('#sec')); showToken(r.got.posToken); }));
onForm('set-pos', async (fd, f) => {
  const r = await saveSettings({ pos: { enabled: fd.get('enabled') === 'on', registers: rowsOf(f, ['name', 'camId']).filter(x => x.name && x.camId), exceptions: fd.getAll('exceptions'), windowSec: fd.get('windowSec') } });
  savedToast('POS settings saved.', r.notes, f);
  posSection($('#sec')); showToken(r.got.posToken); // the form as stored, with the token's new last characters
});

// ---------- Reports (shifts) ----------
const shiftRow = (s = {}) => tableRow(s, id => [`<input name="${id}_name" value="${esc(s.name || '')}" maxlength="30" aria-label="Shift name" required>`, `<input type="time" name="${id}_start" value="${esc(s.start || '')}" aria-label="Starts at" required>`]);
function shiftsSection(el) {
  el.innerHTML = `${siteNote('Shifts')}<form data-form="set-shifts" class="stack"><section class="card stack">
    <p class="muted small" style="margin:0">Reports counts the alerts by these shifts (New York time). Each shift runs from its start to the next one's start; the last one runs past midnight to the first. 1 to 6 shifts.</p>
    <div class="tablewrap"><table class="rowtable"><thead><tr><th>Shift</th><th>Starts at</th><th></th></tr></thead><tbody id="shiftrows">${S.settings.reports.shifts.map(shiftRow).join('')}</tbody></table></div>
    <div class="row"><button type="button" class="btn sm" data-act="shift-add">${ic('plus', 'sm')} Add shift</button><span class="sp"></span><button class="btn primary">Save</button></div></section></form>`;
}
onAct('shift-add', () => { $('#shiftrows').insertAdjacentHTML('beforeend', shiftRow()); });
onForm('set-shifts', async (fd, f) => {
  const r = await saveSettings({ reports: { shifts: rowsOf(f, ['name', 'start']) } });
  savedToast('Shifts saved.', r.notes, f);
  shiftsSection($('#sec')); // the shifts as stored: in the order of the day
});

// ---------- sites ----------
// A site runs on this console's server, or on a server of its own (s.server: Admin Panel → Site servers; README
// "Site servers"), where its recorder links, detection, alerts and storage then are. A new site runs on this
// console's server unless a free server is picked for it ("Runs on": the installed servers that hold no site yet);
// one that runs here goes to a server of its own when one is added for it (Admin Panel → Site servers). s.moving:
// it is in the switch to that server right now.
const movable = s => !s.server && !s.moving && S.sites.some(x => x !== s && !x.server);
const runsOn = s => (s.server ? `<span class="pill ${s.server.reachable ? 'accent' : 'critical'}" title="This site runs on its own server, ${esc(s.server.address)}">${s.server.reachable ? 'On' : 'Not answering:'} ${esc(s.server.name)}</span>`
  : s.moving ? '<span class="pill info" title="Its cameras stop on this console\'s server and start on its own">Switching to its own server</span>' : '');
// The site a new one is made like (server: db.js modelSite): this console's own site with the most cameras.
const modelSiteName = () => S.sites.filter(s => !s.server).reduce((a, b) => (!a || camsOfSite(b.id).length > camsOfSite(a.id).length ? b : a), null)?.name || 'the built-in defaults';
async function sites(el) {
  const free = can('servers.view') ? (await api('/admin/servers').catch(() => ({ servers: [] }))).servers.filter(x => x.state === 'installed' && !x.siteId && !x.forSiteId) : [];
  el.innerHTML = `<section class="card"><div class="hd"><h3>${S.sites.length} ${S.sites.length === 1 ? 'site' : 'sites'}</h3></div><div class="stack">${S.sites.map(s => `<form data-form="site" data-id="${s.id}" class="row"><span class="kpi" style="padding:0;border:0"><i>${ic('site', 'sm')}</i></span><input name="name" value="${esc(s.name)}" required style="flex:1;min-width:8em" aria-label="Site name"><input name="address" value="${esc(s.address || '')}" placeholder="Address" style="flex:2;min-width:10em" aria-label="Address">${runsOn(s)}<span class="muted small">${camsOfSite(s.id).length} cameras · ${S.recorders.filter(r => r.siteId === s.id).length} recorders</span><button class="btn sm">Save</button>${movable(s) ? `<button type="button" class="btn sm" data-act="site-move" data-id="${s.id}">Move to…</button>` : ''}<button type="button" class="iconbtn sm" data-act="site-del" data-id="${s.id}" aria-label="Delete">${ic('trash', 'sm')}</button></form>`).join('')}</div>
  <form data-form="site" class="row" style="margin-top:14px;border-top:1px solid var(--line);padding-top:14px"><input name="name" required placeholder="New site name" style="flex:1;min-width:8em" aria-label="New site name"><input name="address" placeholder="Address" style="flex:2;min-width:10em" aria-label="Address">${free.length ? `<select name="serverId" aria-label="Runs on" title="Where the site's cameras are connected, watched and stored"><option value="">Runs on this console's server</option>${free.map(x => `<option value="${x.id}">Moves to its own server at once: ${esc(x.name)}</option>`).join('')}</select>` : ''}<button class="btn primary">${ic('plus', 'sm')} Add site</button></form>
  ${can('servers.view') ? `<p class="muted small" style="margin:12px 0 0">A new site starts with the same alert rules and settings as ${esc(modelSiteName())}, without its AI keys and with no camera ticked: enter the site's own key under Settings → AI models and tick its cameras in the rules. It runs on this console's server until it has a server of its own: add one for it under <a href="#admin/servers">Admin Panel → Site servers</a>, and the console installs it and moves the site there by itself.</p>` : ''}</section>`;
}
// A site deleted in another tab or window: refresh the list instead of leaving a row that cannot be saved.
const siteCall = (path, opts) => api(path, opts).catch(async e => {
  if (e.status !== 404) throw e;
  closeModal(); await reload(); drawShell(); window.dispatchEvent(new Event('hashchange'));
  throw new Error('That site was deleted elsewhere. The list is refreshed: add it again if you still need it.');
});
onForm('site', async (fd, f) => {
  const body = { name: fd.get('name'), address: fd.get('address'), serverId: fd.get('serverId') || undefined };
  if (f.dataset.id) await siteCall('/sites/' + f.dataset.id, { method: 'PUT', body }); else await api('/sites', { body });
  await reload(); drawShell(); toast('Site saved'); window.dispatchEvent(new Event('hashchange'));
});
onAct('site-move', t => {
  const from = siteOf(t.dataset.id);
  modal(`Move ${from.name}`, `<form data-form="site-move" data-id="${from.id}" class="stack"><p class="muted small">Its DVR/NVRs, cameras, alerts, cases, AI history, faces and alert rules go to the site you pick. The moved rules keep watching the moved cameras only; that site's own rules, settings and watchlist apply to them too from then on, so switch off a rule you then have twice. The emptied site keeps its settings and watchlist plates until you delete it.</p><label class="f">Move into<select name="to">${S.sites.filter(s => s.id !== from.id && !s.server).map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label><div class="row"><button class="btn primary">Move</button></div></form>`);
});
onForm('site-move', async (fd, f) => {
  const r = await siteCall(`/sites/${f.dataset.id}/move`, { body: { to: fd.get('to') } });
  closeModal(); await reload(); drawShell(); toast(`Moved ${r.moved} items`); window.dispatchEvent(new Event('hashchange'));
});
// Deleting a site deletes everything of it (server: api.js, purge.js); "Move to…" first keeps it.
onAct('site-del', async t => {
  const s = siteOf(t.dataset.id), cams = camsOfSite(s.id).length, recs = S.recorders.filter(r => r.siteId === s.id).length;
  if (!await confirmBox(`Delete ${s.name} and everything of it: ${cams} cameras, ${recs} DVR/NVRs, its settings, alert rules and watchlists, and all its alerts, clips, cases, AI history and faces? This cannot be undone. ${s.server ? `It is deleted on its server, ${s.server.name}, which stays installed and empty for another site.` : 'To keep them, use "Move to…" first.'}`, { title: `Delete ${s.name}?`, ok: 'Delete the site', danger: true })) return;
  const r = await siteCall(`/sites/${s.id}?everything=1`, { method: 'DELETE' });
  await reload(); drawShell(); window.dispatchEvent(new Event('hashchange'));
  toast(`${s.name} deleted with ${r.removed.alerts} alerts, ${r.removed.observations} AI observations and ${r.removed.faces} face sightings`);
});

// ---------- local storage (server/storage.js) ----------
const MOVING = { copying: 'Copying files', switching: 'Switching to the new folder' };
let storagePoll = null;
async function storage(el, st) {
  st ||= await api('/storage');
  const j = st.job, moving = !!(j && MOVING[j.state]);
  el.innerHTML = `<section class="card stack"><div class="hd"><h3>${ic('folder', 'sm')} Storage folder</h3></div>
    ${st.pending ? `<div class="note info">The app switches to <span class="mono">${esc(st.pending)}</span> the next time it starts.</div>` : ''}
    ${j?.state === 'failed' ? `<div class="note err"><b>The last move to <span class="mono">${esc(j.to)}</span> failed</b> and nothing changed: ${esc(j.error)}</div>` : ''}
    ${j?.state === 'done' && !j.restart && j.finishedAt > Date.now() - 36e5 ? `<div class="note info">Moved from <span class="mono">${esc(j.from)}</span> ${fmt(j.finishedAt)} (${j.files} files, ${esc(j.totalText)}).${j.keepOld ? ' The old copy is still there; delete it when you no longer need it.' : ` ${j.removed ?? 0} old files were removed.`}${j.warning ? ` ${esc(j.warning)}` : ''}</div>` : ''}
    <div class="tablewrap"><table><thead><tr><th>Subfolder</th><th>Contents</th><th>Files</th><th>Size</th></tr></thead><tbody>${st.folders.map(f => `<tr><td><b>${esc(f.label)}</b><br><span class="mono muted small">${esc(f.name)}</span></td><td class="small">${esc(f.desc)}</td><td class="mono small">${f.files.toLocaleString()}</td><td class="mono small">${esc(f.sizeText)}</td></tr>`).join('')}</tbody></table></div></section>
  ${clipsCard()}
  <section class="card stack" style="margin-top:14px"><div class="hd"><h3>Change the storage folder</h3></div>
    ${moving ? `<div class="stack"><div class="row"><span class="spin"></span> ${MOVING[j.state]} to <span class="mono">${esc(j.to)}</span>: ${j.done} of ${j.files} files (${esc(j.copiedText)} of ${esc(j.totalText)})</div>
      <progress max="${j.total || 1}" value="${j.copied || 0}" style="width:100%"></progress><p class="muted small" style="margin:0">The cameras, AI and alerts keep running; new files are saved in the old folder until the switch and then in the new one.</p></div>`
    : `<form data-form="storage-move" class="stack">
      <p class="muted" style="margin:0">A folder on the server, for example on a larger drive. The current data is copied there and checked file by file, then the app switches to it at once, without a restart; the choice is kept across restarts. If anything fails, the app stays on the current folder.</p>
      <div class="f">Current folder<span class="mono" style="overflow-wrap:anywhere">${esc(st.dir)}</span></div>
      <label class="f">New folder <small>starts as the current folder: change it, or Browse</small><div class="row"><input name="dir" class="mono" style="flex:1" required value="${esc(st.dir)}" autocomplete="off"><button type="button" class="btn" data-act="storage-browse">${ic('folder', 'sm')} Browse</button>${st.isDefault ? '' : `<button type="button" class="btn ghost" data-act="storage-default" data-v="${esc(st.defaultDir)}">Default folder</button>`}</div></label>
      <label class="ck"><input type="checkbox" name="removeOld"> Remove the files from the current folder after they are copied and checked (otherwise the old copy stays as a backup)</label>
      <div id="storagecheck"></div>
      <div class="row"><button class="btn primary">Move storage</button></div></form>`}</section>`;
  clearTimeout(storagePoll);
  if (moving) storagePoll = setTimeout(() => { if (document.body.contains(el)) api('/storage').then(n => storage(el, n), () => storage(el, st)); }, 1000);
}
// Alert video clips (server/clips.js), saved in the videos subfolder.
function clipsCard() {
  const c = S.settings.clips;
  return `<form data-form="set-clips" class="card stack" style="margin-top:14px"><div class="hd"><h3>${ic('playback', 'sm')} Alert video clips</h3><span class="sp"></span>${sitePill()}</div>
    <label class="ck"><span class="sw"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}><span></span></span> Record a video clip of every alert</label>
    <p class="muted" style="margin:0">Each camera that can raise an alert keeps its last seconds of video in memory, so a clip starts before what the AI saw and continues after it. Every alert gets a short <b>alert clip</b> of the incident and, when switched on below, an <b>extended video</b> of the full incident: the alert clip with the same time added before and after it, opened with the Extended video button under the alert's player. Both keep the AI's object marks, are saved as MP4 in the server's storage and play on the alert's page and in Playback. Another alert on the same camera while it records gets its own alert clip and shares the extended video. It costs CPU and memory while buffering and encoding and, for a remote recorder, the stream's bandwidth all the time.</p>
    <div class="formgrid"><label class="f">Alert clip length (seconds)<input type="number" name="clipSeconds" min="15" max="30" value="${c.clipSeconds}">${hint('15 to 30 s: the incident scene shown with the alert')}</label>
      <label class="f">Seconds before the alert<input type="number" name="preSeconds" min="0" max="25" value="${c.preSeconds}">${hint('At least this much of the alert clip is from before what the AI saw. When the incident began earlier (the people in view came in, or the movement started), the clip starts there instead, up to 5 s before its end, so it shows what happened, not only its end.')}</label>
      <label class="f">Extended video length (seconds)<input type="number" name="extendedSeconds" min="45" max="60" value="${c.extendedSeconds}">${hint('45 to 60 s: the full incident')}</label>
      <label class="ck" style="align-self:center"><span class="sw"><input type="checkbox" name="extended" ${c.extended ? 'checked' : ''}><span></span></span> Save the extended video</label>
      <label class="f">Video from<select name="stream"><option value="sub" ${c.stream !== 'main' ? 'selected' : ''}>Sub-stream (smaller, 6 fps)</option><option value="main" ${c.stream === 'main' ? 'selected' : ''}>Main stream (HD, 15 fps, smooth)</option></select></label>
      <label class="f">Keep clips (days)<input type="number" name="retentionDays" min="1" max="${S.alertDays}" value="${c.retentionDays}" ${c.retentionLocked ? 'readonly title="Fixed on this server (CLIP_DAYS)"' : ''}>${hint(c.retentionLocked ? `Fixed at ${c.retentionDays} days on this server` : `At most ${S.alertDays}: an alert is deleted with its clip after ${S.alertDays} days`)}</label></div>
    <div class="row"><button class="btn primary">Save clip settings</button></div></form>`;
}
onForm('set-clips', async (fd, f) => {
  const r = await saveSettings({ clips: { enabled: fd.get('enabled') === 'on', preSeconds: fd.get('preSeconds'), clipSeconds: fd.get('clipSeconds'), extended: fd.get('extended') === 'on', extendedSeconds: fd.get('extendedSeconds'), stream: fd.get('stream'), retentionDays: fd.get('retentionDays') } });
  savedToast('Clip settings saved.', r.notes, f); window.dispatchEvent(new Event('hashchange')); // the form shows the values as stored
});

const startMove = async (body, verb) => {
  storage($('#sec'), await api('/storage/move', { body }));
  toast(verb);
};
onForm('storage-move', async fd => {
  const dir = String(fd.get('dir') || '').trim(), keepOld = fd.get('removeOld') !== 'on', out = $('#storagecheck');
  const c = await api('/storage/check', { body: { dir } });
  if (!c.ok) { out.innerHTML = `<div class="note err">${esc(c.problem)}</div>`; return; }
  if (c.occupied) {
    out.innerHTML = `<div class="note"><b><span class="mono">${esc(c.dir)}</span> already has storage folders with files.</b> Nothing there is overwritten. Choose what to do:
      <div class="row" style="margin-top:8px;flex-wrap:wrap">${c.existing ? `<button type="button" class="btn" data-act="storage-use" data-v="${esc(c.dir)}">Use the data in that folder</button>` : ''}
      <button type="button" class="btn" data-act="storage-replace" data-v="${esc(c.dir)}" data-keep="${keepOld ? 1 : 0}">Move the current data there</button></div>
      <p class="small" style="margin:8px 0 0">${c.existing ? '<b>Use</b>: the app switches to that folder\'s data (cameras, alerts, settings) the next time it starts; nothing is copied. ' : ''}<b>Move</b>: that folder's own storage subfolders are kept aside in a <span class="mono">replaced-…</span> subfolder there, then the current data is copied in.</p></div>`;
    return;
  }
  if (!await confirmBox(`Move the storage to ${c.dir}? The current data is copied there and checked first.`, { title: 'Move the storage?', ok: 'Move' })) return;
  await startMove({ dir: c.dir, keepOld }, 'Moving the storage…');
});
onAct('storage-use', async t => {
  if (!await confirmBox(`Use the data in ${t.dataset.v} from the next start of the app? Until then the app keeps using the current folder.`, { title: 'Use that folder\'s data?', ok: 'Use it' })) return;
  await busy(t, () => startMove({ dir: t.dataset.v, mode: 'use' }, 'Set: the app uses that folder after its next restart'));
});
onAct('storage-replace', async t => {
  if (!await confirmBox(`Move the current data to ${t.dataset.v}? Its existing storage subfolders are kept aside in a replaced-… folder there, not deleted.`, { title: 'Move the current data?', ok: 'Move' })) return;
  await busy(t, () => startMove({ dir: t.dataset.v, mode: 'replace', keepOld: t.dataset.keep === '1' }, 'Moving the storage…'));
});
onAct('storage-default', t => { $('form[data-form="storage-move"]').dir.value = t.dataset.v; });

// Folder picker: folders on the server (server/storage.js browse).
async function browseTo(p) {
  let r;
  try { r = await api('/storage/browse?path=' + encodeURIComponent(p)); } catch (e) {
    if (p) return browseTo(''); // a typed path that is not there: start from the drives
    toast(e.message, 'error'); return;
  }
  modal('Choose a folder', `<div class="stack">
    <div class="row"><button class="btn sm" data-act="storage-dir" data-p="${esc(r.parent ?? '')}" ${r.parent === null ? 'disabled' : ''}>${ic('prev', 'sm')} Up</button><code class="mono" style="flex:1;overflow-wrap:anywhere">${esc(r.path || 'This server')}</code></div>
    <div style="max-height:320px;overflow:auto;border:1px solid var(--line);border-radius:10px">${r.dirs.map(d => `<button class="btn ghost" style="display:flex;width:100%;justify-content:flex-start;border-radius:0" data-act="storage-dir" data-p="${esc(d.path)}">${ic('folder', 'sm')} ${esc(d.name)}</button>`).join('') || '<div class="empty">No subfolders</div>'}</div>
    ${r.path ? `<label class="f">New subfolder <small>optional: created inside this folder</small><input id="newsub" placeholder="DFS Camera Data" autocomplete="off"></label>
    <div class="row"><button class="btn primary" data-act="storage-pick" data-p="${esc(r.path)}">Use this folder</button></div>` : '<p class="muted small" style="margin:0">Open a drive.</p>'}</div>`);
}
onAct('storage-browse', () => browseTo($('form[data-form="storage-move"]').dir.value.trim()));
onAct('storage-dir', t => browseTo(t.dataset.p));
onAct('storage-pick', t => {
  const sub = $('#newsub').value.trim().replace(/[\\/]+/g, ''), base = t.dataset.p, sep = base.includes('\\') ? '\\' : '/';
  $('form[data-form="storage-move"]').dir.value = sub ? base.replace(/[\\/]$/, '') + sep + sub : base;
  closeModal();
});

// ---------- security: how people sign in (server/admin.js auth-settings) ----------
// One form for the server's sign-in settings; saving needs security.configure (core.js CONTROL_PERMS hides the button).
async function security(el) {
  const { settings: a, roles, mailReady } = await api('/admin/auth-settings');
  const num = (name, label, min, max, help) => `<label class="f">${label}<input type="number" name="${name}" min="${min}" max="${max}" step="1" value="${a[name]}" required>${hint(help)}</label>`;
  const ck = (name, text) => `<label class="ck"><input type="checkbox" name="${name}" ${a[name] ? 'checked' : ''}> ${text}</label>`;
  el.innerHTML = `<form data-form="set-auth" class="stack">
  <section class="card stack"><div class="hd"><h3>${ic('user', 'sm')} Registration and new accounts</h3><span class="sp"></span><a class="btn sm" href="#admin/users">${ic('watchlist', 'sm')} Users</a></div>
    ${ck('registration', '<span><b>Let anyone create an account</b> on the sign-in page. Off: only administrators create or invite users.</span>')}
    <div class="formgrid"><label class="f">Default user role<select name="defaultRoleId"><option value="">No role (no access until one is given)</option>${roles.map(r => `<option value="${r.id}" ${r.id === a.defaultRoleId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select>${hint('The role of an account made by registration, and the role ticked first when you add a user. Never the Administrator role.')}</label>
      <label class="f">Cameras of a registered account<select name="registrationAllCameras"><option value="">None until an administrator gives access</option><option value="1" ${a.registrationAllCameras ? 'selected' : ''}>All cameras</option></select>${hint('What someone who registered can see before an administrator looks at the account.')}</label></div>
    ${ck('requireEmailVerification', '<span><b>Require a confirmed email address</b>: someone who registered signs in only after opening the link emailed to them (or after an administrator confirms the account). Needs outgoing email below.</span>')}</section>
  <section class="card stack"><div class="hd"><h3>${ic('key', 'sm')} Password requirements</h3></div>
    <div class="formgrid">${num('passwordMinLength', 'Minimum length', 8, 64, 'Characters a new password needs at least (8–64). Existing passwords stay valid until changed.')}</div>
    <div class="formgrid">${ck('passwordUpper', 'An uppercase letter')}${ck('passwordLower', 'A lowercase letter')}${ck('passwordDigit', 'A digit')}${ck('passwordSymbol', 'A symbol')}</div></section>
  <section class="card stack"><div class="hd"><h3>${ic('lock', 'sm')} Sessions and lockout</h3></div>
    <div class="formgrid">${num('sessionTimeoutMin', 'Session timeout (minutes)', 5, 10080, 'A sign-in ends after this long without activity. A page left open does not count as activity.')}
      ${num('rememberDays', 'Keep signed in for (days)', 1, 365, 'How long "Keep me signed in" lasts on a device.')}
      ${num('maxFailedAttempts', 'Maximum failed sign-ins', 3, 20, 'Wrong passwords in a row before the account is locked.')}
      ${num('lockoutMin', 'Lockout duration (minutes)', 1, 1440, 'How long a locked account stays locked. An administrator can unlock it sooner.')}</div>
    ${ck('allowRemember', 'Offer "Keep me signed in" on the sign-in page')}</section>
  <section class="card stack"><div class="hd"><h3>${ic('mail', 'sm')} Invitations and outgoing email</h3><span class="pill ${mailReady ? 'ok' : ''}">${mailReady ? 'Email is set up' : 'Email is not set up'}</span></div>
    ${ck('invitesEnabled', '<span><b>Allow invitations</b>: an administrator adds a user who chooses their own password from a link.</span>')}
    <div class="formgrid">${num('inviteExpiryHours', 'Invitation link works for (hours)', 1, 720, 'After that, send the invitation again.')}
      <label class="f">Console address<input name="publicUrl" value="${esc(a.publicUrl)}" placeholder="https://cameras.example.com" class="mono">${hint('The address people open this console at. Emailed links start with it. Filled in from your address when you set up email.')}</label></div>
    <p class="muted small" style="margin:0">Password reset, email confirmation and invitation emails go out through your mail server (SMTP). Without it, an administrator gets the link to hand over instead.</p>
    <div class="formgrid"><label class="f">Mail server<input name="smtpHost" value="${esc(a.smtpHost)}" placeholder="smtp.example.com" class="mono" autocomplete="off"></label>
      <label class="f">Port<input type="number" name="smtpPort" min="1" max="65535" value="${a.smtpPort}">${hint('587 (STARTTLS) or 465 with the box below ticked.')}</label>
      <label class="f">Sender<input name="smtpFrom" value="${esc(a.smtpFrom)}" placeholder="DFS Cameras &lt;cameras@example.com&gt;" autocomplete="off"></label>
      <label class="f">User name<input name="smtpUser" value="${esc(a.smtpUser)}" autocomplete="off"></label>
      <label class="f">Password<input type="password" name="smtpPass" value="${esc(a.smtpPass)}" autocomplete="new-password">${hint('Stored on this server only; never sent to the browser.')}</label></div>
    ${ck('smtpSecure', 'Encrypted from the start (TLS, port 465)')}
    <div class="row"><button type="button" class="btn sm" data-act="mail-test">${ic('mail', 'sm')} Send me a test email</button><span class="muted small">Save first: the test uses the saved settings and goes to your own address.</span></div></section>
  <div class="row"><button class="btn primary">Save security settings</button><span class="sp"></span><a class="btn" href="#admin/logs">${ic('log', 'sm')} Security &amp; audit logs</a></div>
  <p class="muted small" style="margin:0">Passwords are stored as salted scrypt hashes. Camera and recorder passwords and API keys are stored in <span class="mono">database/db.json</span> in the storage folder (Settings → Local storage) on the server and are never sent to the browser. Protect that folder and serve the console over HTTPS (reverse proxy) for remote access.</p></form>`;
}
const AUTH_BOOLS = ['registration', 'requireEmailVerification', 'passwordUpper', 'passwordLower', 'passwordDigit', 'passwordSymbol', 'allowRemember', 'invitesEnabled', 'smtpSecure'];
onForm('set-auth', async fd => {
  const body = Object.fromEntries(fd.entries());
  for (const k of AUTH_BOOLS) body[k] = fd.get(k) === 'on';
  body.registrationAllCameras = fd.get('registrationAllCameras') === '1';
  await api('/admin/auth-settings', { method: 'PUT', body });
  toast('Security settings saved'); window.dispatchEvent(new Event('hashchange'));
});
onAct('mail-test', t => busy(t, async () => { const r = await api('/admin/auth-settings/test-email', { body: {} }); toast(r.ok ? `Test email sent to ${r.to}` : `The test email failed: ${r.error}`, r.ok ? 'plain' : 'error', 9000); }));

// ---------- appearance ----------
function appearance(el) {
  const t = pref('theme') || 'system';
  el.innerHTML = `<section class="card stack"><div class="hd"><h3>Theme</h3></div><div class="seg">${['system', 'light', 'dark'].map(k => `<button class="${t === k ? 'on' : ''}" data-act="theme" data-v="${k}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div>
  ${marksSwitch('Detection marks over live video')}
  <p class="muted small">The same switch as the AI button above a camera grid, kept for this browser. A tile's AI tag (motion, idle, people count) shows either way.</p></section>`;
}
onAct('theme', t => {
  pref('theme', t.dataset.v);
  const dark = t.dataset.v === 'dark' || (t.dataset.v === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  if (dark) document.documentElement.dataset.theme = 'dark'; else delete document.documentElement.dataset.theme;
  t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t));
});
