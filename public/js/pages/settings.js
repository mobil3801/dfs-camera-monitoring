// Settings hub: AI models (OpenRouter), store PC install, updates, notifications, sites, local storage, security,
// appearance, audit log.
import { $, esc, ic, S, api, reload, onAct, onChange, onForm, toast, fmt, ago, pref, busy, camsOfSite, aiInterval, siteOf, copyText, modal, closeModal } from '../core.js';
import { setTop, drawShell } from '../app.js';

const SECTIONS = [
  ['ai', 'AI models', 'AI providers (OpenRouter, OpenAI-compatible, Google, Anthropic), models, up to 20 AI agents, analysis frequency and cost controls', 'ai'],
  ['devices', 'DVR / NVR & Cameras', 'Connect recorders and cameras, streams and per-camera AI', 'recorder'],
  ['install', 'Install on a store PC', 'One-click installer for a Windows PC on the DVR/NVR network, with remote access', 'download'],
  ['updates', 'Updates', 'Version of this PC and automatic updates from GitHub', 'refresh'],
  ['notifications', 'Notifications', 'Browser, webhook and Telegram alert channels', 'bell'],
  ['sites', 'Sites', 'Locations, each independent: its own recorders, cameras, settings, alert rules and watchlists', 'site'],
  ['storage', 'Local storage', 'Folder for alert images, videos, logs and the database', 'folder'],
  ['security', 'Security', 'Login password for this console', 'shield'],
  ['appearance', 'Appearance', 'Theme and display preferences', 'palette'],
  ['audit', 'Audit log', 'Changes made in this console', 'log']
];
// Each site has its own AI models, notifications and alert clip settings (server: db.js siteSettings);
// those pages edit the selected site's and say so with its name. The other sections are the server's.
const siteName = () => esc(siteOf(S.site)?.name || 'No site');
const sitePill = () => `<span class="pill accent" title="These settings belong to this site only">${ic('site', 'sm')} ${siteName()}</span>`;
const siteNote = what => `<div class="note info" style="margin-bottom:12px">${what} of <b>${siteName()}</b>. Every site has its own: a change here leaves the other sites as they are. Switch sites with the site button in the sidebar.</div>`;
let models = null, modelsSite = ''; // the model list of modelsSite (each site lists its own providers' models)

export default {
  title: 'Settings',
  async render(view, [sec]) {
    if (sec === 'devices') { location.hash = '#devices'; return; }
    const meta = SECTIONS.find(s => s[0] === sec);
    setTop({ title: meta ? meta[1] : 'Settings', crumb: meta ? 'Settings' : '' });
    if (!meta) { view.innerHTML = `${siteNote('AI models, Notifications, and the alert clip settings under Local storage are those')}<div class="setlist">${SECTIONS.map(([k, t, d, i]) => `<a href="#${k === 'devices' ? 'devices' : 'settings/' + k}"><i>${ic(i)}</i><span><b>${t}</b><small>${d}</small></span></a>`).join('')}</div>`; return; }
    view.innerHTML = `<div style="max-width:980px"><a href="#settings" class="btn sm ghost" style="margin-bottom:10px">${ic('prev', 'sm')} Settings</a><div id="sec"></div></div>`;
    return ({ ai, install, updates, notifications, sites, storage, security, appearance, audit })[sec]($('#sec'));
  }
};

