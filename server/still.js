// What a camera's picture looked like before, for the item tracker (people.js followItems): a thing that looks the same
// where it is now as it did there some seconds ago has not been picked up, however a hand or a person beside it moves.
// Kept per camera: small grayscale pictures (STILL_W x STILL_H; detector-worker.js makes them of the tracker's pictures),
// the last RECENT of them SHORT_MS apart and SLOW older ones LONG_MS apart (someone who stands before a shelf hides it
// for a while), about 2.3 MB a camera.
import { TRACK_W, TRACK_H } from './motion.js';

export const STILL_W = TRACK_W, STILL_H = TRACK_H;
const SHORT_MS = 5e3, RECENT = 8, LONG_MS = 60e3, SLOW = 10;
const YOUNG_MS = 4000;  // a picture this young says nothing: a hand holds a thing still for that long
const SAME = 0.7;       // how alike (likeness) the two are at least (a shoulder or a hand over a part of it leaves it above that)
const FLAT = 20;        // a part of a picture with less variance than this counts as having this much: noise is no likeness

// How alike two grayscale pictures (STILL_W x STILL_H) are inside a box ([x, y, w, h], fractions): the normalized
// cross-correlation of its pixels, -1 to 1 (as OpenCV's TM_CCOEFF_NORMED at one place; a change of light alone is none).
export function likeness(a, b, box) {
  const from = (v, n) => Math.max(0, Math.min(n - 4, Math.round(v * n))), x0 = from(box[0], STILL_W), y0 = from(box[1], STILL_H);
  const x1 = Math.max(x0 + 4, Math.min(STILL_W, Math.round((box[0] + box[2]) * STILL_W))), y1 = Math.max(y0 + 4, Math.min(STILL_H, Math.round((box[1] + box[3]) * STILL_H)));
  let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
  for (let y = y0; y < y1; y++) for (let i = y * STILL_W + x0, end = y * STILL_W + x1; i < end; i++) { const p = a[i], q = b[i]; sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q; }
  const n = (x1 - x0) * (y1 - y0), va = aa / n - (sa / n) ** 2, vb = bb / n - (sb / n) ** 2;
  return (ab / n - sa * sb / n / n) / Math.sqrt(Math.max(va, FLAT) * Math.max(vb, FLAT));
}

export class StillPictures {
  constructor() { this.now = null; this.recent = []; this.slow = []; }
  // The camera's picture at t (a Uint8Array of STILL_W x STILL_H; null: none this time).
  add(gray, t) {
    if (this.now && t - (this.recent.at(-1)?.t || 0) >= SHORT_MS) {
      this.recent.push(this.now);
      if (this.recent.length > RECENT) { const old = this.recent.shift(); if (old.t - (this.slow.at(-1)?.t || 0) >= LONG_MS) this.slow.push(old); }
      if (this.slow.length > SLOW) this.slow.shift();
    }
    this.now = gray ? { t, gray } : null;
  }
  // Whether what is in the box now was there already in one of the kept pictures from before `before` (at least
  // YOUNG_MS ago).
  lay(box, before = Infinity) {
    const { now } = this, until = Math.min(before, (now?.t || 0) - YOUNG_MS);
    return !!now && [...this.recent, ...this.slow].some(p => p.t <= until && likeness(now.gray, p.gray, box) >= SAME);
  }
}
