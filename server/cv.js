// OpenCV (opencv.js 5.0, the WebAssembly build of @techstark/opencv-js, Apache-2.0): the picture work of the
// server's own models, and its one place (README "Detection engine"). The detector threads (detector-worker.js) and
// the face thread (face-worker.js) cut, scale and convert every model's input here, and the cash path's tracker
// (track.js) follows the AI's marks here (matchTemplate). It is loaded once per thread, at its first use (loadCv:
// about 0.2 s, and about 110 MB of memory a thread), never in a thread that does not use it.
//
// A decoded picture ({ width, height, data: RGBA bytes }, motion.js decode) becomes a Picture; its cuts become a
// model's input (input). Picture.free() gives its memory back: OpenCV's pictures live outside JavaScript's memory.
let cv = null, loading = null;
export const loadCv = () => loading ||= import('@techstark/opencv-js').then(async m => { cv = await m.default; return true; });
export const cvReady = () => !!cv;
const need = () => { if (!cv) throw new Error('OpenCV is not loaded in this thread (loadCv)'); return cv; };

// Mats made in fn, deleted when it ends (however it ends): fn(keep) gets a function that registers one.
function using(fn) {
  const made = [], keep = m => { made.push(m); return m; };
  try { return fn(keep); } finally { for (const m of made) m.delete(); }
}

// A zoomed-up picture made for people (Picture.warp sharp): how much crisper its edges are drawn, and how far apart
// two colors (0-255) may be and still be flattened as compression noise.
const SHARP_AMOUNT = 1, SHARP_SMOOTH = 18;

// An RGBA Mat in grayscale, scaled to w x h (area averaging): a Mat of its own.
const grayMat = (rgba, w, h) => using(keep => {
  const c = need(), g = keep(new c.Mat()), out = new c.Mat();
  c.cvtColor(rgba, g, c.COLOR_RGBA2GRAY);
  if (g.cols === w && g.rows === h) g.copyTo(out); else c.resize(g, out, new c.Size(w, h), 0, 0, c.INTER_AREA);
  return out;
});

