// The live relay's video header, corrected from the video itself (relay.js bridge).
// go2rtc writes a stream's init segment (the fMP4 header a browser reads before any video) from what the recorder
// announces when the stream opens (the RTSP SDP). Some recorders announce one fixed picture for every stream
// (2560×1440 for a 512×320 sub stream), while each keyframe carries the stream's real parameter sets. Chrome
// decodes by the keyframe; Safari (iPhone, iPad, Mac) decodes by the header, so it drew the small picture into
// the corner of a large green frame. initFromStream() rewrites the header from the first keyframe.
// The picture keeps the shape the header announced (16:9 for that sub stream, whose pixels are not square): it is
// the shape Chrome gave it all along, and the camera's own.

const CONFIG_OF = { avc1: 'avcC', avc3: 'avcC', hvc1: 'hvcC', hev1: 'hvcC' }; // video sample entry -> its codec box
const ENTRY_BOXES = 86;  // a video sample entry's own boxes start here; width and height are at 32 and 34

// The boxes between start and end.
function* boxes(buf, start, end) {
  for (let p = start; p + 8 <= end;) {
    const size = buf.readUInt32BE(p);
    if (size < 8 || p + size > end) return;
    yield { type: buf.toString('latin1', p + 4, p + 8), start: p, end: p + size };
    p += size;
  }
}
const find = (buf, start, end, type) => { for (const b of boxes(buf, start, end)) if (b.type === type) return b; return null; };

// The video track of an init segment: its codec box, sample entry, tkhd and every box around the codec box.
function videoTrack(init) {
  const moov = find(init, 0, init.length, 'moov');
  if (!moov) return null;
  for (const trak of boxes(init, moov.start + 8, moov.end)) {
    if (trak.type !== 'trak') continue;
    const parents = [moov, trak];
    let box = trak;
    for (const type of ['mdia', 'minf', 'stbl', 'stsd']) { box = box && find(init, box.start + 8, box.end, type); parents.push(box); }
    if (!box) continue;
    for (const entry of boxes(init, box.start + 16, box.end)) {
      const type = CONFIG_OF[entry.type];
      const cfg = type && find(init, entry.start + ENTRY_BOXES, entry.end, type), tkhd = find(init, trak.start + 8, trak.end, 'tkhd');
      if (cfg && tkhd) return { parents: [...parents, entry], entry, cfg, tkhd, hevc: type === 'hvcC' };
    }
  }
  return null;
}

// The parameter sets in front of a media segment's first picture (NAL units with a 4-byte length), or null.
function keyframeSets(segment, hevc) {
  const mdat = find(segment, 0, segment.length, 'mdat');
  if (!mdat) return null;
  const names = hevc ? { 32: 'vps', 33: 'sps', 34: 'pps' } : { 7: 'sps', 8: 'pps' }, sets = {};
  for (let p = mdat.start + 8; p + 4 < mdat.end;) {
    const len = segment.readUInt32BE(p), nal = segment.subarray(p + 4, p + 4 + len);
    if (!len || p + 4 + len > mdat.end) break;
    const type = hevc ? (nal[0] >> 1) & 63 : nal[0] & 31;
    if (hevc ? type < 32 : type >= 1 && type <= 5) break; // the picture: its parameter sets come before it
    if (names[type]) sets[names[type]] ??= nal;
    p += 4 + len;
  }
  return sets.sps && sets.pps && (!hevc || sets.vps) ? sets : null;
}

// A NAL unit's bits, without its emulation prevention bytes (00 00 03 -> 00 00).
function bits(nal) {
  const bytes = [];
  for (let i = 0; i < nal.length; i++) if (!(i >= 2 && nal[i] === 3 && !nal[i - 1] && !nal[i - 2])) bytes.push(nal[i]);
  let p = 0;
  const u = n => { let v = 0; while (n-- > 0) { v = v * 2 + ((bytes[p >> 3] >> (7 - (p & 7))) & 1); p++; } return v; };
  const ue = () => { let zeros = 0; while (!u(1) && zeros < 32) zeros++; return 2 ** zeros - 1 + u(zeros); };
  const se = () => { const k = ue(); return k & 1 ? (k + 1) / 2 : -k / 2; };
  return { bytes, u, ue, se, skip: n => { p += n; } };
}

