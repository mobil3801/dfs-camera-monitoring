// Alert rule zones: per rule and camera, marked areas of the picture (rule.zones: { camId: [[[x, y], ...], ...] },
// polygons with corners as fractions 0-1 of the picture, top-left origin; drawn in the rule form,
// public/js/pages/rules.js). The rule's words can say what its zones are ("I marked the register zone"); a rule
// whose words say nothing about its zones, or say to watch only inside them, is judged only by what is inside them
// (the reading of its words says which: analyzer.js readRuleText zones, 'only' or 'named'; words that say so outright,
// "never detect anyone outside the marked zone", are 'only' whatever the model read: analyzer.js zonesOnly), and the
// server holds it to that too (analyzer.js boundZones: marks, matches, the trackers' cues and the looks at a movement
// outside them do not count; a person is in a zone where they stand, local-rules.js standsIn, a thing where its box
// reaches into one, touches).
// Numbering is optional, per camera
// (rule.zoneNums: the cameras whose zones are numbered, the rule form's "Number the zones"): there the zones are
// 1, 2, 3... in the order they were drawn, and the words can name them by number ("zone 1 is the register")
// (owner, 2026-12-16). A camera without zones is judged on its whole picture. The analyzer outlines the zones (when
// numbered, each with its number in a box at its top corner) on the copy of the frame it sends to the model (each
// distinct set of zones in its own color), fills each with a light tint of that color like a mask (owner, 2026-12-21:
// "Fill the light color of the zone area": the whole area of a zone shows, not only its edge) and names that color in
// the rule's text; stored frames and clips stay unmarked.
import { decode, encode, imageWork } from './motion.js';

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

// The distinct zone sets of these rules on one camera: [{ name, rgb, zones, numbered, ruleIds }], each with its
// outline color (the same zones numbered and not are two sets).
export function zoneGroups(rules, camId) {
  const groups = [];
  for (const r of rules) {
    const zones = r.zones?.[camId]; if (!zones?.length) continue;
    const numbered = !!r.zoneNums?.includes(camId), key = JSON.stringify([zones, numbered]);
    let g = groups.find(x => x.key === key);
    if (!g) { const [name, rgb] = COLORS[groups.length % COLORS.length]; groups.push(g = { key, name, rgb, zones, numbered, ruleIds: [] }); }
    g.ruleIds.push(r.id);
  }
  return groups;
}

// Where a zone's number is shown: at its top corner (the rule form's editor, rules.js, shows it there too).
const labelAt = z => z.reduce((a, p) => p[1] < a[1] ? p : a);

