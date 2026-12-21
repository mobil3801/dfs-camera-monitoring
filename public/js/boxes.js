// Geometry of boxes ([x, y, w, h], fractions of a picture, top-left origin), shared by the pages and the server
// (server/analyzer.js imports it, as it does time.js).

// Whether a box's center lies in the region.
export const centerIn = (b, r) => { const x = b[0] + b[2] / 2, y = b[1] + b[3] / 2; return x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]; };

// How much two boxes overlap: their common area as a part of the area they cover together (0 apart, 1 the same box).
export const overlap = (a, b) => {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]), h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  return w <= 0 || h <= 0 ? 0 : w * h / (a[2] * a[3] + b[2] * b[3] - w * h);
};

// A model's box as stored (server/analyzer.js: its objects, bank notes and plates): [x, y, w, h] as fractions of the
// picture (a value over 1 is read as 0-1000, as some models give them), or null when it is not one. Asked for
// [x, y, w, h], some models give two corners [x1, y1, x2, y2] instead, for some boxes or all of them
// (google/gemma-3-27b-it on the live MOBIL cameras, 2026-12-20: about two thirds of its boxes ran past the picture
// as [x, y, w, h]). A box that runs past the picture by more than PAST as [x, y, w, h] but is one as corners is read as
// corners; so is every box that is one as corners in a reply whose boxes are corners (cornerBoxes).
const PAST = 0.05;
const quad = b => Array.isArray(b) && b.length === 4 && b.every(n => typeof n === 'number' && Number.isFinite(n)) ? b.map(n => Math.max(0, Math.min(1, n > 1 ? n / 1000 : n))) : null;
const runsPast = q => q[0] + q[2] > 1 + PAST || q[1] + q[3] > 1 + PAST;
const asCorners = q => q[2] > q[0] && q[3] > q[1];
// A box a part k (0-1) of the way from box a to box b: where a mark is drawn between two of its places (the live
// tiles' glide and the clips: core.js markBetween; the AI's motion strip: server/track.js peopleAt).
export const between = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);
// A hand's box as it is drawn (the live tiles and clips: core.js drawBoxes; the AI's picture: server/look-marks.js):
// the palm detector's box is the palm's alone, so the drawn one is HAND_BOX times as large around the same middle,
// enough for the fingers and no more (owner, 2026-12-21: a box is as large as what it marks; it was 1.5).
export const HAND_BOX = 1.2;
export const handBox = ([x, y, w, h], k = HAND_BOX) => [x + w / 2 - w * k / 2, y + h / 2 - h * k / 2, w * k, h * k];
export function normBox(b, corners = false) {
  const q = quad(b);
  return !q ? null : asCorners(q) && (corners || runsPast(q)) ? [q[0], q[1], q[2] - q[0], q[3] - q[1]] : q;
}
// Whether one reply's boxes are corners: some of them run past the picture as [x, y, w, h] and are boxes as corners,
// and none is a box only as [x, y, w, h] (a reply that mixes the two is read box by box).
export function cornerBoxes(boxes) {
  const qs = boxes.map(quad).filter(Boolean);
  return qs.some(q => runsPast(q) && asCorners(q)) && !qs.some(q => !asCorners(q) && !runsPast(q));
}