export class Picture {
  // img: a decoded picture, or an OpenCV RGBA Mat this Picture takes over.
  constructor(img) {
    const c = need();
    if (img instanceof c.Mat) this.mat = img;
    else { this.mat = new c.Mat(img.height, img.width, c.CV_8UC4); this.mat.data.set(img.data); }
    this.width = this.mat.cols; this.height = this.mat.rows;
  }
  free() { this.mat?.delete(); this.mat = null; }
  // The picture in grayscale, w x h, a byte a pixel (area averaging).
  gray(w, h) { const m = grayMat(this.mat, w, h), out = Uint8Array.from(m.data); m.delete(); return out; }
  // The picture's bytes as a decoded picture ({ width, height, data: RGBA }), such as for motion.js encode.
  rgba() { return { width: this.width, height: this.height, data: Uint8Array.from(this.mat.data) }; }
  // rect ([x, y, w, h], whole pixels; null: the whole picture) as an RGBA Mat of its own (keep() it), black where it
  // reaches past the picture.
  cut(rect, keep) {
    const c = need();
    if (!rect) return keep(this.mat.clone());
    const [x, y, w, h] = rect.map(Math.round), x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(this.width, x + w), y1 = Math.min(this.height, y + h);
    if (x1 <= x0 || y1 <= y0) return keep(new c.Mat(Math.max(1, h), Math.max(1, w), c.CV_8UC4, new c.Scalar(0, 0, 0, 255)));
    const roi = keep(this.mat.roi(new c.Rect(x0, y0, x1 - x0, y1 - y0)));
    if (x0 === x && y0 === y && x1 === x + w && y1 === y + h) return keep(roi.clone());
    const out = keep(new c.Mat());
    c.copyMakeBorder(roi, out, y0 - y, y + h - y1, x0 - x, x + w - x1, c.BORDER_CONSTANT, new c.Scalar(0, 0, 0, 255));
    return out;
  }
  // A part of the picture as a model takes it:
  //   rect: the part (as cut above; null: the whole picture);
  //   size: a square input, the part scaled into its top left keeping its shape (letterbox; scale tells by how much)
  //   and the rest `pad`; or [w, h]: the part stretched to it, or with fit letterboxed into it the same way;
  //   order: 'rgb' or 'bgr'; layout: 'planes' (one plane per color, as [1, 3, h, w]) or 'pixels' ([1, h, w, 3]);
  //   scale, mean, std: each value becomes (byte x scale - mean[color]) / std[color]; u8: the bytes themselves
  //   (pixels only).
  // Returns { data: Float32Array (u8: Uint8Array), scale: model pixels per picture pixel }. Scaling is OpenCV's
  // linear resize (INTER_LINEAR), as the models' own code prepares their input.
  input({ rect = null, size, fit = false, pad = 0, order = 'rgb', layout = 'planes', scale = 1, mean = null, std = null, u8 = false }) {
    const c = need();
    return using(keep => {
      const part = this.cut(rect, keep), stretch = Array.isArray(size) && !fit;
      const [W, H] = Array.isArray(size) ? size : [size, size];
      const k = stretch ? 1 : Math.min(W / part.cols, H / part.rows), w = stretch ? W : Math.max(1, Math.round(part.cols * k)), h = stretch ? H : Math.max(1, Math.round(part.rows * k));
      let m = part;
      if (w !== part.cols || h !== part.rows) { m = keep(new c.Mat()); c.resize(part, m, new c.Size(w, h), 0, 0, c.INTER_LINEAR); }
      if (w < W || h < H) { const p = keep(new c.Mat()); c.copyMakeBorder(m, p, 0, H - h, 0, W - w, c.BORDER_CONSTANT, new c.Scalar(pad, pad, pad, 255)); m = p; }
      const rgb = keep(new c.Mat());
      c.cvtColor(m, rgb, order === 'bgr' ? c.COLOR_RGBA2BGR : c.COLOR_RGBA2RGB);
      if (u8) return { data: Uint8Array.from(rgb.data), scale: k };
      let data;
      if (layout === 'planes') {
        const blob = keep(c.blobFromImage(rgb, scale, new c.Size(W, H), new c.Scalar(...(mean || [0, 0, 0]).map(v => v / scale), 0), false, false));
        data = Float32Array.from(blob.data32F);
      } else {
        const f = keep(new c.Mat());
        rgb.convertTo(f, c.CV_32F, scale, 0);
        data = Float32Array.from(f.data32F);
        if (mean) for (let i = 0; i < data.length; i++) data[i] -= mean[i % 3];
      }
      if (std) {
        const n = W * H;
        for (let i = 0; i < data.length; i++) data[i] /= std[layout === 'planes' ? Math.floor(i / n) : i % 3];
      }
      return { data, scale: k };
    });
  }
  // The picture warped by an affine map m ([a, b, c, d, e, f]: x' = a x + b y + c, y' = d x + e y + f) into a w x h
  // Picture of its own (free it). inverse: m maps the new picture's pixels onto this one's instead. fill: the color
  // ([r, g, b]) where the map reaches past the picture; none: its edge pixels go on (replicate).
  // sharp: a picture for people to look at, not a model's input (a model takes the linear one it was trained with).
  // A part zoomed up `zoom` times (new pixels per pixel of this picture) is scaled with OpenCV's bicubic resize, the
  // video's compression noise is flattened where there is no edge (bilateral filter), and its edges are drawn
  // crisper (unsharp mask: `amount` of the difference from the picture blurred over about one old pixel). It shows
  // what the camera saw more clearly; it adds no detail the camera did not record. Zoomed down, it is as without.
  warp(m, w, h, { inverse = false, fill = null, sharp = null } = {}) {
    const c = need(), out = new c.Mat();
    using(keep => {
      const M = keep(c.matFromArray(2, 3, c.CV_64F, m)), zoom = sharp ? (inverse ? 1 / Math.hypot(m[0], m[3]) : Math.hypot(m[0], m[3])) : 1, up = zoom > 1.2;
      c.warpAffine(this.mat, out, M, new c.Size(w, h), (up ? c.INTER_CUBIC : c.INTER_LINEAR) | (inverse ? c.WARP_INVERSE_MAP : 0), fill ? c.BORDER_CONSTANT : c.BORDER_REPLICATE, fill ? new c.Scalar(...fill, 255) : new c.Scalar());
      if (!up) return;
      const { amount = SHARP_AMOUNT, smooth = SHARP_SMOOTH } = sharp === true ? {} : sharp;
      const rgb = keep(new c.Mat()), sigma = Math.min(4, Math.max(1, zoom * 0.6));
      c.cvtColor(out, rgb, c.COLOR_RGBA2RGB);
      let base = rgb;
      if (smooth) { base = keep(new c.Mat()); c.bilateralFilter(rgb, base, 5, smooth, sigma, c.BORDER_DEFAULT); }
      const soft = keep(new c.Mat()), crisp = keep(new c.Mat());
      c.GaussianBlur(base, soft, new c.Size(0, 0), sigma, sigma, c.BORDER_DEFAULT);
      c.addWeighted(base, 1 + amount, soft, -amount, 0, crisp);
      c.cvtColor(crisp, out, c.COLOR_RGB2RGBA);
    });
    return new Picture(out);
  }
}