// ---------- AI ----------
// Every field says in one line what it changes. AI agents (analyzer.js): up to 20 models sharing the AI cameras.
const hint = t => `<small>${t}</small>`;
const camSummary = n => n ? `${n} camera${n === 1 ? '' : 's'}` : 'All cameras';
const ASSUMED_MS = 6000; // time per AI call for an agent that has not run yet
async function ai(el) {
  const o = S.settings.openrouter, pv = S.settings.providers, a = S.settings.analysis, ag = S.settings.agents, slots = ag.slots;
  if (modelsSite !== S.site) { models = null; modelsSite = S.site; }
  const pvKeys = Object.values(pv).filter(p => p.apiKey).length;
  el.innerHTML = `${siteNote('AI keys, models, agents and analysis settings')}<form data-form="set-ai" class="stack">
  <section class="card stack"><div class="hd"><h3>${ic('ai', 'sm')} OpenRouter connection</h3><span class="sp"></span><a class="btn sm" href="https://openrouter.ai/keys" target="_blank" rel="noopener">Get an API key ↗</a></div>
    <p class="muted" style="margin:0">One OpenRouter key gives access to hundreds of models (Google Gemini, OpenAI GPT, Anthropic Claude, Qwen-VL, Llama, Mistral…). Camera analysis needs a model that accepts <b>images</b>.</p>
    <label class="f">API key<input type="password" name="apiKey" value="${esc(o.apiKey)}" placeholder="sk-or-v1-…" autocomplete="off">${hint(o.keyFromEnv ? 'Affects: every OpenRouter model. Now read from the OPENROUTER_API_KEY environment variable; a key saved here takes priority.' : 'Affects: every OpenRouter model (all agents, search, reports, Ask AI that use one). Stored on this server only (database/db.json in the storage folder); the browser only sees the last 4 characters.')}</label></section>

  <section class="card"><details class="fold"><summary><h3>${ic('ai', 'sm')} Other AI providers</h3> <span class="muted small">${pvKeys ? `${pvKeys} key${pvKeys === 1 ? '' : 's'} saved` : 'No keys saved'}</span></summary><div class="stack">
    <p class="muted" style="margin:0">Use a provider's own API key instead of (or next to) OpenRouter. Once a key is saved, that provider's models appear in every model list below, marked with its name, and are called directly. Leave a key empty to not use that provider. Stored on this server only; the browser sees the last 4 characters.</p>
    ${providerBlock('openai', S.aiProviders.openai.label, 'sk-…', `<label class="f">Name<input name="pv_openai_label" value="${esc(pv.openai.label)}" placeholder="OpenAI" maxlength="40">${hint('Shown in the model lists, e.g. OpenAI, Groq, Ollama.')}</label><label class="f">Base URL<input name="pv_openai_baseUrl" value="${esc(pv.openai.baseUrl)}" class="mono" placeholder="https://api.openai.com/v1">${hint('Any server with the OpenAI chat completions API: https://api.openai.com/v1, https://api.groq.com/openai/v1, http://localhost:11434/v1 (Ollama, no key needed), http://localhost:1234/v1 (LM Studio).')}</label>`)}
    ${providerBlock('google', S.aiProviders.google.label, 'AIza…')}
    ${providerBlock('anthropic', S.aiProviders.anthropic.label, 'sk-ant-…')}
  </div></details></section>

  <section class="card stack"><div class="hd"><h3>${ic('ai', 'sm')} Models</h3></div>
    <div class="formgrid"><label class="f">Default vision model<select name="model" class="agmodel" data-nodefault="1" data-chg="default-model">${agentModelOptions(o.model, false)}</select>${hint('Affects: every agent whose model is <i>Default</i>, plus <b>Analyze</b> and <b>Ask AI</b> on a camera. Must accept images. Picking one asks whether the agents should use it too.')}</label>
      <label class="f">Text model<input name="chatModel" list="mlist-all" value="${esc(o.chatModel)}" class="mono" placeholder="(same as default vision model)">${hint('Affects: AI Search re-ranking, incident reports and site-wide Ask AI. Empty = the default vision model.')}</label></div>
    <datalist id="mlist-all"></datalist>
    <div id="mbrowse"><div class="row"><button type="button" class="btn sm" data-act="models-load">${ic('refresh', 'sm')} Browse models</button><span class="muted small">Shows the models of every provider that has an API key above, read live with that key: prices, context and reply limit, to compare models. The agents' model lists load by themselves.</span></div></div>
    <details><summary class="small"><b>Reply options</b> (rarely changed)</summary><div class="stack" style="margin-top:10px">
      <div class="formgrid"><label class="f">Max output tokens<input type="number" name="maxTokens" min="100" value="${o.maxTokens}">${hint('Affects: every AI call. The longest reply a model may write; never below 4096, so thinking models do not run out before answering. A higher limit can cost more.')}</label>
        <label class="f">Thinking limit (tokens)<input type="number" name="thinkingTokens" min="128" max="4096" step="1" value="${o.thinkingTokens}">${hint('Affects: OpenRouter models that think before answering, in this site only. The most tokens one call may spend thinking (128–4096), on top of the reply. Thinking is paid as output and slows every call: lower it if the AI falls behind the cameras, raise it for harder rules.')}</label>
        <label class="f">Temperature<input type="number" name="temperature" min="0" max="2" step="0.1" value="${o.temperature}">${hint('Affects: every AI call. 0–0.3 gives steady, factual answers; higher gives more varied ones.')}</label>
        <label class="f">HTTP-Referer sent to OpenRouter<input name="referer" value="${esc(o.referer)}">${hint('Affects: only how this app is named in your OpenRouter activity. Leave as is.')}</label></div>
      <label class="ck"><input type="checkbox" name="thinking" ${o.thinking ? 'checked' : ''}> Let the model think before answering (this site only). Off answers straight away: fastest and cheapest, and the fix for "returned an empty answer" errors.</label>
      <label class="ck"><input type="checkbox" name="jsonMode" ${o.jsonMode ? 'checked' : ''}> Ask the model for strict JSON (response_format). Affects camera analysis and search; automatically retried without it if a model does not support it.</label></div></details>
    <div id="ortest"></div>
    <div class="row"><button type="button" class="btn" data-act="or-test">${ic('check', 'sm')} Test key and default model</button></div></section>

  <section class="card stack" id="agcard" data-mode="${ag.mode}"><div class="hd"><h3>${ic('cameras', 'sm')} AI agents <span class="pill">${slots.length}</span></h3></div>
    <p class="muted" style="margin:0">An agent is one AI model that looks at camera frames. When a camera is due for analysis, a free agent for it takes the frame, so more agents keep more cameras on time. Agents with different free models also spread OpenRouter's per-model rate limits: an agent that hits a limit rests for a minute and the others take over.</p>
    <label class="ck"><input type="radio" name="agMode" value="auto" ${ag.mode === 'auto' ? 'checked' : ''}> <span><b>Automatic</b> (recommended): the system works out how many agents it needs from your AI cameras, their intervals and each agent's speed, and splits the cameras between them.</span></label>
    <label class="ck"><input type="radio" name="agMode" value="manual" ${ag.mode === 'manual' ? 'checked' : ''}> <span><b>Manual</b>: you turn agents on and tick the cameras each one watches.</span></label>
    <div class="formgrid auto-only"><label class="f">Most agents to use<input type="number" name="maxAgents" min="1" max="${slots.length}" value="${ag.maxAgents}">${hint(`Affects: automatic mode only. The system uses as few agents as the cameras need, never more than this (1–${slots.length}).`)}</label></div>
    <div class="row"><span class="row manual-only"><button type="button" class="btn sm" data-act="ag-add">${ic('plus', 'sm')} Add agent</button><button type="button" class="btn sm" data-act="ag-all">Use all ${slots.length} on all cameras</button><button type="button" class="btn sm" data-act="ag-split">Split cameras between the agents that are on</button></span><span class="sp"></span><button type="button" class="btn sm ghost" data-act="ag-showall">Show all ${slots.length}</button></div>
    <div class="tablewrap"><table class="agtable"><thead><tr><th>On</th><th>Name</th><th>Model <small class="muted" id="agmodelcount"></small></th><th>Cameras</th><th>Calls at once</th><th>Status</th></tr></thead><tbody>
    ${slots.map((g, i) => `<tr data-agent="${g.id}" ${(ag.mode === 'auto' ? S.ai.plan?.ids.includes(g.id) : g.enabled || g.model || g.cameraIds.length) || i === 0 ? '' : 'hidden'}>
      <td><label class="ck manual-only"><span class="sw"><input type="checkbox" name="${g.id}_on" ${g.enabled ? 'checked' : ''}><span></span></span></label><span class="auto-only" id="agin-${g.id}"></span></td>
      <td><input name="${g.id}_name" value="${esc(g.name)}" maxlength="40" style="width:110px"></td>
      <td><div class="row" style="gap:6px;flex-wrap:nowrap"><select name="${g.id}_model" class="agmodel">${agentModelOptions(g.model)}</select><button type="button" class="btn sm" data-act="ag-copy" data-id="${g.id}" title="Copy this agent's model to other agents">Copy to…</button></div></td>
      <td><span class="auto-only small" id="agcam-${g.id}"></span><details class="agcams manual-only"><summary>${camSummary(g.cameraIds.length)}</summary><div class="agcamlist">${camsOfSite().map(c => `<label class="ck small"><input type="checkbox" name="${g.id}_cam" value="${c.id}" ${g.cameraIds.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}${c.ai?.enabled ? '' : ' <span class="muted">(AI off)</span>'}</label>`).join('') || '<span class="muted">No cameras yet</span>'}<span class="muted small">None ticked = all cameras with AI on.</span></div></details></td>
      <td><input type="number" name="${g.id}_calls" min="1" max="10" value="${g.calls}" style="width:64px"></td>
      <td class="small" id="agst-${g.id}"></td></tr>`).join('')}</tbody></table></div>
    <div class="muted small"><b>On</b> (manual): the agent takes frames; in automatic mode it shows whether the system uses the agent. <b>Model</b>: which AI it uses, from OpenRouter's full live list (vision models first: camera analysis needs one; <i>Default</i> follows the default vision model). <b>Copy to…</b> gives the same model to the agents you pick. <b>Cameras</b>: automatic mode shows the cameras the system gave the agent (it also helps with others when they are busy); manual mode lets you tick them, and agents that tick a camera get its frames before agents set to all cameras. <b>Calls at once</b>: how many frames it analyzes at the same time (raise it for fast paid models; free models are usually limited to a few).</div>
    <div id="agcap"></div></section>

  <section class="card stack" id="moncard" data-mon="${a.motionGate ? 'motion' : 'continuous'}"><div class="hd"><h3>${ic('cameras', 'sm')} Monitoring</h3></div>
    <p class="muted" style="margin:0">How the AI watches this site's cameras. Every agent follows what is set here, on every camera that has AI turned on.</p>
    <label class="ck"><span class="sw"><input type="checkbox" name="enabled" ${a.enabled ? 'checked' : ''}><span></span></span> AI analysis running: master switch. Off stops every AI call on all cameras; live view keeps working.</label>
    <label class="ck"><input type="radio" name="monMode" value="continuous" ${a.motionGate ? '' : 'checked'}> <span><b>Continuous</b>: every camera is analyzed at every interval, around the clock, whether its picture moves or not. Nothing is skipped; the most AI calls.</span></label>
    <label class="ck"><input type="radio" name="monMode" value="motion" ${a.motionGate ? 'checked' : ''}> <span><b>On motion</b>: a camera is analyzed at its interval only while its picture changes, and a still camera once per heartbeat. Saves most AI calls in quiet scenes.</span></label>
    <div class="formgrid"><label class="f">Analyze every (s)<input type="number" name="defaultIntervalSec" min="5" value="${a.defaultIntervalSec}">${hint('Affects: how often one camera is looked at, at most. Shorter catches more and costs more calls; 5 s is the shortest.')}</label>
      <label class="f">Interval applies to<select name="cameraIntervals"><option value="" ${a.cameraIntervals ? '' : 'selected'}>All cameras (the interval set here)</option><option value="1" ${a.cameraIntervals ? 'selected' : ''}>Each camera's own interval</option></select>${hint('Affects: where a camera\'s interval comes from. <i>Each camera\'s own</i> uses the value under DVR / NVR &amp; Cameras → edit camera → Analyze every; this one is then only for cameras without one.')}</label>
      <label class="f">Frame width sent to AI (px)<input type="number" name="frameWidth" min="320" max="1920" step="64" value="${a.frameWidth}">${hint('Affects: picture size of every AI call. Wider shows more detail (faces, plates, labels) but costs more tokens and time.')}</label>
      <label class="f">Keep frames and observations (days)<input type="number" name="retentionDays" min="1" max="90" value="${a.retentionDays}">${hint('Affects: AI Search and storage space. Pictures that belong to alerts are kept.')}</label></div>
    <div class="formgrid"><label class="f">Cameras without an alert rule: analyze every (s)<input type="number" name="noRuleIntervalSec" min="5" value="${a.noRuleIntervalSec}">${hint('Affects: cameras no alert rule is watching at the moment (none set for them, or outside the rule\'s hours). Their looks only feed AI Search, so they can be rarer. At or below the interval above = no difference.')}</label></div>
    <div class="formgrid motion-only"><label class="f">Motion threshold (% of picture moving)<input type="number" name="motionThreshold" min="0.1" max="50" step="0.1" value="${a.motionThreshold}">${hint('Affects: <i>On motion</i> mode. How much of the picture must really move (grain, flicker and brightness changes are filtered out). Lower = more sensitive, for small or distant people; higher = only big movement counts. 0.5 suits most cameras. While a person is in view, any real movement keeps the camera being analyzed.')}</label>
      <label class="f">Heartbeat: analyze at least every (s)<input type="number" name="heartbeatSec" min="30" value="${a.heartbeatSec}">${hint('Affects: quiet cameras. Even with no motion, each camera is analyzed at least this often.')}</label></div>
    <label class="ck"><span class="sw"><input type="checkbox" name="verifyMatches" ${a.verifyMatches ? 'checked' : ''}><span></span></span> Double-check alerts: when a rule matches, the AI takes a second, stricter look at that frame together with the frames a few seconds before and after it, and alerts only when they confirm it. Far fewer false alarms; one extra call only per match, and the alert comes a few seconds later.</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="fastFirstLook" ${a.fastFirstLook ? 'checked' : ''}><span></span></span> Fast first look: with Double-check on, the first look at each frame answers without thinking and only the double-check thinks. About half the time and fewer tokens per frame; the first look flags a little more, and the double-check sorts it out.</label>
    <label class="ck"><span class="sw"><input type="checkbox" name="plateZoom" ${a.plateZoom ? 'checked' : ''}><span></span></span> Zoomed plate reading: each vehicle the AI finds is cut out of the camera's full-size picture and its license plate is read from that close-up. Far fewer wrong plates; one extra call per newly seen vehicle (a parked car is read again every 10 minutes).</label>
    <div id="agcost"></div></section>
  <div class="row"><button class="btn primary">Save AI settings</button></div></form>`;
  const f = $('form[data-form="set-ai"]');
  const draw = () => { if (f.isConnected) { slots.forEach(g => { $('#agst-' + g.id).innerHTML = agentStatus(f, g); }); drawAuto(f); drawCapacity(f); } };
  draw();
  if (models) fillModels();
  else api('/openrouter/models').then(list => { models = list; if (f.isConnected) { fillModels(); fillAgentModels(); } })
    .catch(e => { if (f.isConnected) $('#agmodelcount').textContent = `(model list not loaded: ${e.message})`; });
  const onInput = e => { if (e.target.form !== f) return; if (e.target.name === 'agMode') $('#agcard').dataset.mode = e.target.value; if (e.target.name === 'monMode') $('#moncard').dataset.mon = e.target.value; if (e.target.name?.endsWith('_cam')) { const d = e.target.closest('details'); d.querySelector('summary').textContent = camSummary(d.querySelectorAll('input:checked').length); } draw(); };
  document.addEventListener('input', onInput); window.addEventListener('dfs:status', draw);
  return () => { document.removeEventListener('input', onInput); window.removeEventListener('dfs:status', draw); };
}

