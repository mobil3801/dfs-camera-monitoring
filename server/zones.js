// Alert rule zones: per rule and camera, the areas of the picture the rule looks at (rule.zones:
// { camId: [[[x, y], ...], ...] }, polygons with corners as fractions 0-1 of the picture, top-left origin; drawn in
// the rule form, public/js/pages/rules.js). A camera without zones is judged on its whole picture. The analyzer
// outlines the zones on the copy of the frame it sends to the model (each distinct set of zones in its own color)
// and names that color in the rule's text; stored frames and clips stay unmarked.
import { Worker } from 'node:worker_threads';
import { decode, encode } from './motion.js';

const MAX_ZONES = 8, MAX_POINTS = 40;
const COLORS = [['yellow', [255, 230, 0]], ['cyan', [0, 229, 255]], ['magenta', [255, 0, 220]], ['lime green', [90, 255, 0]], ['orange', [255, 140, 0]], ['white', [255, 255, 255]]];
const frac = n => Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000;

// Zones as stored, from what the browser sent: only existing cameras, polygons of 3+ valid corners.
export function cleanZones(zones, camExists) {
  const out = {};
  for (const [camId, list] of Object.entries(zones && typeof zones === 'object' ? zones : {})) {
    if (!camExists(camId) || !Array.isArray(list)) continue;
    const polys = list.filter(Array.isArray)
      .map(p => p.filter(q => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite)).slice(0, MAX_POINTS).map(q => q.map(frac)))
      .filter(p => p.length >= 3).slice(0, MAX_ZONES);
    if (polys.length) out[camId] = polys;
  }
  return out;
}

// The distinct zone sets of these rules on one camera: [{ name, rgb, zones, ruleIds }], each with its outline color.
export function zoneGroups(rules, camId) {
  const groups = [];
  for (const r of rules) {
    const zones = r.zones?.[camId]; if (!zones?.length) continue;
    const key = JSON.stringify(zones);
    let g = groups.find(x => x.key === key);
    if (!g) { const [name, rgb] = COLORS[groups.length % COLORS.length]; groups.push(g = { key, name, rgb, zones, ruleIds: [] }); }
    g.ruleIds.push(r.id);
  }
  return groups;
}

function line(img, [x0, y0], [x1, y1], t, rgb) {
  const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  for (let i = 0; i <= n; i++) {
    const cx = Math.round(x0 + (x1 - x0) * i / n - t / 2), cy = Math.round(y0 + (y1 - y0) * i / n - t / 2);
    for (let y = Math.max(0, cy); y < Math.min(img.height, cy + t); y++) for (let x = Math.max(0, cx); x < Math.min(img.width, cx + t); x++) {
      const o = (y * img.width + x) * 4; img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2];
    }
  }
}

// The frame with every group's zones outlined in its color (on a black edge, so it shows on any background).
// Without zones, or when the frame cannot be decoded, the frame itself. Runs in image-worker.js (drawZones).
export function outlineZones(jpeg, groups) {
  if (!groups.length) return jpeg;
  try {
    const img = decode(jpeg), t = Math.max(2, Math.round(img.width / 320));
    const edges = (rgb, w) => { for (const g of groups) for (const z of g.zones) z.forEach((p, i) => { const q = z[(i + 1) % z.length]; line(img, [p[0] * img.width, p[1] * img.height], [q[0] * img.width, q[1] * img.height], w, rgb || g.rgb); }); };
    edges([0, 0, 0], t + 2); edges(null, t);
    return encode(img.data, img.width, img.height, 88);
  } catch { return jpeg; }
}

// outlineZones off the main thread: decoding and encoding a 1280 px JPEG in JavaScript takes about half a second,
// and every AI look at a camera with zones needs one, which kept the whole server (pages, API) waiting. One worker
// thread, started on first use; should it fail, the outline is drawn here.
let worker = null, seq = 0;
const waiting = new Map(); // id -> resolve
function imageWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./image-worker.js', import.meta.url));
  worker.unref();
  worker.on('message', ({ id, jpeg }) => { waiting.get(id)?.(Buffer.from(jpeg)); waiting.delete(id); });
  const fail = () => { worker = null; for (const done of waiting.values()) done(null); waiting.clear(); };
  worker.on('error', fail); worker.on('exit', fail);
  return worker;
}
export async function drawZones(jpeg, groups) {
  if (!groups.length) return jpeg;
  const plain = groups.map(g => ({ zones: g.zones, rgb: g.rgb }));
  const out = await new Promise(resolve => {
    const id = ++seq; waiting.set(id, resolve);
    try { imageWorker().postMessage({ id, jpeg, groups: plain }); } catch { waiting.delete(id); resolve(null); }
  });
  return out || outlineZones(jpeg, plain);
}

// What a rule's zones mean, as the model reads it ('' for a rule without zones on this camera).
export function zoneText(g) {
  if (!g) return '';
  const many = g.zones.length > 1;
  return `\n    Zone: judge this rule only by what is inside the area${many ? 's' : ''} the system outlined in ${g.name} on the picture (corners as x, y fractions of the picture: ${g.zones.map(z => z.map(p => `(${p[0]}, ${p[1]})`).join(' ')).join('; ')}). What happens outside ${many ? 'them' : 'it'} does not count for this rule, and no object outside is tied to it; a person or object partly inside counts.`;
}