// ---------- the cash path's template tracker (track.js) ----------
// The tracker's grayscale working picture, w x h: ffmpeg's own (a Uint8Array of w x h) or a decoded picture (made
// grayscale and scaled to w x h, area averaging). A template is a part of it as floats (a plain array: it outlives
// the picture), taken from the picture scaled down by a whole k when the part is big (at(k): made once a picture), so
// matching it costs the same for a big mark as for a small one. free() gives the picture's memory back.
export class GrayPicture {
  constructor(src, w, h) {
    const c = need();
    this.w = w; this.h = h; this.scaled = new Map();
    if (src instanceof Uint8Array && src.length === w * h) { this.mat = new c.Mat(h, w, c.CV_8UC1); this.mat.data.set(src); return; }
    this.mat = using(keep => { const rgba = keep(new c.Mat(src.height, src.width, c.CV_8UC4)); rgba.data.set(src.data); return grayMat(rgba, w, h); });
  }
  free() { this.mat?.delete(); for (const m of this.scaled.values()) m.delete(); this.mat = null; this.scaled.clear(); }
  // The picture at 1/k of its size.
  at(k) {
    if (k === 1) return this.mat;
    let m = this.scaled.get(k);
    if (!m) { const c = need(); m = new c.Mat(); c.resize(this.mat, m, new c.Size(Math.max(1, Math.round(this.w / k)), Math.max(1, Math.round(this.h / k))), 0, 0, c.INTER_AREA); this.scaled.set(k, m); }
    return m;
  }
  // The template tw x th (at scale k) whose top left is at about (x, y) of the working picture, kept inside it:
  // { k, x, y (its top left, working pixels), tw, th, t (Float32Array) }.
  template(x, y, tw, th, k = 1) {
    const m = this.at(k), sx = Math.min(Math.max(0, Math.round(x / k)), m.cols - tw), sy = Math.min(Math.max(0, Math.round(y / k)), m.rows - th);
    const t = new Float32Array(tw * th);
    for (let j = 0; j < th; j++) for (let i = 0; i < tw; i++) t[j * tw + i] = m.data[(sy + j) * m.cols + sx + i];
    return { k, x: sx * k, y: sy * k, tw, th, t };
  }
  // The best place of template tp within r working pixels of its place (tp.x, tp.y), by OpenCV's normalized
  // cross-correlation (matchTemplate, TM_CCOEFF_NORMED: -1 to 1, 0 on a flat part of the picture): { x, y (its top
  // left there, working pixels), s }; s 0 for a flat template (it matches nothing), -1 where it does not fit.
  match(tp, r) {
    const c = need(), m = this.at(tp.k), R = Math.max(1, Math.round(r / tp.k)), sx = Math.round(tp.x / tp.k), sy = Math.round(tp.y / tp.k);
    const x0 = Math.max(0, sx - R), y0 = Math.max(0, sy - R), x1 = Math.min(m.cols, sx + tp.tw + R), y1 = Math.min(m.rows, sy + tp.th + R);
    if (x1 - x0 < tp.tw || y1 - y0 < tp.th) return { x: tp.x, y: tp.y, s: -1 };
    let sum = 0, sum2 = 0;
    for (const v of tp.t) { sum += v; sum2 += v * v; }
    if (sum2 / tp.t.length - (sum / tp.t.length) ** 2 < 1e-3) return { x: tp.x, y: tp.y, s: 0 };
    return using(keep => {
      const t = keep(c.matFromArray(tp.th, tp.tw, c.CV_32F, tp.t)), roi = keep(m.roi(new c.Rect(x0, y0, x1 - x0, y1 - y0))), f = keep(new c.Mat()), res = keep(new c.Mat());
      roi.convertTo(f, c.CV_32F);
      c.matchTemplate(f, t, res, c.TM_CCOEFF_NORMED);
      const best = c.minMaxLoc(res);
      return { x: (x0 + best.maxLoc.x) * tp.k, y: (y0 + best.maxLoc.y) * tp.k, s: best.maxVal };
    });
  }
  // The template takes in `weight` (0-1) of the picture where it is now (tp.x, tp.y): cash turns, the light changes.
  blend(tp, weight) {
    const m = this.at(tp.k), sx = Math.round(tp.x / tp.k), sy = Math.round(tp.y / tp.k);
    for (let j = 0; j < tp.th; j++) for (let i = 0; i < tp.tw; i++) { const q = j * tp.tw + i; tp.t[q] = tp.t[q] * (1 - weight) + m.data[(sy + j) * m.cols + sx + i] * weight; }
  }
}

