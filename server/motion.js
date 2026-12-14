// Local motion detection, the free first stage before any AI call: a coarse grayscale grid of each frame, and the
// AI's motion gate on it (MotionGate), so the analyzer (and the face worker, motionScore) skip frames in which
// nothing in the scene changed. Also scales down full-size HTTP snapshots (ffmpeg pipelines scale their own frames).
import jpeg from 'jpeg-js';

// JPEG -> { width, height, data: RGBA bytes }.
export const decode = buf => jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
// RGBA bytes -> JPEG.
export const encode = (data, width, height, quality = 85) => Buffer.from(jpeg.encode({ data, width, height }, quality).data);

// The motion grid's size: each cell is the mean brightness of its part of the picture. ffmpeg pipelines of the AI
// make the same grid themselves (stream.js outputArgs), so the analyzer does not decode their JPEGs.
export const GW = 64, GH = 36;
// The tracker's grayscale picture (track.js): sub-stream pipelines make it too, so tracking decodes no JPEGs.
export const TRACK_W = 480, TRACK_H = 270;

export const grid = buf => gridOf(decode(buf));

// The grid of an already decoded image (box-averaged, like ffmpeg's area scaling: one noisy pixel changes nothing).
export function gridOf(img) {
  const out = new Uint8Array(GW * GH), sx = img.width / GW, sy = img.height / GH;
  for (let gy = 0; gy < GH; gy++) {
    const y0 = Math.floor(gy * sy), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * sy));
    for (let gx = 0; gx < GW; gx++) {
      const x0 = Math.floor(gx * sx), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * sx));
      let s = 0;
      for (let y = y0; y < y1; y++) for (let x = x0, i = (y * img.width + x0) * 4; x < x1; x++, i += 4) s += img.data[i] * 77 + img.data[i + 1] * 150 + img.data[i + 2] * 29;
      out[gy * GW + gx] = s / ((y1 - y0) * (x1 - x0)) >> 8;
    }
  }
  return out;
}

// Percent of grid cells whose brightness changed noticeably between two frames (0-100). The face worker's
// "nothing moved" check; the AI's motion gate is MotionGate below.
export function motionScore(prev, cur) {
  if (!prev || !cur) return 100;
  let changed = 0;
  for (let i = 0; i < cur.length; i++) if (Math.abs(cur[i] - prev[i]) > 22) changed++;
  return (changed / cur.length) * 100;
}

