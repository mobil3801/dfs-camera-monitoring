// Settings hub: AI models (OpenRouter), store PC install, updates, notifications, sites, local storage, security,
// appearance, audit log.
import { $, esc, ic, S, api, reload, onAct, onChange, onForm, toast, fmt, ago, pref, busy, camsOfSite, copyText, modal, closeModal } from '../core.js';
import { setTop, drawShell } from '../app.js';

const SECTIONS = [
  ['ai', 'AI models (OpenRouter)', 'API key, vision model, analysis frequency and cost controls', 'ai'],
  ['devices', 'DVR / NVR & Cameras', 'Connect recorders and cameras, streams and per-camera AI', 'recorder'],
  ['install', 'Install on a store PC', 'One-click installer for a Windows PC on the DVR/NVR network, with remote access', 'download'],
  ['updates', 'Updates', 'Version of this PC and automatic updates from GitHub', 'refresh'],
  ['notifications', 'Notifications', 'Browser, webhook and Telegram alert channels', 'bell'],
  ['sites', 'Sites', 'Locations, their recorders and cameras', 'site'],
  ['storage', 'Local storage', 'Folder for alert images, videos, recordings, logs and the database', 'folder'],
  ['security', 'Security', 'Login password for this console', 'shield'],
  ['appearance', 'Appearance', 'Theme and display preferences', 'palette'],
  ['audit', 'Audit log', 'Changes made in this console', 'log']
];
let models = null;

export default {
  title: 'Settings',
  async render(view, [sec]) {
    if (sec === 'devices') { location.hash = '#devices'; return; }
    const meta = SECTIONS.find(s => s[0] === sec);
    setTop({ title: meta ? meta[1] : 'Settings', crumb: meta ? 'Settings' : '' });
    if (!meta) { view.innerHTML = `<div class="setlist">${SECTIONS.map(([k, t, d, i]) => `<a href="#${k === 'devices' ? 'devices' : 'settings/' + k}"><i>${ic(i)}</i><span><b>${t}</b><small>${d}</small></span></a>`).join('')}</div>`; return; }
    view.innerHTML = `<div style="max-width:980px"><a href="#settings" class="btn sm ghost" style="margin-bottom:10px">${ic('prev', 'sm')} Settings</a><div id="sec"></div></div>`;
    await ({ ai, install, updates, notifications, sites, storage, security, appearance, audit })[sec]($('#sec'));
  }
};