// One direct provider's fields; names and key pages come from the server (providers.js PROVIDERS, S.aiProviders).
// extra: more fields before the key (OpenAI-compatible).
const providerBlock = (p, title, ph, extra = '') => `<fieldset><legend>${esc(title)}</legend><div class="stack">
  ${extra ? `<div class="formgrid">${extra}</div>` : ''}
  <div class="row"><label class="f" style="flex:1">API key<input type="password" name="pv_${p}_apiKey" value="${esc(S.settings.providers[p].apiKey)}" placeholder="${ph}" autocomplete="off"></label><button type="button" class="btn sm" data-act="pv-test" data-p="${p}">${ic('check', 'sm')} Test</button><a class="btn sm ghost" href="${S.aiProviders[p].keyUrl}" target="_blank" rel="noopener">Get a key ↗</a></div>
  <div id="pvtest-${p}"></div></div></fieldset>`;
// The provider a model id belongs to, as the lists label it ("anthropic:claude-opus-5-5" -> Anthropic Claude).
const providerName = m => !S.aiProviders[m.provider] ? 'OpenRouter' : m.provider === 'openai' && S.settings.providers.openai.label || S.aiProviders[m.provider].label;
// Price of a model as the model lists show it. A direct provider's model has its list price when the server found
// one (m.listPrice, openrouter.js withListInfo); otherwise it depends on your plan with the provider.
const modelPrice = m => m.priced === false ? 'your plan' : m.promptPrice || m.completionPrice ? `$${m.promptPrice.toFixed(2)} / $${m.completionPrice.toFixed(2)}` : 'free';
// An agent's model dropdown: Default, then each direct provider's models and OpenRouter's (vision free, vision
// paid, text-only), for the providers that have a key. A saved
// model that is not in the list stays selectable.
function agentModelOptions(cur, withDefault = true) {
  const opt = (v, t) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`;
  const list = models || [], group = (label, ms) => ms.length ? `<optgroup label="${esc(label)}">${ms.map(m => opt(m.id, `${m.name} · ${modelPrice(m)}`)).join('')}</optgroup>` : '';
  const or = list.filter(m => m.provider === 'openrouter' || !m.provider), free = m => !m.promptPrice && !m.completionPrice;
  const direct = Object.keys(S.aiProviders).map(p => list.filter(m => m.provider === p)).filter(ms => ms.length)
    .map(ms => group(`${providerName(ms[0])} (direct, your key)`, [...ms.filter(m => m.vision), ...ms.filter(m => !m.vision)])).join('');
  return (withDefault ? opt('', `Default: ${agForm()?.model.value || S.settings.openrouter.model}`) : '')
    + (cur && !list.some(m => m.id === cur) ? opt(cur, cur + (models ? ' (not in the model lists)' : '')) : '')
    + direct
    + group('OpenRouter · vision, free', or.filter(m => m.vision && free(m))) + group('OpenRouter · vision, paid (input / output per 1M tokens)', or.filter(m => m.vision && !free(m)))
    + group('OpenRouter · text only: cannot see camera frames', or.filter(m => !m.vision));
}
function fillAgentModels() {
  document.querySelectorAll('select.agmodel').forEach(sel => { sel.innerHTML = agentModelOptions(sel.value, !sel.dataset.nodefault); });
  $('#agmodelcount').textContent = `(${models.length} models, ${models.filter(m => m.vision).length} with vision)`;
}

// Live state of one agent from /status (analyzer.js aiStatus).
// Automatic mode as the form shows it now; the plan is the server's (aiStatus) and exists once auto is saved.
const isAuto = f => f.agMode.value === 'auto';
const autoPlan = () => S.settings.agents.mode === 'auto' ? S.ai.plan : null;
const agentOn = (f, g) => isAuto(f) ? !!autoPlan()?.ids.includes(g.id) : f[`${g.id}_on`].checked;
function agentStatus(f, g) {
  if (!agentOn(f, g)) return `<span class="muted">${isAuto(f) ? 'Not needed now' : 'Off'}</span>`;
  const st = S.ai.agents?.[g.id];
  if (!st || (!st.runs && !st.errors && !st.busy)) return '<span class="muted">Waiting for a frame</span>';
  const parts = [`${st.runs} done`];
  if (st.avgMs) parts.push(`~${(st.avgMs / 1000).toFixed(1)} s each`);
  if (st.busy) parts.push(`${st.busy} working`);
  return `${st.resting ? '<span class="pill warning">Resting: rate limit</span> ' : ''}${parts.join(' · ')}${st.lastError ? `<div style="color:var(--crit)" title="${esc(st.lastError)}">${esc(st.lastError.slice(0, 90))}</div>` : ''}`;
}

// Automatic mode cells: whether the system uses each agent and the cameras it leads.
function drawAuto(f) {
  const p = autoPlan();
  for (const g of S.settings.agents.slots) {
    $('#agin-' + g.id).innerHTML = !p ? '<span class="pill">After save</span>' : p.ids.includes(g.id) ? '<span class="pill ok">In use</span>' : '<span class="pill">Standby</span>';
    const led = p ? S.cameras.filter(c => p.lead[c.id] === g.id) : [];
    $('#agcam-' + g.id).innerHTML = led.length ? led.map(c => esc(c.name)).join(', ') : p?.ids.includes(g.id) ? '<span class="muted">Helps the others</span>' : '';
  }
}

// Capacity (frames a minute the agents can analyze) against what the AI cameras ask for, plus cost.
function drawCapacity(f) {
  const slots = S.settings.agents.slots, aiCams = camsOfSite().filter(c => c.ai?.enabled), master = f.enabled.checked;
  if (isAuto(f)) drawAutoCapacity(f, aiCams); else drawManualCapacity(f, slots, aiCams);
  drawCost(f, aiCams, master);
}
// A camera's interval and the monitoring mode as the form shows them now (unsaved).
const camInterval = (f, c) => aiInterval(c, { cameraIntervals: !!f.cameraIntervals.value, defaultIntervalSec: f.defaultIntervalSec.value });
const onMotion = f => f.monMode.value === 'motion';
function drawAutoCapacity(f, aiCams) {
  const p = autoPlan();
  $('#agcap').innerHTML = !p ? '<div class="note info">Save to let the system plan the agents and split the cameras.</div>'
    : `<div class="note ${p.capacity >= p.need ? 'info' : ''}"><b>Automatic plan:</b> ${p.ids.length} agent${p.ids.length === 1 ? '' : 's'} (at most ${S.settings.agents.maxAgents}) for ${aiCams.length} AI camera${aiCams.length === 1 ? '' : 's'}. They can analyze about <b>${p.capacity} frames a minute</b>; the cameras ask for up to <b>${p.need}</b> at their saved interval (planned with 25% spare, measured speed or ${ASSUMED_MS / 1000} s a call assumed). Re-planned every minute as agents get faster or slower.
      ${p.capacity < p.need ? ' <b>Not enough:</b> raise <i>Most agents to use</i> or <i>Calls at once</i>, pick faster models, or analyze cameras less often.' : ''}</div>`;
}
function drawManualCapacity(f, slots, aiCams) {
  const on = slots.filter(g => f[`${g.id}_on`].checked);
  const camsOf = g => [...f.querySelectorAll(`input[name="${g.id}_cam"]:checked`)].map(x => x.value);
  const perMin = on.reduce((n, g) => n + Math.min(10, Math.max(1, +f[`${g.id}_calls`].value || 1)) * 60000 / (S.ai.agents?.[g.id]?.avgMs || ASSUMED_MS), 0);
  const need = aiCams.reduce((n, c) => n + 60 / camInterval(f, c), 0);
  const lost = aiCams.filter(c => !on.some(g => { const ids = camsOf(g); return !ids.length || ids.includes(c.id); }));
  const enough = perMin >= need;
  $('#agcap').innerHTML = !on.length ? `<div class="note err"><b>No agent is on</b>, so no camera is analyzed. Turn on at least one agent.</div>`
    : `<div class="note ${enough && !lost.length ? 'info' : ''}"><b>Capacity:</b> the ${on.length} agent${on.length === 1 ? '' : 's'} on can analyze about <b>${Math.round(perMin)} frames a minute</b> (measured speed, else ${ASSUMED_MS / 1000} s a call assumed). Your ${aiCams.length} AI camera${aiCams.length === 1 ? '' : 's'} ask for <b>${Math.round(need)} a minute</b>${onMotion(f) ? ' when all of them see motion; quiet scenes need far less' : ', all the time (continuous monitoring)'}.
      ${enough ? '' : ' When every camera is busy, some frames wait: add agents, raise <i>Calls at once</i>, or analyze cameras less often.'}
      ${lost.length ? `<div style="margin-top:6px"><b>Not covered by any agent, so never analyzed:</b> ${lost.map(c => esc(c.name)).join(', ')}. Tick them on an agent or set one agent to all cameras.</div>` : ''}</div>`;
}
function drawCost(f, aiCams, master) {
  $('#agcost').innerHTML = `<div class="note info"><b>Cost estimate:</b> ${aiCams.length} camera${aiCams.length === 1 ? '' : 's'} with AI on. ${onMotion(f) ? 'Worst case (constant motion) that is up to' : 'Continuous monitoring makes'} <b>${aiCams.reduce((s, c) => s + Math.floor(86400 / camInterval(f, c)), 0).toLocaleString()}</b> calls a day${onMotion(f) ? '; quiet scenes cost one call per heartbeat' : ', moving or not'}. Agents change who answers, not how many calls are made. Check real spend in Analytics → AI usage.${master ? '' : ' <b>AI analysis is off</b> (master switch).'}</div>`;
}

// Quick setups for the agent table. They only fill the form: Save applies them.
const agForm = () => $('form[data-form="set-ai"]');
const agRows = () => [...agForm().querySelectorAll('tr[data-agent]')];
const agSet = (row, { on, cams }) => {
  const id = row.dataset.agent, f = agForm();
  row.hidden = false;
  if (on !== undefined) f[`${id}_on`].checked = on;
  if (cams) { f.querySelectorAll(`input[name="${id}_cam"]`).forEach(x => { x.checked = cams.includes(x.value); }); row.querySelector('.agcams summary').textContent = camSummary(cams.length); }
};
// Redraws status and capacity through the form's input listener (ai()).
const agChanged = msg => { agForm().elements[0].dispatchEvent(new Event('input', { bubbles: true })); toast(msg + ' Save to apply.'); };
onAct('ag-add', () => { const row = agRows().find(r => r.hidden); if (!row) return toast('All agents are already shown'); agSet(row, { on: true }); row.querySelector('input[name$="_model"]').focus(); agChanged(`${row.querySelector('input[name$="_name"]').value} added.`); });
onAct('ag-showall', () => agRows().forEach(r => { r.hidden = false; }));
onAct('ag-all', () => { agRows().forEach(r => agSet(r, { on: true, cams: [] })); agChanged(`All ${agRows().length} agents are on, each for all cameras.`); });
// Copy one agent's model to the agents ticked in a dialog (the ones that are on are ticked to start with).
// Dialog that gives a model ('' = Default) to the agents ticked in it. Ticked to start: all agents in automatic
// mode or with preset 'all', else the agents that are on. Used by Copy to… and by a new default vision model.
function modelDialog({ title, value, label, exclude = '', preset = 'on', apply = 'Copy model', cancel = 'Cancel' }) {
  const f = agForm(), auto = isAuto(f), all = auto || preset === 'all';
  const others = agRows().filter(r => r.dataset.agent !== exclude).map(r => { const id = r.dataset.agent; return { id, name: f[`${id}_name`].value, on: agentOn(f, { id }), model: f[`${id}_model`].selectedOptions[0]?.textContent || '' }; });
  modal(title, `<div class="stack"><p style="margin:0">Model: <b>${esc(label)}</b></p>
    <div class="row"><button type="button" class="btn sm" data-act="agc-pick" data-v="all">All</button>${auto ? '' : '<button type="button" class="btn sm" data-act="agc-pick" data-v="on">Agents that are on</button>'}<button type="button" class="btn sm" data-act="agc-pick" data-v="none">None</button></div>
    <div class="agcamlist" id="agclist" style="max-height:320px">${others.map(a => `<label class="ck small"><input type="checkbox" value="${a.id}" data-on="${a.on ? 1 : ''}" ${all || a.on ? 'checked' : ''}> <b>${esc(a.name)}</b> <span class="muted">${a.on || auto ? '' : '(off) '}· now ${esc(a.model)}</span></label>`).join('')}</div>
    ${auto ? '' : '<label class="ck"><input type="checkbox" id="agcturnon" checked> Also turn the ticked agents on</label>'}
    <div class="row"><button type="button" class="btn primary" data-act="agc-apply" data-value="${esc(value)}">${apply}</button><button type="button" class="btn ghost" data-act="modal-x">${cancel}</button></div></div>`);
}
onAct('ag-copy', t => { const sel = agForm()[`${t.dataset.id}_model`]; modelDialog({ title: 'Copy model to other agents', value: sel.value, label: sel.selectedOptions[0]?.textContent || 'Default', exclude: t.dataset.id }); });
// A new default vision model: the agents' Default entries now name it, and the dialog offers it to every agent.
onChange('default-model', t => {
  if (models) fillAgentModels();
  modelDialog({ title: 'Use the new default model for the agents?', value: '', label: t.selectedOptions[0]?.textContent || t.value, preset: 'all', apply: 'Use it for the ticked agents', cancel: 'Keep agents as they are' });
});
onAct('agc-pick', t => document.querySelectorAll('#agclist input').forEach(x => { x.checked = t.dataset.v === 'all' || (t.dataset.v === 'on' && !!x.dataset.on); }));
onAct('agc-apply', t => {
  const f = agForm(), model = t.dataset.value, turnOn = !!$('#agcturnon')?.checked;
  const ids = [...document.querySelectorAll('#agclist input:checked')].map(x => x.value);
  if (!ids.length) return toast('Tick at least one agent');
  for (const id of ids) {
    const sel = f[`${id}_model`];
    if (![...sel.options].some(o => o.value === model)) sel.innerHTML = agentModelOptions(model);
    sel.value = model;
    agSet(f.querySelector(`tr[data-agent="${id}"]`), turnOn ? { on: true } : {});
  }
  closeModal(); agChanged(`Model set on ${ids.length} agent${ids.length === 1 ? '' : 's'}.`);
});
onAct('ag-split', () => {
  const f = agForm(), on = agRows().filter(r => f[`${r.dataset.agent}_on`].checked), cams = camsOfSite().filter(c => c.ai?.enabled);
  if (!on.length) return toast('Turn on at least one agent first');
  if (!cams.length) return toast('No camera has AI turned on');
  on.forEach((r, i) => agSet(r, { cams: cams.filter((_, j) => j % on.length === i).map(c => c.id) }));
  agChanged(`${cams.length} cameras split between ${on.length} agents.`);
});

const tokens = n => n ? n.toLocaleString() : '—';
function fillModels(filter = '', visionOnly = true) {
  const list = models.filter(m => (!visionOnly || m.vision) && (!filter || (m.id + ' ' + m.name + ' ' + providerName(m)).toLowerCase().includes(filter.toLowerCase())));
  $('#mlist-all').innerHTML = models.map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
  $('#mbrowse').innerHTML = `<div class="row" style="margin-bottom:8px"><input id="mfilter" placeholder="Filter models (gemini, gpt, claude, qwen, anthropic…)" value="${esc(filter)}" style="flex:1" data-chg="models-filter"><label class="ck"><input type="checkbox" id="mvision" ${visionOnly ? 'checked' : ''} data-chg="models-filter"> Vision only</label><span class="muted small">${list.length} models</span></div>
  ${models.length ? '' : '<div class="note info small" style="margin-bottom:8px">No API key is saved yet. Add an OpenRouter key or another provider\'s key above and save: its models are then listed here.</div>'}
  <div class="tablewrap" style="max-height:300px;overflow:auto;border:1px solid var(--line);border-radius:10px"><table><thead><tr><th>Model</th><th>Input / output per 1M tokens</th><th>Context</th><th>Max reply</th><th></th></tr></thead><tbody>${list.slice(0, 300).map(m => `<tr><td><b>${esc(m.name)}</b> <span class="pill">${esc(providerName(m))}</span><br><span class="mono muted small">${esc(m.id)}</span>${m.vision ? ' <span class="pill accent">vision</span>' : ''}</td><td class="mono small">${modelPrice(m)}${m.listPrice ? '<br><span class="muted">list price</span>' : ''}</td><td class="mono small">${tokens(m.context)}</td><td class="mono small">${tokens(m.maxOutput)}</td><td style="white-space:nowrap">${m.vision ? `<button type="button" class="btn sm" data-act="model-use" data-v="${esc(m.id)}" data-k="model">Use as default</button> ` : ''}<button type="button" class="btn sm" data-act="model-use" data-v="${esc(m.id)}" data-k="chatModel">Use for text</button></td></tr>`).join('')}</tbody></table></div>`;
}
onAct('models-load', async t => busy(t, async () => { models = await api('/openrouter/models'); fillModels(); fillAgentModels(); }));
onChange('models-filter', () => fillModels($('#mfilter').value, $('#mvision').checked));
document.addEventListener('input', e => { if (e.target.id === 'mfilter' && models) { const v = e.target.value, pos = e.target.selectionStart; fillModels(v, $('#mvision').checked); const f = $('#mfilter'); f.focus(); f.setSelectionRange(pos, pos); } });
onAct('model-use', t => {
  const f = $('form[data-form="set-ai"]'); f[t.dataset.k].value = t.dataset.v;
  if (t.dataset.k === 'model') f.model.dispatchEvent(new Event('change', { bubbles: true })); // asks about the agents
  else toast(`Text model set to ${t.dataset.v}. Save to apply.`);
});
// Test a provider's key from the form (saved or not): the server lists its models with it.
onAct('pv-test', async t => {
  const f = t.form, p = t.dataset.p, out = $('#pvtest-' + p);
  await busy(t, async () => {
    const r = await api(`/ai/providers/${p}/test`, { body: { apiKey: f[`pv_${p}_apiKey`].value, baseUrl: f.pv_openai_baseUrl?.value } });
    out.innerHTML = r.ok ? `<div class="note info small">✓ Works: ${r.models} models${p === 'openai' ? '' : `, ${r.vision} can see images`}. Save to add them to the model lists.</div>` : `<div class="note err small">${esc(r.error)}</div>`;
  });
});
onAct('or-test', async t => {
  const f = t.form, out = $('#ortest');
  await busy(t, async () => {
    const r = await api('/openrouter/test', { body: { apiKey: f.apiKey.value, model: f.model.value } });
    out.innerHTML = r.ok ? `<div class="note info">✓ ${r.key ? 'Key works' : 'Model works'}${r.key?.label ? ` (${esc(r.key.label)})` : ''}. Model <span class="mono">${esc(r.model)}</span> replied “${esc(String(r.reply).trim().slice(0, 40))}”.${r.key?.limit != null ? ` Credit limit $${r.key.limit}, used $${Number(r.key.usage || 0).toFixed(2)}.` : r.key?.usage != null ? ` Used $${Number(r.key.usage).toFixed(2)}.` : ''}</div>` : `<div class="note err">${esc(r.error)}</div>`;
  });
});
onForm('set-ai', async fd => {
  const b = Object.fromEntries(fd);
  await api('/settings', { method: 'PUT', body: {
    providers: Object.fromEntries(Object.keys(S.aiProviders).map(p => [p, { apiKey: b[`pv_${p}_apiKey`] ?? '', ...(p === 'openai' ? { baseUrl: b.pv_openai_baseUrl, label: b.pv_openai_label } : {}) }])),
    openrouter: { apiKey: b.apiKey, model: b.model.trim(), chatModel: (b.chatModel || '').trim(), maxTokens: b.maxTokens, temperature: b.temperature, referer: b.referer, thinking: fd.get('thinking') === 'on', thinkingTokens: b.thinkingTokens, jsonMode: fd.get('jsonMode') === 'on' },
    analysis: { enabled: fd.get('enabled') === 'on', motionGate: fd.get('monMode') === 'motion', cameraIntervals: !!b.cameraIntervals, verifyMatches: fd.get('verifyMatches') === 'on', fastFirstLook: fd.get('fastFirstLook') === 'on', noRuleIntervalSec: b.noRuleIntervalSec, plateZoom: fd.get('plateZoom') === 'on', defaultIntervalSec: b.defaultIntervalSec, frameWidth: b.frameWidth, retentionDays: b.retentionDays, motionThreshold: b.motionThreshold, heartbeatSec: b.heartbeatSec },
    agents: { mode: fd.get('agMode'), maxAgents: b.maxAgents, slots: S.settings.agents.slots.map(g => ({ id: g.id, enabled: fd.get(`${g.id}_on`) === 'on', name: fd.get(`${g.id}_name`), model: fd.get(`${g.id}_model`), cameraIds: fd.getAll(`${g.id}_cam`), calls: fd.get(`${g.id}_calls`) })) }
  } });
  await reload(); drawShell(); toast('AI settings saved'); window.dispatchEvent(new Event('hashchange'));
});

// ---------- install on a store PC ----------
// The one-line command downloads from this page's own address (works on any PC that can open this page).
async function install(el) {
  const { tunnel, command, minutes } = await api('/setup?origin=' + encodeURIComponent(location.origin));
  const localOnly = /^http:\/\/(localhost|127\.)/.test(location.origin);
  el.innerHTML = `<section class="card stack"><div class="hd"><h3>${ic('download', 'sm')} Set up a Windows PC at the store</h3></div>
    <p class="muted" style="margin:0">Run the app on a Windows 10/11 PC on the same network as the DVR/NVR, so it reaches the recorder directly (no port forwarding). The installer contains this app and sets up everything: Node.js, Cloudflare Tunnel and go2rtc (smooth live video), the app and a tunnel that start now and at every logon, and a PC that stays awake. Running a newer installer updates the app and keeps its settings.</p>
    <ol class="stack" style="margin:0;padding-left:20px">
      <li>On the store PC, open this page (through the tunnel address) and use one of these:
        <div class="stack" style="margin-top:8px;gap:10px">
          <div><div class="row"><a class="btn primary" href="/api/setup/installer" download="DFS-Camera-Setup.cmd">${ic('download', 'sm')} Download &amp; run</a></div>
            <div class="muted" style="margin-top:4px">Then open <b>DFS-Camera-Setup.cmd</b> from the browser's downloads. If Windows shows "Windows protected your PC", click <b>More info</b> → <b>Run anyway</b>.</div></div>
          <div><b>Or paste one command</b> into PowerShell (Start menu → type <i>PowerShell</i> → Enter):
            <div class="row" style="margin-top:6px;align-items:stretch"><code id="installcmd" class="mono" style="flex:1;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);overflow-wrap:anywhere;user-select:all">${esc(command)}</code><button class="btn" data-act="copy-install">Copy</button></div>
            <div class="muted" style="margin-top:4px">It downloads the installer from this app, checks it, and runs it. The command works for ${minutes} minutes; reopen this page for a new one.${localOnly ? ' This page is open on <span class="mono">localhost</span>, so the command only works on this PC: open the page through the tunnel address to get one for another PC.' : ''}</div></div>
        </div></li>
      <li>Answer <b>Yes</b> to the administrator prompt. The setup window shows each step (about 5 minutes) and, if something fails, what to do and where the log is.</li>
      <li>When it finishes, the console opens at <span class="mono">http://localhost:8080</span> (shortcut on the Desktop). Set a password in Settings → Security, add an AI provider key (Settings → AI models), then add the DVR/NVR by its local IP (for example 192.168.0.110, port 554).</li>
    </ol>
    <div class="note${S.relay?.ready ? ' info' : ''}">${S.relay?.ready ? '<b>Smooth live video is on</b> on this PC (go2rtc): RTSP cameras play their own H.264/H.265 stream in the browser, which uses far less upload than JPEG frames.'
      : S.relay?.installed ? `<b>go2rtc is installed but not running</b> on this PC: ${esc(S.relay.error || 'starting')}. Live view uses JPEG frames until it runs.`
      : '<b>Smooth live video is off</b> on this PC: go2rtc is not installed, so live view sends JPEG frames (more upload). Run <span class="mono">npm run get-go2rtc</span> in the app folder and restart the app, or run the installer again.'}</div>
</section>
    ${tunnelCard(tunnel, localOnly)}`;
}

// ---------- remote address (Cloudflare tunnel, server/tunnel.js) ----------
function tunnelCard(t, localOnly) {
  const named = t.mode === 'named';
  return `<section class="card stack" style="margin-top:14px"><div class="hd"><h3>${ic('site', 'sm')} Remote address</h3></div>
    ${t.url ? `<div class="kv"><b>This PC's address from anywhere</b> <a href="${esc(t.url)}" target="_blank" rel="noopener" class="mono">${esc(t.url)}</a></div>` : ''}
    <p class="muted" style="margin:0">${named
      ? `Permanent address <b class="mono">https://${esc(t.hostname)}</b> (Cloudflare tunnel ${esc(t.tunnelId || '')}). It stays the same when the PC restarts.`
      : 'Now a free temporary address (Cloudflare quick tunnel): it changes every time the store PC restarts and is saved on its Desktop as <b>DFS camera link.txt</b>. For an address that never changes, connect a named tunnel on a domain in your free Cloudflare account:'}</p>
    ${t.error ? `<div class="note err">${esc(t.error)}</div>` : ''}
    ${t.runner ? '' : '<div class="note">This PC does not run the <b>DFS Camera Tunnel</b> task (only PCs set up with the installer do), so a saved address is used once the installer has run here.</div>'}
    ${named ? '' : `<ol class="stack" style="margin:0;padding-left:20px">
      <li>In the Cloudflare dashboard, add your domain if it is not there yet, then open <b>Zero Trust → Networks → Tunnels</b> and create a tunnel of type <b>Cloudflared</b> (any name).</li>
      <li>On the "Install and run a connector" step, copy the long token (the text after <span class="mono">--token</span> or <span class="mono">service install</span>). You do not need to run that command: this PC's tunnel task runs it.</li>
      <li>Add a <b>public hostname</b>, for example <span class="mono">cameras</span> on your domain, with service <b>HTTP</b> and URL <span class="mono">localhost:8080</span>. Paste the token and that hostname below.</li>
    </ol>`}
    <form class="stack" data-form="tunnel-save">
      <div class="formgrid"><label class="f">Public hostname<input name="hostname" value="${esc(t.hostname)}" placeholder="cameras.example.com" required class="mono" autocomplete="off"></label>
      <label class="f">Tunnel token<input type="password" name="token" ${named ? 'placeholder="Saved. Leave empty to keep it"' : 'placeholder="eyJhIjoi…" required'} autocomplete="off" class="mono"><small>Stored on this PC only (data/tunnel.json); never shown again or put in the installer.</small></label></div>
      ${localOnly ? '' : '<div class="note">You are connected through the tunnel: saving restarts it, so this page loses the connection for a moment. Open the new address after about a minute.</div>'}
      <div class="row"><button class="btn primary">${named ? 'Save changes' : 'Use permanent address'}</button>
        ${named ? '<button type="button" class="btn" data-act="tunnel-check">Check address</button><button type="button" class="btn ghost" data-act="tunnel-remove">Use a temporary address instead</button>' : ''}</div>
      <div id="tunnelcheck"></div>
    </form></section>`;
}
const tunnelSaved = (t, what) => {
  toast(t.restarted ? `${what} The tunnel restarts now; the address works in about a minute.` : `${what} It is used once the installer's tunnel task runs on this PC.`);
  install($('#sec'));
};
onForm('tunnel-save', async fd => tunnelSaved(await api('/setup/tunnel', { method: 'PUT', body: { hostname: fd.get('hostname'), token: fd.get('token') } }), 'Permanent address saved.'));
onAct('tunnel-check', async t => busy(t, async () => {
  const r = await api('/setup/tunnel/check', { body: {} });
  $('#tunnelcheck').innerHTML = `<div class="note ${r.ok ? 'info' : 'err'}">${esc(r.message)}</div>`;
}));
onAct('tunnel-remove', async () => {
  if (!confirm('Remove the permanent address? The PC goes back to a temporary address that changes on every restart. The saved token is deleted from this PC.')) return;
  tunnelSaved(await api('/setup/tunnel', { method: 'DELETE' }), 'Back to a temporary address.');
});

