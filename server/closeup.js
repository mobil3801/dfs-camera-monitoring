// The bank note close-up (settings.analysis.cashZoom, on by default; analyzer.js cashCloseUp and analyze): the
// geometry and the prompt words of it, apart from the server so the tests can check them alone.
// On a camera an alert rule with tracked objects watches (rules-catalog.js `track`: cash, for the Suspicious cash
// movement rule), a look while someone may be at the counter carries a second picture: the cash area (cashArea)
// cut from the camera's own full-size video at the frame's moment. The AI frame is the picture shrunk to the frame
// width, where a bill in a hand is a few dozen pixels; in the close-up it is as sharp as the camera records it and
// at least as wide as the AI frame. The model lists every bank note it sees there (closeUpText: "banknotes", with
// boxes in the close-up), which the server puts back on the frame (toFrame) as the rule's cash marks.
// Bank notes are found by the vision model, not by a model on the server: none of the open detectors knows them (the
// person check's YOLOX-S has COCO's 80 classes, with no bank note among them), and on a store counter receipts,
// lottery and scratch tickets, cigarette packs and cards look much like them. The vision model tells them apart.

// A box ([x, y, w, h], fractions of the picture) as the corners [x0, y0, x1, y1].
const corners = b => [b[0], b[1], b[0] + b[2], b[1] + b[3]];
// Whether two boxes share any part of the picture.
export const meets = (a, b) => { const [a0, a1, a2, a3] = corners(a), [b0, b1, b2, b3] = corners(b); return a0 < b2 && b0 < a2 && a1 < b3 && b1 < a3; };
// Whether a box's center lies in the region.
export const centerIn = (b, r) => { const x = b[0] + b[2] / 2, y = b[1] + b[3] / 2; return x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]; };

const ZONE_PAD = 0.2, ZONE_PAD_MIN = 0.05; // around the zones: this share of their size on each side, at least this much of the picture
const PEOPLE_PAD = 0.1;                    // around the people, the same
const PEOPLE_MAX_AREA = 0.5;               // people around whom the cut is more than this share of the picture: no close-up (it would be the frame again, at twice the tokens)
const round = v => Math.round(v * 1000) / 1000;
// The part of the picture that holds the cash, [x, y, w, h] as fractions, or null: around the rule's zones on the
// camera (the operator marked the registers: zones, a list of polygons with corners [x, y]), else around the people
// the person check's detector found (people: their boxes), else none.
export function cashArea(zones = [], people = []) {
  const pts = zones.flat().filter(p => Array.isArray(p) && p.length === 2);
  let box;
  if (pts.length) box = [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
  else if (people.length) box = people.map(corners).reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
  else return null;
  const pad = pts.length ? ZONE_PAD : PEOPLE_PAD, min = pts.length ? ZONE_PAD_MIN : 0;
  const px = Math.max(min, (box[2] - box[0]) * pad), py = Math.max(min, (box[3] - box[1]) * pad);
  const x0 = Math.max(0, box[0] - px), y0 = Math.max(0, box[1] - py), x1 = Math.min(1, box[2] + px), y1 = Math.min(1, box[3] + py);
  if (x1 - x0 < 0.01 || y1 - y0 < 0.01) return null;
  if (!pts.length && (x1 - x0) * (y1 - y0) > PEOPLE_MAX_AREA) return null;
  return [x0, y0, x1 - x0, y1 - y0].map(round);
}

// A box in the close-up (fractions of it) as a box in the frame the close-up was cut from.
export const toFrame = (b, r) => [r[0] + b[0] * r[2], r[1] + b[1] * r[3], b[2] * r[2], b[3] * r[3]].map(round);

// What the look's prompt says about the close-up (region: where it was cut from) and the key its reply gets.
export const closeUpText = r => `The second picture is a close-up of this camera's cash area, cut from its full-resolution video at the same moment as the first: the part of the first picture from x ${r[0]}, y ${r[1]} to x ${round(r[0] + r[2])}, y ${round(r[1] + r[3])} (fractions of the first picture), with no zone outlines on it. Hands and what they hold are sharper there: use it to find bank notes and to judge the alert rules. List every US dollar bill you can see in it (green-grey paper bank notes: one bill, or a stack, fold, roll or fan of them) in "banknotes", with its box in the second picture, and leave those out of "objects". Never list receipts, lottery or scratch tickets, coupons, cigarette packs, cards, phones or other paper and objects as bank notes; when nothing in it is clearly a bank note, "banknotes" is [].`;
export const BANKNOTES_KEY = ` "banknotes": [{"box": [x, y, w, h] (fractions of the second picture), "in": "hand|drawer|counter|pocket|bag|other", "attributes": "short: whose hand (employee or customer) and what is happening to the cash"}],`;