// ---------- AI ----------
async function ai(el) {
  const o = S.settings.openrouter, a = S.settings.analysis;
  const aiCams = S.cameras.filter(c => c.ai?.enabled);
  el.innerHTML = `<form data-form="set-ai" class="stack">
  <section class="card stack"><div class="hd"><h3>${ic('ai', 'sm')} OpenRouter</h3><span class="sp"></span><a class="btn sm" href="https://openrouter.ai/keys" target="_blank" rel="noopener">Get an API key ↗</a></div>
    <p class="muted" style="margin:0">One OpenRouter key gives access to hundreds of models (Google Gemini, OpenAI GPT, Anthropic Claude, Qwen-VL, Llama, Mistral…). Camera analysis needs a model that accepts <b>images</b>.</p>
    <label class="f">API key<input type="password" name="apiKey" value="${esc(o.apiKey)}" placeholder="sk-or-v1-…" autocomplete="off">${o.keyFromEnv ? '<small>Currently read from the OPENROUTER_API_KEY environment variable. A key saved here takes priority.</small>' : '<small>Stored on this server only (database/db.json in the storage folder, Settings → Local storage); the browser only sees the last 4 characters.</small>'}</label>
    <div class="formgrid"><label class="f">Vision model (camera analysis, Ask AI on a camera)<input name="model" list="mlist" value="${esc(o.model)}" required class="mono"></label>
      <label class="f">Text model (search re-rank, reports, site-wide Ask AI) <small>empty = same model</small><input name="chatModel" list="mlist-all" value="${esc(o.chatModel)}" class="mono" placeholder="(same as vision model)"></label></div>
    <datalist id="mlist"></datalist><datalist id="mlist-all"></datalist>
    <div id="mbrowse"><div class="row"><button type="button" class="btn sm" data-act="models-load">${ic('refresh', 'sm')} Browse models</button><span class="muted small">Loads the live model list with prices from OpenRouter.</span></div></div>
    <div class="formgrid"><label class="f">Max output tokens<input type="number" name="maxTokens" min="100" value="${o.maxTokens}"></label><label class="f">Temperature<input type="number" name="temperature" min="0" max="2" step="0.1" value="${o.temperature}"></label>
      <label class="f">HTTP-Referer sent to OpenRouter<input name="referer" value="${esc(o.referer)}"></label></div>
    <label class="ck"><input type="checkbox" name="jsonMode" ${o.jsonMode ? 'checked' : ''}> Ask the model for strict JSON (response_format). Automatically retried without it if a model does not support it.</label>
    <div id="ortest"></div>
    <div class="row"><button type="button" class="btn" data-act="or-test">${ic('check', 'sm')} Test key and model</button></div></section>
  <section class="card stack"><div class="hd"><h3>${ic('cameras', 'sm')} Camera analysis</h3></div>
    <label class="ck"><span class="sw"><input type="checkbox" name="enabled" ${a.enabled ? 'checked' : ''}><span></span></span> AI analysis running (master switch for all cameras)</label>
    <div class="formgrid"><label class="f">Default interval per camera (s)<input type="number" name="defaultIntervalSec" min="5" value="${a.defaultIntervalSec}"></label>
      <label class="f">Max AI calls at the same time<input type="number" name="maxConcurrent" min="1" max="10" value="${a.maxConcurrent}"></label>
      <label class="f">Frame width sent to AI (px)<input type="number" name="frameWidth" min="320" max="1920" step="64" value="${a.frameWidth}"></label>
      <label class="f">Keep frames and observations (days)<input type="number" name="retentionDays" min="1" max="90" value="${a.retentionDays}"></label></div>
    <label class="ck"><span class="sw"><input type="checkbox" name="motionGate" ${a.motionGate ? 'checked' : ''}><span></span></span> Motion gate: skip AI calls while the scene is unchanged</label>
    <div class="formgrid"><label class="f">Motion threshold (% of image changed)<input type="number" name="motionThreshold" min="0.5" max="50" step="0.5" value="${a.motionThreshold}"></label><label class="f">Heartbeat: analyze at least every (s)<input type="number" name="heartbeatSec" min="30" value="${a.heartbeatSec}"></label></div>
    <div class="note info"><b>Cost estimate:</b> ${aiCams.length} camera${aiCams.length === 1 ? '' : 's'} with AI on. Worst case (constant motion) that is up to <b id="est">${aiCams.reduce((s, c) => s + Math.floor(86400 / (c.ai.intervalSec || a.defaultIntervalSec)), 0).toLocaleString()}</b> calls a day; with the motion gate, quiet scenes cost one call per heartbeat. Check real spend in Analytics → OpenRouter usage.</div></section>
  <div class="row"><button class="btn primary">Save AI settings</button></div></form>`;
  if (models) fillModels();
}
function fillModels(filter = '', visionOnly = true) {
  const list = models.filter(m => (!visionOnly || m.vision) && (!filter || (m.id + ' ' + m.name).toLowerCase().includes(filter.toLowerCase())));
  $('#mlist').innerHTML = models.filter(m => m.vision).map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
  $('#mlist-all').innerHTML = models.map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
  const price = m => m.promptPrice || m.completionPrice ? `$${m.promptPrice.toFixed(2)} / $${m.completionPrice.toFixed(2)}` : 'free';
  $('#mbrowse').innerHTML = `<div class="row" style="margin-bottom:8px"><input id="mfilter" placeholder="Filter models (gemini, gpt, claude, qwen…)" value="${esc(filter)}" style="flex:1" data-chg="models-filter"><label class="ck"><input type="checkbox" id="mvision" ${visionOnly ? 'checked' : ''} data-chg="models-filter"> Vision only</label><span class="muted small">${list.length} models</span></div>
  <div class="tablewrap" style="max-height:300px;overflow:auto;border:1px solid var(--line);border-radius:10px"><table><thead><tr><th>Model</th><th>Input / output per 1M tokens</th><th>Context</th><th></th></tr></thead><tbody>${list.slice(0, 300).map(m => `<tr><td><b>${esc(m.name)}</b><br><span class="mono muted small">${esc(m.id)}</span>${m.vision ? ' <span class="pill accent">vision</span>' : ''}</td><td class="mono small">${price(m)}</td><td class="mono small">${(m.context || 0).toLocaleString()}</td><td style="white-space:nowrap">${m.vision ? `<button type="button" class="btn sm" data-act="model-use" data-v="${esc(m.id)}" data-k="model">Use for cameras</button> ` : ''}<button type="button" class="btn sm" data-act="model-use" data-v="${esc(m.id)}" data-k="chatModel">Use for text</button></td></tr>`).join('')}</tbody></table></div>`;
}
onAct('models-load', async t => busy(t, async () => { models = await api('/openrouter/models'); fillModels(); }));
onChange('models-filter', () => fillModels($('#mfilter').value, $('#mvision').checked));
document.addEventListener('input', e => { if (e.target.id === 'mfilter' && models) { const v = e.target.value, pos = e.target.selectionStart; fillModels(v, $('#mvision').checked); const f = $('#mfilter'); f.focus(); f.setSelectionRange(pos, pos); } });
onAct('model-use', t => { const f = $('form[data-form="set-ai"]'); f[t.dataset.k].value = t.dataset.v; toast(`${t.dataset.k === 'model' ? 'Vision' : 'Text'} model set to ${t.dataset.v}. Save to apply.`); });
onAct('or-test', async t => {
  const f = t.form, out = $('#ortest');
  await busy(t, async () => {
    const r = await api('/openrouter/test', { body: { apiKey: f.apiKey.value, model: f.model.value } });
    out.innerHTML = r.ok ? `<div class="note info">✓ Key works${r.key?.label ? ` (${esc(r.key.label)})` : ''}. Model <span class="mono">${esc(r.model)}</span> replied “${esc(String(r.reply).trim().slice(0, 40))}”.${r.key?.limit != null ? ` Credit limit $${r.key.limit}, used $${Number(r.key.usage || 0).toFixed(2)}.` : r.key?.usage != null ? ` Used $${Number(r.key.usage).toFixed(2)}.` : ''}</div>` : `<div class="note err">${esc(r.error)}</div>`;
  });
});
onForm('set-ai', async fd => {
  const b = Object.fromEntries(fd);
  await api('/settings', { method: 'PUT', body: {
    openrouter: { apiKey: b.apiKey, model: b.model.trim(), chatModel: (b.chatModel || '').trim(), maxTokens: b.maxTokens, temperature: b.temperature, referer: b.referer, jsonMode: fd.get('jsonMode') === 'on' },
    analysis: { enabled: fd.get('enabled') === 'on', motionGate: fd.get('motionGate') === 'on', defaultIntervalSec: b.defaultIntervalSec, maxConcurrent: b.maxConcurrent, frameWidth: b.frameWidth, retentionDays: b.retentionDays, motionThreshold: b.motionThreshold, heartbeatSec: b.heartbeatSec }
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
      <li>When it finishes, the console opens at <span class="mono">http://localhost:8080</span> (shortcut on the Desktop). Set a password in Settings → Security, add the OpenRouter key, then add the DVR/NVR by its local IP (for example 192.168.0.110, port 554).</li>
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
    ${!busyNow && st.available ? `<div class="note info"><b>Version ${esc(st.latest)} is available.</b> ${u.task ? (u.config.auto ? 'It installs tonight at 03:00, or now:' : 'Automatic updates are off; install it now:') : ''}</div>` : ''}
    ${u.task ? '' : '<div class="note">This PC has no <b>DFS Camera Update</b> task, so it does not update itself. Store PCs get it from the installer: run the installer once more on PCs set up before updates existed. On a development copy, use <span class="mono">git pull</span>.</div>'}
    <label class="row" style="gap:8px"><input type="checkbox" data-chg="update-auto" ${u.config.auto ? 'checked' : ''} ${u.task ? '' : 'disabled'}> Install new versions automatically (every night at 03:00 and after the PC starts)</label>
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
  el.innerHTML = `<form data-form="set-notif" class="stack"><section class="card stack">
    <div class="row"><b style="flex:1;font-weight:550">Browser notifications <span class="muted small">(desktop pop-ups while this tab is in the background)</span></b><button type="button" class="btn sm" data-act="notif-perm">${'Notification' in window ? (Notification.permission === 'granted' ? 'Allowed in this browser' : 'Allow in this browser') : 'Not supported'}</button><label class="sw"><input type="checkbox" name="browser" ${n.browser ? 'checked' : ''} aria-label="Browser notifications"><span></span></label></div>
    <label class="f">Send alerts at or above<select name="minSeverity">${['info', 'warning', 'critical'].map(s => `<option ${n.minSeverity === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
    <label class="f">Webhook URL <small>JSON POST for every alert (Slack/Discord bridges, Home Assistant, n8n, Zapier…)</small><input name="webhookUrl" type="url" value="${esc(n.webhookUrl)}" placeholder="https://example.com/hooks/cameras"></label>
    <div class="formgrid"><label class="f">Telegram bot token <small>from @BotFather</small><input type="password" name="telegramToken" value="${esc(n.telegramToken)}" autocomplete="off"></label><label class="f">Telegram chat ID<input name="telegramChatId" value="${esc(n.telegramChatId)}"></label></div>
    <small class="muted">Telegram alerts include the snapshot.</small>
    <div class="row"><button class="btn primary">Save</button><button type="button" class="btn" data-act="notif-test">Send test alert</button></div></section></form>`;
}
onAct('notif-perm', async t => { if ('Notification' in window) { const p = await Notification.requestPermission(); t.textContent = p === 'granted' ? 'Allowed in this browser' : 'Blocked in this browser'; } });
onAct('notif-test', async t => busy(t, async () => { await api('/notifications/test', { body: {} }); toast('Test alert sent to the configured channels'); }));
onForm('set-notif', async fd => { await api('/settings', { method: 'PUT', body: { notifications: { browser: fd.get('browser') === 'on', minSeverity: fd.get('minSeverity'), webhookUrl: fd.get('webhookUrl'), telegramToken: fd.get('telegramToken'), telegramChatId: fd.get('telegramChatId') } } }); await reload(); toast('Notification settings saved'); });

// ---------- sites ----------
function sites(el) {
  el.innerHTML = `<section class="card"><div class="hd"><h3>${S.sites.length} sites</h3></div><div class="stack">${S.sites.map(s => `<form data-form="site" data-id="${s.id}" class="row"><span class="kpi" style="padding:0;border:0"><i>${ic('site', 'sm')}</i></span><input name="name" value="${esc(s.name)}" required style="flex:1" aria-label="Site name"><input name="address" value="${esc(s.address || '')}" placeholder="Address" style="flex:2" aria-label="Address"><span class="muted small">${camsOfSite(s.id).length} cameras · ${S.recorders.filter(r => r.siteId === s.id).length} recorders</span><button class="btn sm">Save</button><button type="button" class="iconbtn sm" data-act="site-del" data-id="${s.id}" aria-label="Delete">${ic('trash', 'sm')}</button></form>`).join('')}</div>
  <form data-form="site" class="row" style="margin-top:14px;border-top:1px solid var(--line);padding-top:14px"><input name="name" required placeholder="New site name" style="flex:1" aria-label="New site name"><input name="address" placeholder="Address" style="flex:2" aria-label="Address"><button class="btn primary">${ic('plus', 'sm')} Add site</button></form></section>`;
}
onForm('site', async (fd, f) => {
  const body = { name: fd.get('name'), address: fd.get('address') };
  if (f.dataset.id) await api('/sites/' + f.dataset.id, { method: 'PUT', body }); else await api('/sites', { body });
  await reload(); drawShell(); toast('Site saved'); window.dispatchEvent(new Event('hashchange'));
});
onAct('site-del', async t => { if (!confirm('Delete this site?')) return; await api('/sites/' + t.dataset.id, { method: 'DELETE' }); await reload(); drawShell(); window.dispatchEvent(new Event('hashchange')); });

// ---------- local storage (server/storage.js) ----------
const MOVING = { copying: 'Copying files', switching: 'Switching to the new folder' };
let storagePoll = null;
async function storage(el, st) {
  st ||= await api('/storage');
  const j = st.job, moving = !!(j && MOVING[j.state]);
  el.innerHTML = `<section class="card stack"><div class="hd"><h3>${ic('folder', 'sm')} Storage folder</h3></div>
    <div class="row" style="align-items:center"><code class="mono" style="flex:1;overflow-wrap:anywhere">${esc(st.dir)}</code>${st.isDefault ? '<span class="pill">default</span>' : ''}</div>
    <p class="muted" style="margin:0">Everything the app records is saved here on this PC as soon as it happens, each kind in its own subfolder: ${st.totalText} in use${st.freeText ? `, ${st.freeText} free of ${st.diskText} on this drive` : ''}. Files are written to a temporary name and renamed when complete, and an existing file is never overwritten, so a crash or power cut cannot leave half a file.</p>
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
      <label class="f">New folder<div class="row"><input name="dir" class="mono" style="flex:1" required placeholder="${esc(st.dir)}" autocomplete="off"><button type="button" class="btn" data-act="storage-browse">${ic('folder', 'sm')} Browse</button>${st.isDefault ? '' : `<button type="button" class="btn ghost" data-act="storage-default" data-v="${esc(st.defaultDir)}">Default folder</button>`}</div></label>
      <label class="ck"><input type="checkbox" name="removeOld"> Remove the files from the current folder after they are copied and checked (otherwise the old copy stays as a backup)</label>
      <div id="storagecheck"></div>
      <div class="row"><button class="btn primary">Move storage</button></div></form>`}</section>`;
  clearTimeout(storagePoll);
  if (moving) storagePoll = setTimeout(() => { if (document.body.contains(el)) api('/storage').then(n => storage(el, n), () => storage(el, st)); }, 1000);
}
// Alert video clips (server/clips.js), saved in the videos subfolder.
function clipsCard() {
  const c = S.settings.clips;
  return `<form data-form="set-clips" class="card stack" style="margin-top:14px"><div class="hd"><h3>${ic('playback', 'sm')} Alert video clips</h3></div>
    <label class="ck"><span class="sw"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}><span></span></span> Record a video clip of every alert</label>
    <p class="muted" style="margin:0">From the moment the alert is raised, the camera's live video is recorded and saved as an MP4 that plays on the alert's page. Another alert on the same camera while it records joins that clip and extends it (up to 60 s). It costs CPU while encoding and, for a remote recorder, the stream's bandwidth while recording.</p>
    <div class="formgrid"><label class="f">Clip length (seconds)<input type="number" name="seconds" min="5" max="60" value="${c.seconds}"></label>
      <label class="f">Video from<select name="stream"><option value="sub" ${c.stream === 'sub' ? 'selected' : ''}>Sub-stream (smaller files)</option><option value="main" ${c.stream === 'main' ? 'selected' : ''}>Main stream (sharper)</option></select></label>
      <label class="f">Keep clips (days)<input type="number" name="retentionDays" min="1" max="365" value="${c.retentionDays}"></label></div>
    <div class="row"><button class="btn primary">Save clip settings</button></div></form>`;
}
onForm('set-clips', async fd => {
  await api('/settings', { method: 'PUT', body: { clips: { enabled: fd.get('enabled') === 'on', seconds: fd.get('seconds'), stream: fd.get('stream'), retentionDays: fd.get('retentionDays') } } });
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