onAct('copy-install', t => copyText(t, $('#installcmd').textContent));

// ---------- updates (server/updater.js) ----------
const UPDATE_STATE = { queued: 'Update requested; it starts within a minute.', downloading: 'Downloading the update…', applying: 'Installing the update; the app restarts and this page reconnects.' };
let updatePoll = null;
async function updates(el, u) {
  u ||= await api('/updates');
  const st = u.status || {};
  const busyNow = !!UPDATE_STATE[st.state];
  el.innerHTML = `<section class="card stack"><div class="hd"><h3>${ic('refresh', 'sm')} Updates</h3></div>
    <div class="kv"><b>This PC's version</b> <span class="mono">${esc(u.current)}</span></div>
    <div class="kv"><b>Latest release</b> <span>${st.latest ? `<span class="mono">${esc(st.latest)}</span>${st.releaseUrl ? ` · <a href="${esc(st.releaseUrl)}" target="_blank" rel="noopener">release notes</a>` : ''}` : '<span class="muted">not checked yet</span>'}${st.checkedAt ? ` <span class="muted">(checked ${ago(st.checkedAt)})</span>` : ''}</span></div>
    ${st.updatedAt ? `<div class="kv"><b>Last update</b> <span>${esc(st.from || '')} → ${esc(st.current || u.current)}, ${fmt(st.updatedAt)}</span></div>` : ''}
    ${busyNow ? `<div class="note info"><span class="spin"></span> ${UPDATE_STATE[st.state]}</div>` : ''}
    ${st.error ? `<div class="note err">${esc(st.error)}</div>` : ''}
    ${!busyNow && st.available ? `<div class="note info"><b>Version ${esc(st.latest)} is available.</b> ${u.task ? (u.config.auto ? 'It installs by itself within a few minutes, or now:' : 'Automatic updates are off; install it now:') : ''}</div>` : ''}
    ${u.task ? '' : '<div class="note">This PC has no <b>DFS Camera Update</b> task, so it does not update itself. Store PCs get it from the installer: run the installer once more on PCs set up before updates existed. On a development copy, use <span class="mono">git pull</span>.</div>'}
    <label class="row" style="gap:8px"><input type="checkbox" data-chg="update-auto" ${u.config.auto ? 'checked' : ''} ${u.task ? '' : 'disabled'}> Install new versions automatically (within a few minutes of a release; the app restarts for about a minute)</label>
    <div class="row"><button class="btn" data-act="update-check">Check now</button>
      ${u.task && st.available && !busyNow ? '<button class="btn primary" data-act="update-apply">Update now</button>' : ''}</div>
    <p class="muted" style="margin:0">Every PC checks <a href="https://github.com/${esc(u.config.repo)}/releases" target="_blank" rel="noopener" class="mono">github.com/${esc(u.config.repo)}/releases</a> over the internet, wherever it is. A release is installed only when its signature matches this app's release key; if the new version does not start, the previous one is restored. Settings, cameras and passwords on each PC are kept.</p></section>`;
  clearTimeout(updatePoll);
  if (busyNow) updatePoll = setTimeout(() => { if (document.body.contains(el)) api('/updates').then(n => updates(el, n), () => updates(el, u)); }, 4000);
}
onChange('update-auto', async t => { await updates($('#sec'), await api('/updates', { method: 'PUT', body: { auto: t.checked } })); toast(t.checked ? 'Automatic updates on' : 'Automatic updates off: new versions are only reported'); });
onAct('update-check', async t => busy(t, async () => updates($('#sec'), await api('/updates/check', { body: {} }))));
onAct('update-apply', async t => {
  if (!confirm('Install the update now? The app restarts, so live view stops for about a minute.')) return;
  await busy(t, async () => updates($('#sec'), await api('/updates/apply', { body: {} })));
});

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
onAct('notif-test', async t => busy(t, async () => { await api('/notifications/test', { body: {} }); toast('Test alert sent to the configured channels'); }));
onForm('set-notif', async fd => { await api('/settings', { method: 'PUT', body: { notifications: { browser: fd.get('browser') === 'on', minSeverity: fd.get('minSeverity'), webhookUrl: fd.get('webhookUrl'), telegramToken: fd.get('telegramToken'), telegramChatId: fd.get('telegramChatId') } } }); await reload(); toast('Notification settings saved'); });