// The AI's motion gate for one camera (analyzer.js): tells real movement from what a camera picture does by itself.
// It keeps a background (what each cell usually looks like) and each cell's own noise level, and counts a cell as
// moving only when it
//  - differs from the background by clearly more than its usual noise (night grain, compression, a flickering
//    screen or a swaying branch raise that cell's own bar; a clean daylight picture keeps a low one),
//  - after the whole picture's brightness shift is taken out (auto exposure, a cloud, a light dimming), and
//  - has moving neighbours (a person, a car or a hand covers several cells; single cells are noise).
// update(grid, sens) returns { score: percent of the picture moving (0-100), box: [x, y, w, h] of the movement as
// fractions of the picture or null, blank: the frame has no usable picture (blankFrame; such a frame is not learned) }.
// sens: the camera's motion sensitivity (SENSITIVITY): how far a cell must differ to count, times this. The first
// frame is the background, not movement (score 0).
const NOISE_START = 4, NOISE_MAX = 40, MIN_DIFF = 12, NOISE_FACTOR = 3.5, SCENE_CHANGE = 45;
// Monitoring's "Motion sensitivity" (analysis.motionSensitivity, a camera's own detect.sensitivity): low needs a
// stronger change per cell (ignores shadows and reflections), high a weaker one (dark or low-contrast pictures).
export const SENSITIVITY = { low: 1.5, normal: 1, high: 0.7 };
export class MotionGate {
  constructor() { this.bg = null; this.noise = null; }
  update(g, sens = 1) {
    const n = g.length;
    if (!this.bg || this.bg.length !== n) {
      this.bg = Float32Array.from(g); this.noise = new Float32Array(n).fill(NOISE_START);
      return { score: 0, box: null, blank: blankFrame(g) };
    }
    if (blankFrame(g)) return { score: 0, box: null, blank: true };
    const { bg, noise } = this, hist = new Uint16Array(511);
    for (let i = 0; i < n; i++) hist[Math.round(g[i] - bg[i]) + 255]++;
    let shift = -255; for (let c = 0; shift < 255 && (c += hist[shift + 255]) < n / 2; shift++);
    const hot = new Uint8Array(n), diff = new Float32Array(n);
    let raw = 0;
    for (let i = 0; i < n; i++) { diff[i] = Math.abs(g[i] - bg[i] - shift); if (diff[i] > sens * Math.max(MIN_DIFF, NOISE_FACTOR * noise[i])) { hot[i] = 1; raw++; } }
    let moving = 0, x0 = GW, y0 = GH, x1 = -1, y1 = -1;
    const keep = new Uint8Array(n);
    for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
      const i = y * GW + x; if (!hot[i]) continue;
      let near = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if ((dx || dy) && xx >= 0 && yy >= 0 && xx < GW && yy < GH && hot[yy * GW + xx]) near++;
      }
      if (near < 2) continue;
      keep[i] = 1; moving++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    // The whole picture changed (lights on or off, day/night switch, the camera moved): that is one event, and the
    // new picture is the background from here on.
    const sceneChange = raw * 100 / n >= SCENE_CHANGE;
    for (let i = 0; i < n; i++) {
      // A still cell follows the picture fast and learns its noise; a moving one slowly, so a person who stops
      // stays "movement" for some frames, and a cell that never stops (a screen, a fan) ends up ignored.
      const a = sceneChange ? 1 : keep[i] ? 0.08 : 0.4, d = Math.min(NOISE_MAX, diff[i]);
      bg[i] += (g[i] - bg[i]) * a;
      noise[i] += (d - noise[i]) * (keep[i] ? 0.03 : 0.1);
    }
    return { score: moving * 100 / n, box: moving ? [x0 / GW, y0 / GH, (x1 - x0 + 1) / GW, (y1 - y0 + 1) / GH] : null, blank: false };
  }
}
// A frame with no usable picture: one even surface (a covered lens, a black frame: every cell within a few
// brightness steps of the mean), or a broken one, where the decoder filled a large part with a single flat color
// after a damaged video packet (a third of the cells with exactly the same mid brightness; real surfaces never are,
// and black night areas or a blown-out sky do not count).
export function blankFrame(g) {
  let s = 0, s2 = 0;
  const hist = new Uint16Array(256);
  for (let i = 0; i < g.length; i++) { s += g[i]; s2 += g[i] * g[i]; hist[g[i]]++; }
  const m = s / g.length;
  if (s2 / g.length - m * m < 9) return true;
  for (let v = 20; v <= 235; v++) if (hist[v] >= g.length / 3) return true;
  return false;
}

// Percent of a frame that is near black (0-100). A viewer's placeholder for a channel with no camera (TIGERSECU CMS:
// its logo on black) is about 80 %; camera pictures, night views included, stay under about 20 %.
export function darkShare(buf) {
  const g = grid(buf);
  let n = 0;
  for (const v of g) if (v < 15) n++;
  return (n / g.length) * 100;
}

// A JPEG at most `width` pixels wide (box-averaged), or the same buffer when it already fits.
export function fitWidth(buf, width) {
  const img = decode(buf);
  if (img.width <= width) return buf;
  const w = width, h = Math.max(1, Math.round(img.height * width / img.width));
  const out = new Uint8Array(w * h * 4), sx = img.width / w, sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0, i = (yy * img.width + x0) * 4; xx < x1; xx++, i += 4) { r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; }
      const n = (y1 - y0) * (x1 - x0), o = (y * w + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return encode(out, w, h);
}