// The picture size a sequence parameter set describes (after its cropping).
function pictureSize(sps, hevc) {
  const r = bits(sps);
  let chroma = 1, crop = [0, 0, 0, 0];
  if (hevc) {
    r.skip(16 + 4); const sub = r.u(3); r.skip(1 + 96); // NAL header, VPS id, sub-layers, nesting flag, general profile and level
    const present = [];
    for (let i = 0; i < sub; i++) present.push([r.u(1), r.u(1)]);
    if (sub) r.skip(2 * (8 - sub));
    for (const [profile, level] of present) r.skip(profile * 88 + level * 8);
    r.ue(); chroma = r.ue(); if (chroma === 3) r.skip(1);
    const w = r.ue(), h = r.ue();
    if (r.u(1)) crop = [r.ue(), r.ue(), r.ue(), r.ue()];
    return { w: w - (chroma === 1 || chroma === 2 ? 2 : 1) * (crop[0] + crop[1]), h: h - (chroma === 1 ? 2 : 1) * (crop[2] + crop[3]) };
  }
  r.skip(8); const profile = r.u(8); r.skip(16); r.ue();
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = r.ue(); if (chroma === 3) r.skip(1);
    r.ue(); r.ue(); r.skip(1);
    if (r.u(1)) for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) if (r.u(1)) { // scaling lists: read past them
      let last = 8, next = 8;
      for (let j = 0; j < (i < 6 ? 16 : 64); j++) { if (next) next = (last + r.se() + 256) % 256; last = next || last; }
    }
  }
  r.ue(); const poc = r.ue();
  if (poc === 0) r.ue(); else if (poc === 1) { r.skip(1); r.se(); r.se(); for (let n = Math.min(r.ue(), 255); n > 0; n--) r.se(); }
  r.ue(); r.skip(1);
  const mbW = r.ue() + 1, mapH = r.ue() + 1, frames = r.u(1); // frames 0: interlaced, two fields a picture
  if (!frames) r.skip(1);
  r.skip(1);
  if (r.u(1)) crop = [r.ue(), r.ue(), r.ue(), r.ue()];
  return { w: mbW * 16 - (chroma === 1 || chroma === 2 ? 2 : 1) * (crop[0] + crop[1]), h: (2 - frames) * (mapH * 16 - (chroma === 1 ? 2 : 1) * (crop[2] + crop[3])) };
}

// A codec box (avcC, hvcC) holding these parameter sets. old: the box it replaces.
function configBox(old, sets, hevc) {
  const set = nal => { const len = Buffer.alloc(2); len.writeUInt16BE(nal.length); return [len, nal]; };
  let body;
  if (hevc) {
    const head = Buffer.from(old.subarray(8, 30));
    Buffer.from(bits(sets.sps).bytes.slice(3, 15)).copy(head, 1); // profile, compatibility, constraints, level
    body = [head, Buffer.from([3]), ...[[32, sets.vps], [33, sets.sps], [34, sets.pps]].flatMap(([type, nal]) => [Buffer.from([type, 0, 1]), ...set(nal)])];
  } else body = [Buffer.from([1, sets.sps[1], sets.sps[2], sets.sps[3], 0xff, 0xe1]), ...set(sets.sps), Buffer.from([1]), ...set(sets.pps)];
  const size = Buffer.alloc(4); size.writeUInt32BE(8 + body.reduce((n, b) => n + b.length, 0));
  return Buffer.concat([size, old.subarray(4, 8), ...body]);
}

// init: a stream's init segment; segment: its first media segment. Returns the init segment to send: the same
// one when its parameter sets are the keyframe's (or anything here is not as expected), else a copy with the
// keyframe's parameter sets and picture size, shown in the shape the header announced (pasp, tkhd).
export function initFromStream(init, segment) {
  try {
    const t = videoTrack(init), sets = t && keyframeSets(segment, t.hevc);
    if (!sets) return init;
    const old = init.subarray(t.cfg.start, t.cfg.end);
    if (Object.values(sets).every(nal => old.includes(nal))) return init;
    const { w, h } = pictureSize(sets.sps, t.hevc);
    if (!(w >= 16 && w <= 16384 && h >= 16 && h <= 16384)) return init;
    // Pixel shape that gives the new picture the announced one's shape: (announced w × h) : (announced h × w).
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    let px = init.readUInt16BE(t.entry.start + 32) * h || 1, py = init.readUInt16BE(t.entry.start + 34) * w || 1;
    const g = gcd(px, py); px /= g; py /= g;
    const pasp = find(init, t.entry.start + ENTRY_BOXES, t.entry.end, 'pasp'); // made when the entry has none
    const cfg = Buffer.concat([configBox(old, sets, t.hevc), pasp ? Buffer.alloc(0) : Buffer.from('0000001070617370' + '00000001'.repeat(2), 'hex')]);
    const grow = cfg.length - old.length;
    const out = Buffer.concat([init.subarray(0, t.cfg.start), cfg, init.subarray(t.cfg.end)]);
    const at = p => p > t.cfg.start ? p + grow : p; // where a place of the old segment is in the new one
    for (const b of t.parents) out.writeUInt32BE(b.end - b.start + grow, b.start);
    out.writeUInt16BE(w, t.entry.start + 32); out.writeUInt16BE(h, t.entry.start + 34);
    const shape = pasp ? at(pasp.start) + 8 : t.cfg.start + cfg.length - 8;
    out.writeUInt32BE(px, shape); out.writeUInt32BE(py, shape + 4);
    out.writeUInt32BE(Math.round(w * px / py * 65536), at(t.tkhd.end) - 8); out.writeUInt32BE(h * 65536, at(t.tkhd.end) - 4);
    return out;
  } catch { return init; }
}