// ---------- sites ----------
function sites(el) {
  el.innerHTML = `<section class="card"><div class="hd"><h3>${S.sites.length} ${S.sites.length === 1 ? 'site' : 'sites'}</h3></div><div class="stack">${S.sites.map(s => `<form data-form="site" data-id="${s.id}" class="row"><span class="kpi" style="padding:0;border:0"><i>${ic('site', 'sm')}</i></span><input name="name" value="${esc(s.name)}" required style="flex:1" aria-label="Site name"><input name="address" value="${esc(s.address || '')}" placeholder="Address" style="flex:2" aria-label="Address"><span class="muted small">${camsOfSite(s.id).length} cameras · ${S.recorders.filter(r => r.siteId === s.id).length} recorders</span><button class="btn sm">Save</button>${S.sites.length > 1 ? `<button type="button" class="btn sm" data-act="site-move" data-id="${s.id}">Move to…</button>` : ''}<button type="button" class="iconbtn sm" data-act="site-del" data-id="${s.id}" aria-label="Delete">${ic('trash', 'sm')}</button></form>`).join('')}</div>
  <form data-form="site" class="row" style="margin-top:14px;border-top:1px solid var(--line);padding-top:14px"><input name="name" required placeholder="New site name" style="flex:1" aria-label="New site name"><input name="address" placeholder="Address" style="flex:2" aria-label="Address"><button class="btn primary">${ic('plus', 'sm')} Add site</button></form></section>`;
}
// A site deleted in another tab or window: refresh the list instead of leaving a row that cannot be saved.
const siteCall = (path, opts) => api(path, opts).catch(async e => {
  if (e.status !== 404) throw e;
  closeModal(); await reload(); drawShell(); window.dispatchEvent(new Event('hashchange'));
  throw new Error('That site was deleted elsewhere. The list is refreshed: add it again if you still need it.');
});
onForm('site', async (fd, f) => {
  const body = { name: fd.get('name'), address: fd.get('address') };
  if (f.dataset.id) await siteCall('/sites/' + f.dataset.id, { method: 'PUT', body }); else await api('/sites', { body });
  await reload(); drawShell(); toast('Site saved'); window.dispatchEvent(new Event('hashchange'));
});
onAct('site-move', t => {
  const from = siteOf(t.dataset.id);
  modal(`Move ${from.name}`, `<form data-form="site-move" data-id="${from.id}" class="stack"><p class="muted small">Its DVR/NVRs, cameras, alerts, cases, AI history, faces and alert rules go to the site you pick. The moved rules keep watching the moved cameras only; that site's own rules, settings and watchlist apply to them too from then on, so switch off a rule you then have twice. The emptied site keeps its settings and watchlist plates until you delete it.</p><label class="f">Move into<select name="to">${S.sites.filter(s => s.id !== from.id).map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label><div class="row"><button class="btn primary">Move</button></div></form>`);
});
onForm('site-move', async (fd, f) => {
  const r = await siteCall(`/sites/${f.dataset.id}/move`, { body: { to: fd.get('to') } });
  closeModal(); await reload(); drawShell(); toast(`Moved ${r.moved} items`); window.dispatchEvent(new Event('hashchange'));
});
// Deleting a site deletes everything of it (server: api.js, purge.js); "Move to…" first keeps it.
onAct('site-del', async t => {
  const s = siteOf(t.dataset.id), cams = camsOfSite(s.id).length, recs = S.recorders.filter(r => r.siteId === s.id).length;
  if (!confirm(`Delete ${s.name} and everything of it: ${cams} cameras, ${recs} DVR/NVRs, its settings, alert rules and watchlists, and all its alerts, clips, cases, AI history and faces? This cannot be undone. To keep them, use "Move to…" first.`)) return;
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
      <p class="muted" style="margin:0">A folder on this PC (the one running the app), for example on a larger drive. The current data is copied there and checked file by file, then the app switches to it at once, without a restart; the choice is kept across restarts. If anything fails, the app stays on the current folder.</p>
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
    <p class="muted" style="margin:0">Each camera that can raise an alert keeps its last seconds of video in memory, so a clip starts before what the AI saw and continues after it. Every alert gets a short <b>alert clip</b> of the incident and, when switched on below, an <b>extended video</b> of the full incident: the alert clip with the same time added before and after it, opened with the Extended video button under the alert's player. Both keep the AI's object marks, are saved as MP4 on this PC's storage and play on the alert's page and in Playback. Another alert on the same camera while it records gets its own alert clip and shares the extended video. It costs CPU and memory while buffering and encoding and, for a remote recorder, the stream's bandwidth all the time.</p>
    <div class="formgrid"><label class="f">Alert clip length (seconds)<input type="number" name="clipSeconds" min="15" max="30" value="${c.clipSeconds}">${hint('15 to 30 s: the incident scene shown with the alert')}</label>
      <label class="f">Seconds before the alert<input type="number" name="preSeconds" min="0" max="25" value="${c.preSeconds}">${hint('How much of the alert clip is from before what the AI saw')}</label>
      <label class="f">Extended video length (seconds)<input type="number" name="extendedSeconds" min="45" max="60" value="${c.extendedSeconds}">${hint('45 to 60 s: the full incident')}</label>
      <label class="ck" style="align-self:center"><span class="sw"><input type="checkbox" name="extended" ${c.extended ? 'checked' : ''}><span></span></span> Save the extended video</label>
      <label class="f">Video from<select name="stream"><option value="sub" ${c.stream !== 'main' ? 'selected' : ''}>Sub-stream (smaller, 6 fps)</option><option value="main" ${c.stream === 'main' ? 'selected' : ''}>Main stream (HD, 15 fps, smooth)</option></select></label>
      <label class="f">Keep clips (days)<input type="number" name="retentionDays" min="1" max="365" value="${c.retentionDays}" ${c.retentionLocked ? 'readonly title="Fixed on this server (CLIP_DAYS)"' : ''}>${c.retentionLocked ? hint(`Fixed at ${c.retentionDays} days on this server`) : ''}</label></div>
    <div class="row"><button class="btn primary">Save clip settings</button></div></form>`;
}
onForm('set-clips', async fd => {
  await api('/settings', { method: 'PUT', body: { clips: { enabled: fd.get('enabled') === 'on', preSeconds: fd.get('preSeconds'), clipSeconds: fd.get('clipSeconds'), extended: fd.get('extended') === 'on', extendedSeconds: fd.get('extendedSeconds'), stream: fd.get('stream'), retentionDays: fd.get('retentionDays') } } });
  await reload(); toast('Clip settings saved');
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
  if (!confirm(`Move the storage to ${c.dir}? The current data is copied there and checked first.`)) return;
  await startMove({ dir: c.dir, keepOld }, 'Moving the storage…');
});
onAct('storage-use', async t => {
  if (!confirm(`Use the data in ${t.dataset.v} from the next start of the app? Until then the app keeps using the current folder.`)) return;
  await busy(t, () => startMove({ dir: t.dataset.v, mode: 'use' }, 'Set: the app uses that folder after its next restart'));
});
onAct('storage-replace', async t => {
  if (!confirm(`Move the current data to ${t.dataset.v}? Its existing storage subfolders are kept aside in a replaced-… folder there, not deleted.`)) return;
  await busy(t, () => startMove({ dir: t.dataset.v, mode: 'replace', keepOld: t.dataset.keep === '1' }, 'Moving the storage…'));
});
onAct('storage-default', t => { $('form[data-form="storage-move"]').dir.value = t.dataset.v; });

// Folder picker: folders on the PC running the app (server/storage.js browse).
async function browseTo(p) {
  let r;
  try { r = await api('/storage/browse?path=' + encodeURIComponent(p)); } catch (e) {
    if (p) return browseTo(''); // a typed path that is not there: start from the drives
    toast(e.message, 'err'); return;
  }
  modal('Choose a folder', `<div class="stack">
    <div class="row"><button class="btn sm" data-act="storage-dir" data-p="${esc(r.parent ?? '')}" ${r.parent === null ? 'disabled' : ''}>${ic('prev', 'sm')} Up</button><code class="mono" style="flex:1;overflow-wrap:anywhere">${esc(r.path || 'This PC')}</code></div>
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

// ---------- security ----------
function security(el) {
  const s = S.settings.security;
  el.innerHTML = `<section class="card stack">${s.fromEnv ? '<div class="note info">The PIN or password is set by the APP_PASSWORD environment variable.</div>' : `
    <div class="note ${s.hasPassword ? 'info' : ''}">${s.hasPassword ? 'A login PIN or password is set. Everyone opening this console must sign in.' : '<b>No PIN or password set.</b> Devices on your local network can use this console without signing in; access from the internet (tunnel or port forward) stays locked until you set one.'}</div>
    <form data-form="set-pw" class="stack"><label class="f">New PIN or password<input type="password" name="pw" autocomplete="new-password" ${s.hasPassword ? '' : 'required'}><small>A PIN of 4 to 12 digits, or a password of at least 8 characters (any letters, digits or symbols). After 5 wrong tries, sign-in from that device pauses, longer each time.</small></label><div class="row"><button class="btn primary">${s.hasPassword ? 'Change PIN or password' : 'Set PIN or password'}</button>${s.hasPassword ? '<button type="button" class="btn" data-act="pw-remove">Remove PIN or password</button>' : ''}</div></form>`}
    <p class="muted small" style="margin:0">Camera and recorder passwords and API keys are stored in <span class="mono">database/db.json</span> in the storage folder (Settings → Local storage) on the server and are never sent to the browser. Protect that folder and serve the console over HTTPS (reverse proxy) for remote access.</p></section>`;
}
onForm('set-pw', async fd => { await api('/settings', { method: 'PUT', body: { security: { password: fd.get('pw') } } }); toast('Saved. You will be asked to sign in.'); setTimeout(() => location.reload(), 800); });
onAct('pw-remove', async () => { if (!confirm('Remove the login PIN or password? Access from the internet is then locked until you set one again.')) return; await api('/settings', { method: 'PUT', body: { security: { password: '' } } }); await reload(); window.dispatchEvent(new Event('hashchange')); });

// ---------- appearance ----------
function appearance(el) {
  const t = pref('theme') || 'system';
  el.innerHTML = `<section class="card stack"><div class="hd"><h3>Theme</h3></div><div class="seg">${['system', 'light', 'dark'].map(k => `<button class="${t === k ? 'on' : ''}" data-act="theme" data-v="${k}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div>
  <label class="ck"><span class="sw"><input type="checkbox" data-chg="pref-overlay" ${S.overlay ? 'checked' : ''}><span></span></span> Show AI boxes over live video</label></section>`;
}
onAct('theme', t => {
  pref('theme', t.dataset.v);
  const dark = t.dataset.v === 'dark' || (t.dataset.v === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  if (dark) document.documentElement.dataset.theme = 'dark'; else delete document.documentElement.dataset.theme;
  t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t));
});
onChange('pref-overlay', t => { S.overlay = t.checked; pref('overlay', t.checked); });

// ---------- audit ----------
async function audit(el) {
  const log = await api('/audit');
  el.innerHTML = `<section class="card">${log.map(a => `<div style="padding:7px 0;border-bottom:1px solid var(--line)"><span class="mono muted small">${fmt(a.t)}</span> · ${esc(a.msg)}</div>`).join('') || '<div class="empty">Changes appear here.</div>'}</section>`;
}
