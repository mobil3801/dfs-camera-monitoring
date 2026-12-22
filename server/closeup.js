// The bank note close-up (settings.analysis.cashZoom, on by default; analyzer.js cashCloseUp and analyze): the
// geometry and the prompt words of it, apart from the server so the tests can check them alone.
// On a camera an alert rule with tracked objects watches (rules-catalog.js `track`: cash, for the Suspicious cash
// movement rule), a look while someone may be at the counter carries a second picture: the cash area (cashArea: the
// registers and the people at them) cut from the camera's own full-size video at the frame's moment. The AI frame is
// the picture shrunk to the frame width, where a bill in a hand is a few dozen pixels; in the close-up it is as sharp
// as the camera records it, and a small cash area is enlarged. The model lists every bank note it sees there
// (closeUpText: "banknotes", with boxes in the close-up), which the server puts back on the frame (toFrame) as the
// rule's cash marks.
// Bank notes are found by the vision model, not by a model on the server: none of the open detectors knows them (the
// person check's YOLOX-S has COCO's 80 classes, with no bank note among them), and on a store counter receipts,
// lottery and scratch tickets, cigarette packs and cards look much like them. The vision model tells them apart.
// The prompt words of the look's video (analyzer.js lookClip) are here too (videoText, HELD_KEY, HELD_TEXT): it is
// cut the same way.

// A box ([x, y, w, h], fractions of the picture) as the corners [x0, y0, x1, y1].
const corners = b => [b[0], b[1], b[0] + b[2], b[1] + b[3]];
// Whether two boxes share any part of the picture (cornersMeet: the same for corner boxes). (Whether a box's center
// lies in a region: public/js/boxes.js centerIn.)
const cornersMeet = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
export const meets = (a, b) => cornersMeet(corners(a), corners(b));

const ZONE_PAD = 0.2, ZONE_PAD_MIN = 0.05; // around the zones: this share of their size on each side, at least this much of the picture
const PEOPLE_PAD = 0.1;                    // around the people, the same
const MAX_AREA = 0.6;                      // an area with people in it that is more than this share of the picture is not cut (it would be the frame again, at twice the tokens)
const round = v => Math.round(v * 1000) / 1000;
// Corner boxes ([x0, y0, x1, y1]): the one around both, one grown by a share of its size on each side (at least min,
// kept inside the picture), and the share of the picture one covers.
const join = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const grow = (c, pad, min = 0) => {
  const px = Math.max(min, (c[2] - c[0]) * pad), py = Math.max(min, (c[3] - c[1]) * pad);
  return [Math.max(0, c[0] - px), Math.max(0, c[1] - py), Math.min(1, c[2] + px), Math.min(1, c[3] + py)];
};
const area = c => (c[2] - c[0]) * (c[3] - c[1]);
const asBox = c => [c[0], c[1], c[2] - c[0], c[3] - c[1]].map(round);
// A box ([x, y, w, h], fractions) grown by a share of its size on each side (at least min), kept inside the picture.
export const padded = (b, pad, min = 0) => asBox(grow(corners(b), pad, min));
// The part of the picture that holds the cash, [x, y, w, h] as fractions, or null. With the rule's zones on the
// camera (the operator marked the registers: zones, a list of polygons with corners [x, y]): around them, joined with
// the people the person check's detector found there (people: their boxes; one that reaches into the zones' area):
// the cash changes hands in front of the register, so the hands holding it are often outside the zones. When the
// people make it more than MAX_AREA, the zones' area alone. Without zones: around the people (none when that is more
// than MAX_AREA). Else none.
export function cashArea(zones = [], people = []) {
  const pts = zones.flat().filter(p => Array.isArray(p) && p.length === 2), ppl = people.map(corners);
  const crowd = list => grow(list.reduce(join), PEOPLE_PAD);
  if (!pts.length) { if (!ppl.length) return null; const c = crowd(ppl); return area(c) > MAX_AREA || area(c) < 1e-4 ? null : asBox(c); }
  const z = grow([Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))], ZONE_PAD, ZONE_PAD_MIN);
  const at = ppl.filter(p => cornersMeet(p, z));
  if (at.length) { const c = join(z, crowd(at)); if (area(c) <= MAX_AREA) return asBox(c); }
  return asBox(z);
}

// A box in the close-up (fractions of it) as a box in the frame the close-up was cut from.
export const toFrame = (b, r) => [r[0] + b[0] * r[2], r[1] + b[1] * r[3], b[2] * r[2], b[3] * r[3]].map(round);

