// Cheap motion gate: decode a JPEG, sample a coarse grayscale grid, compare with the previous grid.
// Lets the analyzer skip AI calls when nothing in the scene changed.
import jpeg from 'jpeg-js';

const GW = 48, GH = 27;

export function grid(buf) {
  const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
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