// ---------- camera health (camera-health.js) ----------
// What the health check reads from one camera picture: { sharp: the variance of its Laplacian (how much fine detail
// it shows; a blurred or fogged picture has little), light: its mean brightness (0-255), color: its mean saturation
// (0-255: an infrared night picture has none), edges: its outline (Uint8Array of EDGE_W x EDGE_H, 1 on an edge),
// near: the same widened by a pixel (so a camera that shakes a little still matches its own outline) }. The picture is
// scaled to HEALTH_W wide first, so cameras with other frame widths read alike.
export const HEALTH_W = 384, EDGE_W = 96, EDGE_H = 54, EDGE_SHARE = 0.12;
export function healthOf(pic) {
  const c = need();
  return using(keep => {
    const h = Math.max(1, Math.round(pic.height * HEALTH_W / pic.width));
    const small = keep(new c.Mat()); c.resize(pic.mat, small, new c.Size(HEALTH_W, h), 0, 0, c.INTER_AREA);
    const g = keep(new c.Mat()); c.cvtColor(small, g, c.COLOR_RGBA2GRAY);
    const lap = keep(new c.Mat()), m = keep(new c.Mat()), d = keep(new c.Mat());
    c.Laplacian(g, lap, c.CV_32F, 3);
    c.meanStdDev(lap, m, d);
    const rgb = keep(new c.Mat()), hsv = keep(new c.Mat()); c.cvtColor(small, rgb, c.COLOR_RGBA2RGB); c.cvtColor(rgb, hsv, c.COLOR_RGB2HSV);
    const avg = c.mean(hsv), light = c.mean(g)[0];
    // The outline: the strongest EDGE_SHARE of the picture's brightness changes (Sobel), on an EDGE_W x EDGE_H picture.
    const e = keep(new c.Mat()); c.resize(g, e, new c.Size(EDGE_W, EDGE_H), 0, 0, c.INTER_AREA);
    const gx = keep(new c.Mat()), gy = keep(new c.Mat()), mag = keep(new c.Mat());
    c.Sobel(e, gx, c.CV_32F, 1, 0, 3); c.Sobel(e, gy, c.CV_32F, 0, 1, 3); c.magnitude(gx, gy, mag);
    const v = mag.data32F, sorted = Float32Array.from(v).sort(), cut = Math.max(8, sorted[Math.floor(v.length * (1 - EDGE_SHARE))]);
    const edges = new Uint8Array(v.length).map((_, i) => v[i] >= cut ? 1 : 0);
    const em = keep(new c.Mat(EDGE_H, EDGE_W, c.CV_8UC1)); em.data.set(edges);
    const near = keep(new c.Mat()), k = keep(c.Mat.ones(3, 3, c.CV_8U)); c.dilate(em, near, k);
    return { sharp: Math.round(d.data64F[0] ** 2 * 10) / 10, light: Math.round(light), color: Math.round(avg[1]), edges, near: Uint8Array.from(near.data) };
  });
}