// Digits 0-9 as 3x5 pixel glyphs (rows top to bottom), for the zone numbers on the model's frame; and the letters of
// the names on the boxes drawn there (PERSON A, EMPLOYEE B, MERCHANDISE A, HAND 3 CASH 90%, CAR ABC1234: outlineZones
// marks; look-marks.js) with the percent sign, the question mark and the dash. A character without a glyph is a gap.
const GLYPHS = {
  A: ['010', '101', '111', '101', '101'], B: ['110', '101', '110', '101', '110'], C: ['011', '100', '100', '100', '011'],
  D: ['110', '101', '101', '101', '110'], E: ['111', '100', '110', '100', '111'], F: ['111', '100', '110', '100', '100'],
  G: ['011', '100', '101', '101', '011'], H: ['101', '101', '111', '101', '101'], I: ['111', '010', '010', '010', '111'],
  J: ['001', '001', '001', '101', '010'], K: ['101', '101', '110', '101', '101'], L: ['100', '100', '100', '100', '111'],
  M: ['101', '111', '111', '101', '101'], N: ['110', '101', '101', '101', '101'], O: ['010', '101', '101', '101', '010'],
  P: ['110', '101', '110', '100', '100'], Q: ['010', '101', '101', '111', '011'], R: ['110', '101', '110', '101', '101'],
  S: ['011', '100', '010', '001', '110'], T: ['111', '010', '010', '010', '010'], U: ['101', '101', '101', '101', '111'],
  V: ['101', '101', '101', '101', '010'], W: ['101', '101', '111', '111', '101'], X: ['101', '101', '010', '101', '101'],
  Y: ['101', '101', '010', '010', '010'], Z: ['111', '001', '010', '100', '111'],
  '%': ['101', '001', '010', '100', '101'], '?': ['110', '001', '010', '000', '010'], '-': ['000', '000', '111', '000', '000'],
  0: ['111', '101', '101', '101', '111'], 1: ['010', '110', '010', '010', '111'], 2: ['111', '001', '111', '100', '111'],
  3: ['111', '001', '111', '001', '111'], 4: ['101', '101', '111', '001', '001'], 5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'], 7: ['111', '001', '010', '010', '010'], 8: ['111', '101', '111', '101', '111'],
  9: ['111', '101', '111', '001', '111']
};
function fill(img, x0, y0, w, h, rgb) {
  for (let y = Math.max(0, y0); y < Math.min(img.height, y0 + h); y++) for (let x = Math.max(0, x0); x < Math.min(img.width, x0 + w); x++) {
    const o = (y * img.width + x) * 4; img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2];
  }
}
// A zone's number: black digits in a box of the zone's color with a black edge, at the zone's top corner, kept
// inside the picture.
function label(img, z, n, rgb) {
  const s = Math.max(3, Math.round(img.width / 200)), [w, h] = plateSize(String(n), s), [px, py] = labelAt(z);
  plate(img, String(n), px * img.width - w / 2, py * img.height - h / 2, s, rgb);
}
// Words as a plate: black glyphs, s pixels a dot, in a box of the color with a black edge, its top left corner at
// (x, y), kept inside the picture. plateSize: how large that box is.
const plateSize = (text, s) => [text.length * 4 * s - s + 2 * s, 5 * s + 2 * s];
function plate(img, text, x, y, s, rgb) {
  const [w, h] = plateSize(text, s), x0 = Math.round(Math.min(img.width - w - 1, Math.max(1, x))), y0 = Math.round(Math.min(img.height - h - 1, Math.max(1, y)));
  fill(img, x0 - 1, y0 - 1, w + 2, h + 2, [0, 0, 0]); fill(img, x0, y0, w, h, rgb);
  [...text].forEach((ch, i) => GLYPHS[ch]?.forEach((row, r) => [...row].forEach((bit, c) => { if (bit === '1') fill(img, x0 + s + (i * 4 + c) * s, y0 + s + r * s, s, s, [0, 0, 0]); })));
}
// A mark: a box ([x, y, w, h], fractions of the picture) outlined in its color on a black edge, with its words on a
// plate over its top left corner (under the box where there is no room over it). Small: the things marked are (a hand
// is 20 to 80 px of the frame), and the plate must not hide what is beside them.
// r: the part of the picture the box is a fraction of ([x, y, w, h] in pixels: one moment of a motion strip, tileRects);
// the whole picture without. The line and the letters go by that part's width (letters at least 2 px a dot there).
function mark(img, { box, rgb, text }, r = null) {
  const [rx, ry, rw, rh] = r || [0, 0, img.width, img.height];
  const t = Math.max(1, Math.round(rw / 500)), s = Math.max(r ? 2 : 1, Math.round(rw / 400));
  const x0 = rx + box[0] * rw, y0 = ry + box[1] * rh, x1 = rx + (box[0] + box[2]) * rw, y1 = ry + (box[1] + box[3]) * rh;
  const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  for (const [w, c] of [[t + 2, [0, 0, 0]], [t, rgb]]) corners.forEach((p, i) => line(img, p, corners[(i + 1) % 4], w, c));
  if (!text) return;
  const h = plateSize(text, s)[1], over = y0 - h - t - 2;
  plate(img, text, x0 - t, over >= 1 ? over : y1 + t + 2, s, rgb);
}

