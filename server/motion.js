// Cheap motion gate: decode a JPEG, sample a coarse grayscale grid, compare with the previous grid.
// Lets the analyzer (and the face worker) skip frames when nothing in the scene changed. Also scales down
// full-size HTTP snapshots (ffmpeg pipelines scale their own frames).
import jpeg from 'jpeg-js';

// JPEG -> { width, height, data: RGBA bytes }.
export const decode = buf => jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
// RGBA bytes -> JPEG.
export const encode = (data, width, height, quality = 85) => Buffer.from(jpeg.encode({ data, width, height }, quality).data);

// The motion grid's size. ffmpeg pipelines of the AI make the same grid themselves (stream.js outputArgs), so the
// analyzer does not decode their JPEGs.
export const GW = 48, GH = 27;
// The tracker's grayscale picture (track.js): sub-stream pipelines make it too, so tracking decodes no JPEGs.
export const TRACK_W = 480, TRACK_H = 270;

export const grid = buf => gridOf(decode(buf));

// The grid of an already decoded image.
export function gridOf(img) {
  const out = new Uint8Array(GW * GH);
  for (let gy = 0; gy < GH; gy++) {
    const y = Math.floor((gy + 0.5) * img.height / GH);
    for (let gx = 0; gx < GW; gx++) {
      const x = Math.floor((gx + 0.5) * img.width / GW), i = (y * img.width + x) * 4;
      out[gy * GW + gx] = (img.data[i] * 77 + img.data[i + 1] * 150 + img.data[i + 2] * 29) >> 8;
    }
  }
  return out;
}

// Percent of grid cells whose brightness changed noticeably (0-100).
export function motionScore(prev, cur) {
  if (!prev || !cur) return 100;
  let changed = 0;
  for (let i = 0; i < cur.length; i++) if (Math.abs(cur[i] - prev[i]) > 22) changed++;
  return (changed / cur.length) * 100;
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
