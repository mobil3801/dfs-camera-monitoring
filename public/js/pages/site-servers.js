// Administrator-only per-site VPS connection and one-click installation.
import { $, esc, api, ago, toast } from '../core.js';

let refreshTimer;
export function stopSiteServers() { clearInterval(refreshTimer); }
const stateText = e => !e ? 'Central server' : e.status === 'revoked' ? 'Revoked' : e.active && !e.online ? 'Offline — no cloud fallback' : e.active && e.online ? (e.status === 'ready' ? 'Dedicated VPS online' : 'Local model unavailable') : e.status;
function rows(items) {
  return items.map(s => {
    const e = s.server, setting = e ? `${esc(e.host)}:${e.port} · ${esc(e.model)}` : 'Uses the current central server';
    return `<tr><td data-l="Site"><b>${esc(s.name)}</b><div class="muted small">${s.cameras} cameras</div></td>
      <td data-l="Server">${setting}</td><td data-l="State"><span class="pill ${e?.active && e.online && e.status === 'ready' ? 'ok' : e ? 'warning' : ''}">${esc(stateText(e))}</span>
      ${e?.lastSeen ? `<div class="muted small">Last contact ${esc(ago(e.lastSeen))}</div>` : ''}</td>
      <td data-l="Camera status">${e?.cameras ? Object.values(e.cameras).filter(c => c.status === 'live').length + ' live / ' + s.cameras + ' configured' : '—'}</td>
      <td data-l="Action">${e?.status === 'revoked' ? `<button class="btn sm" data-resume="${esc(s.id)}" ${e.resumeAt > Date.now() ? 'disabled' : ''}>Resume central</button>` :
      e ? `<button class="btn sm" data-revoke="${esc(s.id)}" ${e.status === 'installing' ? 'disabled' : ''}>Revoke</button>` : ''}</td></tr>
      ${e?.detail ? `<tr><td colspan="5" class="muted small">${esc(e.detail)}</td></tr>` : ''}`;
  }).join('');
}
export async function renderSiteServers(el) {
  stopSiteServers();
  const items = await api('/admin/site-servers');
  el.innerHTML = `<div class="stack">
    <section class="card"><div class="hd"><h3>Site servers</h3><button type="button" class="btn sm" id="edge-refresh">Refresh</button></div>
      <div class="tablewrap"><table class="rtable"><thead><tr><th>Site</th><th>VPS / model</th><th>Status</th><th>Cameras</th><th></th></tr></thead><tbody id="edge-rows">${rows(items)}</tbody></table></div>
    </section>
    <section class="card"><div class="hd"><h3>Connect a dedicated VPS</h3></div>
      <form id="edge-form" class="stack">
        <div class="muted small">Use a Linux VPS with root SSH key access. Confirm its SSH host public key through your VPS provider's console before connecting. The private key is used for this operation only and is never stored by DFS Camera Monitoring.</div>
        <div class="formgrid">
          <label>Site<select name="siteId" required>${items.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select></label>
          <label>VPS host or IP<input name="host" required placeholder="server.example.com" autocomplete="off"></label>
          <label>SSH port<input name="port" type="number" value="22" min="1" max="65535" required></label>
          <label>SSH username<input name="user" value="root" required autocomplete="off"></label>
          <label>Central console HTTPS address<input name="origin" type="url" value="${esc(location.origin)}" required></label>
          <label>Local Ollama vision model<input name="model" required placeholder="Enter a vision-capable model tag"></label>
        </div>
        <label>Verified SSH host public key<textarea name="hostKey" rows="2" required placeholder="ssh-ed25519 AAAA…"></textarea></label>
        <label>SSH private key<textarea name="privateKey" rows="5" spellcheck="false" autocomplete="off" required placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></label>
        <p class="muted small">Installation sets up the existing motion, people, hand, cash and tracking models, FFmpeg streaming and a local vision runtime. The selected site starts using the VPS only after it connects. A disconnected dedicated server does not automatically fall back to paid AI.</p>
        <div class="row"><button type="button" class="btn" id="edge-test">Test connection</button><button type="submit" class="btn primary" id="edge-install" disabled>Install all local detection services</button></div>
        <div role="status" class="small" id="edge-result"></div>
      </form></section></div>`;
  const form = $('#edge-form', el), result = $('#edge-result', el), test = $('#edge-test', el), install = $('#edge-install', el);
  let tested = null;
  const body = () => Object.fromEntries(new FormData(form));
  const signature = () => JSON.stringify(body());
  form.addEventListener('input', () => { tested = null; install.disabled = true; });
  const refresh = async () => { const list = await api('/admin/site-servers'); if (el.isConnected) $('#edge-rows', el).innerHTML = rows(list); };
  $('#edge-refresh', el).onclick = () => refresh().catch(e => toast(e.message, 'error'));
  test.onclick = async () => {
    if (!form.reportValidity()) return;
    tested = null; install.disabled = true; test.disabled = true; result.textContent = 'Testing the pinned SSH connection…';
    const same = signature();
    try {
      const r = await api('/admin/site-servers/test', { body: body() });
      if (same === signature()) { tested = same; install.disabled = false; }
      result.textContent = 'Connection verified: ' + r.hardware.replace(/\n/g, ' · ');
    } catch (e) { result.textContent = e.message; }
    finally { test.disabled = false; }
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (!tested || signature() !== tested || !form.reportValidity()) return;
    install.disabled = true; test.disabled = true; result.textContent = 'Starting installation…';
    try {
      await api('/admin/site-servers/install', { body: body() });
      result.textContent = 'Installation started. The status above updates as the VPS connects. Model downloads can take several minutes or longer.';
      form.elements.privateKey.value = ''; tested = null; await refresh();
    } catch (err) { result.textContent = err.message; install.disabled = false; }
    finally { test.disabled = false; }
  };
  $('#edge-rows', el).onclick = async e => {
    const btn = e.target.closest('button'); if (!btn) return;
    const id = btn.dataset.revoke || btn.dataset.resume; if (!id) return;
    if (!confirm(btn.dataset.revoke ? 'Revoke this site worker? It will not automatically fall back to central monitoring.' : 'Resume processing on the central server? This may use your configured paid AI provider.')) return;
    btn.disabled = true;
    try { await api('/admin/site-servers/' + (btn.dataset.revoke ? 'revoke' : 'resume-central'), { body: { siteId: id } }); await refresh(); }
    catch (err) { toast(err.message, 'error'); btn.disabled = false; }
  };
  refreshTimer = setInterval(() => { if (el.isConnected) refresh().catch(() => {}); else stopSiteServers(); }, 5000);
}
