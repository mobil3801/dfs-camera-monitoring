// The person track review (settings.analysis.trackReview, on by default; analyzer.js trackSheet and analyze): the
// geometry and the prompt words of it, apart from the server so the tests can check them alone.
// A look judges one picture and, with the motion strip, three seconds around it. Taking an item and hiding it takes
// ten to twenty: the item in a hand, a jacket opened, the hand inside, the jacket closed, the person walking off. Each
// of those pictures alone shows nothing a rule describes, and five looks at such a visit said "no match" five times
// while another product, which scores the video of one person's whole track, raised it (AMOCO ROSEDALE, COUNTER FRONT,
// 2026-12-22 12:09 AM). So on a camera a rule about taking merchandise watches, a look also carries one shopper's
// track: TRACK.frames moments of the TRACK.seconds before the look's frame, from the pictures the person tracker
// already took of the camera (one or two a second), each cut around that person where the tracker had them then
// (trackWindow: one window size for all the moments, moved with the person), enlarged and laid out in reading order,
// the oldest first, in one picture (stream.js grabOnce: strip with follow). Who it is about, when one is made and what
// comes of the answer: analyzer.js trackSheet.
// The vision model reads the sequence; no model of the server scores it (no open model trained on shoplifting video is
// good enough to rely on, and there is no labelled video here to train one).

// The sheet: its moments at most, how many to a row, the time before the look's frame they are taken from, and how
// long after it (the look is often made a moment after its frame was taken: the tracker's pictures since are in).
export const TRACK = { frames: 12, cols: 6, seconds: 20, afterMs: 1500 };
const MIN_PICTURES = 4, MIN_MS = 3000; // fewer pictures of the person, or a shorter time, is no track: the look's own pictures show as much
const PAD = 0.15;                      // around the person, this share of the window on each side
const GROW_MAX = 1.5;                  // the window is at most this much larger than the person's usual size (a box that took in two people for a picture does not shrink everyone)
const MAX_AREA = 0.6;                  // a window of more than this share of the picture is not cut: the person fills the picture anyway
const round = v => Math.round(v * 1000) / 1000;

// The moments of a person's sheet, from where the tracker saw them (path: [{ t, box }], oldest first, the pictures it
// found them in): TRACK.frames of them at most, evenly over the time from the first to the last, both always among
// them; null when that is no track (MIN_PICTURES, MIN_MS).
export function trackMoments(path) {
  if (path.length < MIN_PICTURES || path.at(-1).t - path[0].t < MIN_MS) return null;
  const n = Math.min(TRACK.frames, path.length), first = path[0].t, span = path.at(-1).t - first, picked = [];
  for (let k = 0, i = 0; k < n; k++) {
    const at = first + span * k / (n - 1), most = path.length - (n - k); // the pictures after it are enough for the moments left
    while (i < most && Math.abs(path[i + 1].t - at) <= Math.abs(path[i].t - at)) i++;
    picked.push(path[i++]);
  }
  return picked;
}

// The cut of each moment (boxes: the person's box in each, [x, y, w, h] as fractions of the picture): { size: [w, h]
// of the window, the same for all (the person's largest box, GROW_MAX their usual one at most, with PAD around it),
// at: [[x, y]] its top left corner in each moment, the person in its middle, kept inside the picture }; null when the
// window is more than MAX_AREA of the picture.
export function trackWindow(boxes) {
  const side = k => { const s = boxes.map(b => b[k]).sort((a, b) => a - b); return Math.min(1, Math.min(s.at(-1), s[s.length >> 1] * GROW_MAX) * (1 + 2 * PAD)); };
  const w = side(2), h = side(3), within = (v, max) => Math.min(max, Math.max(0, v));
  if (w * h > MAX_AREA) return null;
  return { size: [round(w), round(h)], at: boxes.map(b => [round(within(b[0] + b[2] / 2 - w / 2, 1 - w)), round(within(b[1] + b[3] / 2 - h / 2, 1 - h))]) };
}

// How wide a moment is on the sheet, in pixels (even), for a window (trackWindow's) cut from pictures of pw x ph
// pixels: twice the window's own width there, within TILE, and so that it is no higher than TILE_H (two rows of
// moments are then about the size of the look's own picture); 0 when the window is under MIN_PX wide there (a person
// that small shows nothing, however much enlarged).
const TILE = [160, 224], TILE_H = 420, MIN_PX = 24;
export function trackTile(win, [pw, ph]) {
  const wide = win.size[0] * pw, even = v => 2 * Math.round(v / 2);
  return wide < MIN_PX ? 0 : Math.min(Math.max(TILE[0], Math.min(TILE[1], even(wide * 2))), even(TILE_H * wide / (win.size[1] * ph)));
}

// What the look's prompt says about the sheet (sheet: { who: the person's letter, frames, seconds: the time its
// moments cover, left: the person has left the view since, marked: the server's boxes are on its moments, items: an
// item's among them }; which: 'second', 'third' or 'fourth', its place among the pictures).
export const trackText = ({ who, frames, seconds, left, marked, items }, which = 'second') => `The ${which} picture is the track of one person, person ${who}, whom the server's person tracker follows${left ? ' and who has left the view since' : ''}: ${frames} moments of the last ${Math.round(seconds)} seconds up to the first picture's moment, about ${Math.max(1, Math.round(seconds / Math.max(1, frames - 1)))} s apart, in reading order (left to right, the top row first: the oldest is at the top left, the newest is the last one). Each is cut around that person from this camera's own pictures and enlarged, with no zone outlines; the cut moves with the person, so the background shifts from moment to moment.${marked ? ` On its moments the server has drawn the box of each person its tracker found there, with their letter (person ${who} is the one in the middle)${items ? ', and a red box around merchandise its item tracker follows in a hand: follow that box from moment to moment to see where the item went (a moment without it means only that the detector did not see the item there)' : ''}; these are measurements, not part of the scene.` : ''} It shows how this person's time in view went, which no single picture does: judge the rules about what a person does over time by it. Follow their hands and what they hold from moment to moment: an item taken from a shelf, a rack, a cooler or a display; an item held in one moment and in no hand in a later one, with nowhere it was put down, put back, handed over or paid for; a hand going into a pocket, a waistband, a sleeve, a bag or under a jacket with an item and coming out without it; a jacket or a bag opened and closed over it. What its moments show is evidence like the first picture's. Between two moments a second or two is not shown: nothing is known about what happened there, and an item out of sight in one moment only (turned away, behind the body) is not an item hidden. Every box you give is in the first picture.`;