// Where in the first picture a cut was taken from (r: [x, y, w, h] fractions), as the prompt says it.
const partOf = r => `the part of the first picture from x ${r[0]}, y ${r[1]} to x ${round(r[0] + r[2])}, y ${round(r[1] + r[3])} (fractions of the first picture)`;
// What the look's prompt says about the close-up (region: where it was cut from) and the key its reply gets.
export const closeUpText = r => `The second picture is a close-up of this camera's cash area, cut from its full-resolution video at the same moment as the first: ${partOf(r)}, with no zone outlines on it. Hands and what they hold are sharper there: use it to find bank notes and to judge the alert rules. List every US dollar bill you can see in it (green-grey paper bank notes: one bill, or a stack, fold, roll or fan of them) in "banknotes", with its box in the second picture, and leave those out of "objects". Never list receipts, lottery or scratch tickets, coupons, cigarette packs, cards, phones or other paper and objects as bank notes; when nothing in it is clearly a bank note, "banknotes" is [].`;
// What the look's prompt says about the look's video (r: where it was cut from, null for the whole picture; spec:
// analyzer.js CLIP, { frames: its moments, seconds: the time they cover, at: which of them, from 0, is the first
// picture's moment }; hands: a rule about what hands do is among the call's, so the words about hiding an item are
// for it; repeats: the moments, from 0, that show the nearest good moment again because the camera's video was damaged
// there). Every moment is one second of the video (stream.js stripVideo), so the model is told the real time: a
// hand that takes three seconds of the video took one. The moments after the frame decide: a strip that ended at the
// frame showed a hand lowering a bottle toward an open handbag, and the model called that putting it in; the next
// second, which showed the bottle still in her hand, was not in it (MOBIL, GROCERY-03, 2026-12-18).
// joined: the video begins where the last look's ended (videoSpec).
const secs = v => `${Math.round(v * 10) / 10} s`;
// The make-up of the video of a look at the frame taken at t (base: analyzer.js CLIP). Every second is shown (owner,
// 2026-12-22, "apply this for all camera and rules": on AMOCO ROSEDALE's COOLER camera a look's video ended as a
// shopper opened the cooler door and the next began 7 s later, as they walked off; the drink went into their bag in
// between, and no look showed it). So the video begins where the last look's video ended (prev), base.backMs before
// the frame at most; with no look that recently, there while something has been going on (began: when the movement
// or the person in view began, 0 for neither), else base.beforeMs before the frame as ever. Never before what began
// (a second of room), nor before the video the server has (from). It keeps base.frames moments, so they are farther
// apart the more time they cover (0.33 s to about 1.1 s); the frame's moment is one of them (at), and the time after
// it stays about the base's.
const VIDEO_ROOM_MS = 1000;
export function videoSpec(base, t, { prev = 0, began = 0, from = 0 } = {}) {
  const usual = t - base.beforeMs, floor = t - base.backMs;
  let start = prev >= floor ? prev : began ? floor : usual;
  if (began) start = Math.max(start, began - VIDEO_ROOM_MS);
  start = Math.min(usual, Math.max(start, from));
  const before = t - start, n = base.frames - 1, after = (n - base.at) * base.seconds * 1000 / base.frames;
  if (before < base.beforeMs * 1.1) return base;
  const at = n - Math.max(1, Math.round(n * after / (before + after)));
  return { ...base, seconds: before / at * base.frames / 1000, beforeMs: before, at, joined: start === prev };
}
export const videoText = (r, { frames, seconds, at, joined = false }, hands = false, repeats = []) => `With the first picture comes a short video of this camera in slow motion: ${frames} moments, ${secs(seconds / frames)} apart, each held for one second of the video, so one second of the video is ${secs(seconds / frames)} of real time. Its first ${at} seconds are the ${secs(at * seconds / frames)} before the first picture's moment, the second after those is that moment, and ${frames - 1 - at === 1 ? 'its last second is' : `its last ${frames - 1 - at} seconds are`} the ${secs((frames - 1 - at) * seconds / frames)} after it.${joined ? ' It begins where the video of the last look at this camera ended: the two show the camera without a gap.' : ''} It is cut from the camera's full-resolution video, ${r ? partOf(r) : 'the whole picture'}, with no zone outlines on it. Use it to see what happened around the first picture's moment and how it ended, which no single picture shows: what its moments show is evidence like the first picture's.${hands ? ' Follow what hands did: an item going into a pocket, a waistband, a sleeve, a jacket or a bag, or being put back, put down, handed over or simply carried. An item went into one only when the video\'s last seconds show it inside or gone and the hand coming away without it; a hand that moves toward a bag, a pocket or the body while it still holds the item hid nothing.' : ''}${repeats.length ? ` The camera's video was damaged at ${repeats.length} of its moments (${repeats.length > 1 ? 'seconds' : 'second'} ${repeats.map(k => k + 1).join(', ')} of the video): each of those shows the nearest good moment again, and what happened in them is not known.` : ''} Its timing is approximate. Every box you give is in the first picture.`;
// With the look's video, a theft rule's entry also says, before its verdict, whether the item is still in a hand
// after the frame (HELD_KEY in the reply's form, HELD_TEXT on the rule): a match whose item is, is no alert
// (analyzer.js).
export const HELD_KEY = ' "inHandAfter": true|false (only for the rules that ask for it),';
export const HELD_TEXT = '\n    For this rule also answer "inHandAfter", before "matched": true when the item in question is still seen in a person\'s hand, outside any bag, pocket or clothing, in the video\'s last seconds, after the first picture\'s moment; false when it is not (it went inside, or no item is involved). An item still in a hand afterwards was not hidden, however close to a bag it was.';
// A theft rule's entry also says, before its verdict, whether the item was seen being taken from its place (TAKEN_KEY,
// TAKEN_TEXT; with or without a strip): the operator's shoplifting rules need both acts, taking and hiding (analyzer.js
// analyze: a match without the first is a check, or nothing when the server's item tracker saw none either).
export const TAKEN_KEY = ' "taken": true|false (only for the rules that ask for it),';
export const TAKEN_TEXT = '\n    For this rule also answer "taken", before "matched": true when the pictures, or what the server\'s item tracker says above, show this person taking the item in question from where the store keeps it (a shelf, a rack, a cooler, a display, a stack in the aisle); false when they do not (it was in their hand from the start, nobody is seen taking it, or no store item is involved). The person\'s own things (a phone, a wallet, keys, a cup or a bag they came in with) are never the item.';
export const BANKNOTES_KEY = ` "banknotes": [{"box": [x, y, w, h] (fractions of the second picture), "in": "hand|drawer|counter|pocket|bag|other", "attributes": "short: whose hand (employee or customer) and what is happening to the cash"}],`;