// A zone's area under a light tint of its color (TINT of the color over the picture, like a see-through mask): each
// row of the picture between the zone's edges (even-odd, as inZone below reads a zone).
const TINT = 0.22;
function tint(img, z, rgb) {
  const pts = z.map(p => [p[0] * img.width, p[1] * img.height]), ys = pts.map(p => p[1]);
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(img.height - 1, Math.ceil(Math.max(...ys))); y++) {
    const yc = y + 0.5, xs = [];
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > yc) !== (yj > yc)) xs.push(xi + (yc - yi) * (xj - xi) / (yj - yi));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) for (let x = Math.max(0, Math.round(xs[k])); x < Math.min(img.width, Math.round(xs[k + 1])); x++) {
      const o = (y * img.width + x) * 4;
      for (let c = 0; c < 3; c++) img.data[o + c] = Math.round(img.data[o + c] * (1 - TINT) + rgb[c] * TINT);
    }
  }
}
// The parts of a tiled picture (a motion strip: cols x rows pictures with pad pixels between them, stream.js
// STRIP_PAD), each as [x, y, w, h] in pixels, left to right and top to bottom.
function tileRects(img, { cols, rows, pad = 0 }) {
  const w = (img.width - (cols - 1) * pad) / cols, h = (img.height - (rows - 1) * pad) / rows;
  return Array.from({ length: cols * rows }, (_, i) => [(i % cols) * (w + pad), Math.floor(i / cols) * (h + pad), w, h]);
}

function line(img, [x0, y0], [x1, y1], t, rgb) {
  const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  for (let i = 0; i <= n; i++) {
    fill(img, Math.round(x0 + (x1 - x0) * i / n - t / 2), Math.round(y0 + (y1 - y0) * i / n - t / 2), t, t, rgb);
  }
}

// The frame with every group's zones filled with a light tint of its color (tint) and outlined in it (on a black
// edge, so it shows on any background), each with its number when the group's zones are numbered; and with the marks
// drawn on it ([{ box, rgb, text, tile? }]: what the server's own detectors found in the frame, each with its name:
// look-marks.js), in the same pass over the picture.
// tiles: the picture is a tiled one ({ cols, rows, pad }: a motion strip), and a mark with a tile (its number, from 0)
// has its box as fractions of that part.
// Without zones and marks, or when the frame cannot be decoded, the frame itself. Runs in image-worker.js (drawZones).
export function outlineZones(jpeg, groups, marks = [], tiles = null) {
  if (!groups.length && !marks.length) return jpeg;
  try {
    const img = decode(jpeg), t = Math.max(2, Math.round(img.width / 320)), parts = tiles ? tileRects(img, tiles) : [];
    for (const g of groups) for (const z of g.zones) tint(img, z, g.rgb);
    const edges = (rgb, w) => { for (const g of groups) for (const z of g.zones) z.forEach((p, i) => { const q = z[(i + 1) % z.length]; line(img, [p[0] * img.width, p[1] * img.height], [q[0] * img.width, q[1] * img.height], w, rgb || g.rgb); }); };
    edges([0, 0, 0], t + 2); edges(null, t);
    for (const g of groups) if (g.numbered) g.zones.forEach((z, i) => label(img, z, i + 1, g.rgb));
    for (const m of marks) mark(img, m, parts[m.tile] || null);
    return encode(img.data, img.width, img.height, 88);
  } catch { return jpeg; }
}

// outlineZones off the main thread (motion.js imageWork): decoding and encoding a 1280 px JPEG in JavaScript takes
// about half a second, and every AI look at a camera with zones needs one, which kept the whole server (pages, API)
// waiting. Should the worker fail, the outline is drawn here.
export async function drawZones(jpeg, groups, marks = [], tiles = null) {
  if (!groups.length && !marks.length) return jpeg;
  const plain = groups.map(g => ({ zones: g.zones, rgb: g.rgb, numbered: g.numbered }));
  const out = await imageWork({ jpeg, groups: plain, marks, tiles });
  return out?.jpeg ? Buffer.from(out.jpeg) : outlineZones(jpeg, plain, marks, tiles);
}

// Where a point ([x, y], fractions of the picture) is, in words for the model: "middle left (20%, 50%)" (the cash
// tracker's and the person tracker's reasons for a look, analyzer.js and people.js).
export const where = ([x, y]) => `${y < 0.33 ? 'top' : y < 0.67 ? 'middle' : 'bottom'} ${x < 0.33 ? 'left' : x < 0.67 ? 'center' : 'right'} (${Math.round(x * 100)}%, ${Math.round(y * 100)}%)`;
// Whether a point ([x, y]) lies inside a zone (a polygon of [x, y] corners), by ray casting.
export function inZone([x, y], z) {
  let inside = false;
  for (let i = 0, j = z.length - 1; i < z.length; j = i++) {
    const [xi, yi] = z[i], [xj, yj] = z[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Whether a box ([x, y, w, h], fractions of the picture) is inside a zone or partly inside it: a point of the box
// (its corners, its middle and a 5 by 5 grid of it) lies in the zone, or a corner of the zone lies in the box.
export function touches([x, y, w, h], z) {
  for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) if (inZone([x + w * i / 4, y + h * j / 4], z)) return true;
  return z.some(([px, py]) => px >= x && px <= x + w && py >= y && py <= y + h);
}

// What a rule's zones mean, as the model reads it ('' for a rule without zones on this camera): numbered zones each
// by its number. reading: what the rule's words make of its zones (analyzer.js readRuleText zones): 'only', the rule
// watches nothing but what is inside them; 'named', its words use a zone as a place and decide what it is for;
// without a reading (pending, failed) the model is given both and decides.
export function zoneText(g, reading = '') {
  if (!g) return '';
  const n = g.zones.length, many = n > 1, num = g.numbered, corners = z => z.map(p => `(${p[0]}, ${p[1]})`).join(' ');
  const marked = num
    ? `${many ? `${n} zones` : 'a zone'} for this rule on this camera, outlined in ${g.name} and filled with a light ${g.name} tint on the picture, numbered ${g.zones.map((z, i) => i + 1).join(', ')} in ${g.name} boxes at ${many ? 'their' : 'its'} top corner${many ? 's' : ''} (corners as x, y fractions of the picture: ${g.zones.map((z, i) => `zone ${i + 1}: ${corners(z)}`).join('; ')})`
    : `${many ? `${n} zones` : 'a zone'} for this rule on this camera, outlined in ${g.name} and filled with a light ${g.name} tint on the picture (corners as x, y fractions of the picture: ${g.zones.map(corners).join('; ')})`;
  const named = num ? `by its number, such as "zone 1", or by what it is, such as "the register zone"` : `by what it is, such as "the register zone"`;
  const them = many ? 'them' : 'it', zs = `zone${many ? 's' : ''}`;
  const asWords = `use the ${zs} exactly as the words say: that is where that thing or place is, and the rule's conditions about ${them} hold there.`;
  const inside = `judge this rule only by what is inside ${them}: what happens outside does not count, however clear it is, and no object outside is tied to it. A person is inside where they stand: their feet, or the lower half of their body, in the zone; a person who walks or stands beyond its edge, behind it or in front of it is outside, also when their head, an arm or their shadow reaches over the outline, and so is everyone on a street, a sidewalk or a neighbouring area the outline leaves out. A thing counts when part of it is inside. Never match this rule for a person outside, and never tie one to it.`;
  return `\n    Zones: the operator marked ${marked}. ` + (reading === 'only' ? `This rule watches only ${many ? 'these zones' : 'this zone'} on this camera: ${inside} The ${zs} of other rules are not this rule's.`
    : reading === 'named' ? `The rule's words name or describe ${many ? 'the zones' : 'the zone'} (${named}${many ? '' : ': with one zone that is this zone'}): ${asWords}`
    : `When the rule's words name or describe a zone (${named}${many ? '' : ': with one zone that is this zone'}), ${asWords} When the words say nothing about zones, ${inside}`);
}
