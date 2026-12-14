// The live relay's video header (server/fmp4.js): an init segment that announces another picture than the video
// has is rewritten from the first keyframe's parameter sets; one that agrees with the video is left as it is.
// The H.265 init segment is the one go2rtc wrote for a recorder that announces 2560×1440 for its 512×320 sub
// stream, with that stream's own parameter sets; the H.264 one is ffmpeg's for 1280×720, against the parameter
// sets of a 640×360 stream. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initFromStream } from '../server/fmp4.js';

const HEVC_INIT = Buffer.from('AAAAHGZ0eXBpc281AAACAGlzbzVpc282bXA0MQAAAsVtb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/////AAACKXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAKAAAABaAAAAAAAcVtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAV+QAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAFwbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABMHN0YmwAAADkc3RzZAAAAAAAAAABAAAA1GhldjEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAKAAWgAEgAAABIAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAABuaHZjQwEBQAAAAAAAAAAAAAAAAAAAAAAAAAMDIAABABhAAQwB//8BQAAAAwAAAwAAAwAAAwCZrAkhAAEAIUIBAQFAAAADAAADAAADAAADAJmgAUAgBaH+Wu5Gwa5VBCIAAQAHRAHAc8BMkAAAABBwYXNwAAAAAQAAAAEAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAChtdmV4AAAAIHRyZXgAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAAA=', 'base64');
const HEVC_SETS = ['40010c01ffff2160000003000003000003000003007bac09', '4201012160000003000003000003000003007ba004020141feab4e4a24bb20', '4401c072f01b24'];
const HEVC_PICTURE = '2601af0000'; // an IDR slice's first bytes: where the parameter sets end

const AVC_INIT = Buffer.from('AAAAHGZ0eXBpc281AAACAGlzbzVpc282bXA0MQAAAsNtb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAB6nRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAFAAAAAtAAAAAAAYZtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAACgAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAExbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAA8XN0YmwAAAClc3RzZAAAAAAAAAABAAAAlWF2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAFAALQAEgAAABIAAAAAAAAAAEMTGF2YyBsaWJ4MjY0AAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAAAvYXZjQwFCwB//4QAYZ0LAH9oBQBbsBEAAAAMAQAAAAwKDxgyoAQAEaM4PyAAAABBwYXNwAAAAAQAAAAEAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAChtdmV4AAAAIHRyZXgAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAAAAAAA9dWR0YQAAADVtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAAhpbHN0', 'base64');
const AVC_SETS = ['67640016acd940a02ff970110000030001000003000a0f162d96', '68ebe3cb22c0']; // High profile, 640×360 (cropped from 640×368)
const AVC_PICTURE = '6588840000';

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const box = (type, ...body) => { const data = Buffer.concat(body); return Buffer.concat([u32(8 + data.length), Buffer.from(type, 'latin1'), data]); };
// A media segment whose first sample is these NAL units, each behind its 4-byte length.
const segment = nals => Buffer.concat([box('moof', Buffer.alloc(16)), box('mdat', ...nals.flatMap(h => [u32(h.length / 2), Buffer.from(h, 'hex')]))]);

// The boxes of buf between start and end, which they must fill exactly.
function children(buf, start, end) {
  const out = {};
  let p = start;
  while (p < end) { const size = buf.readUInt32BE(p); assert.ok(size >= 8 && p + size <= end, 'a box runs past its parent'); out[buf.toString('latin1', p + 4, p + 8)] = { start: p, end: p + size }; p += size; }
  assert.equal(p, end);
  return out;
}
// Walks an init segment down to its codec box, checking every box size on the way.
function read(init, entryType, cfgType) {
  const top = children(init, 0, init.length), moov = children(init, top.moov.start + 8, top.moov.end);
  const trak = children(init, moov.trak.start + 8, moov.trak.end), mdia = children(init, trak.mdia.start + 8, trak.mdia.end);
  const minf = children(init, mdia.minf.start + 8, mdia.minf.end), stbl = children(init, minf.stbl.start + 8, minf.stbl.end);
  const entry = children(init, stbl.stsd.start + 16, stbl.stsd.end)[entryType], inner = children(init, entry.start + 86, entry.end);
  return {
    moov, stbl, inner,
    entry: [init.readUInt16BE(entry.start + 32), init.readUInt16BE(entry.start + 34)],
    tkhd: [init.readUInt32BE(trak.tkhd.end - 8) / 65536, init.readUInt32BE(trak.tkhd.end - 4) / 65536].map(Math.round),
    pasp: inner.pasp && [init.readUInt32BE(inner.pasp.start + 8), init.readUInt32BE(inner.pasp.start + 12)],
    cfg: init.subarray(inner[cfgType].start + 8, inner[cfgType].end)
  };
}

test('H.265: a header that announces 2560×1440 for a 512×320 stream gets the stream\'s parameter sets and size', () => {
  const before = read(HEVC_INIT, 'hev1', 'hvcC');
  assert.deepEqual([before.entry, before.tkhd], [[2560, 1440], [2560, 1440]]);
  const seg = segment([...HEVC_SETS, HEVC_PICTURE]), fixed = initFromStream(HEVC_INIT, seg);
  assert.notEqual(fixed, HEVC_INIT);
  const after = read(fixed, 'hev1', 'hvcC');
  // 512×320 pixels shown 16:9 like the announced picture: pixels 10:9, 569 wide.
  assert.deepEqual([after.entry, after.pasp, after.tkhd], [[512, 320], [10, 9], [569, 320]]);
  // hvcC: version, then the stream's profile (high tier, Main), compatibility, constraints and level 4.1; three
  // arrays (VPS, SPS, PPS) of one parameter set each, the keyframe's.
  assert.equal(after.cfg.subarray(0, 13).toString('hex'), '0121600000000000000000007b');
  assert.equal(after.cfg.subarray(13, 23).toString('hex'), before.cfg.subarray(13, 23).toString('hex'));
  assert.equal(after.cfg.subarray(23).toString('hex'), '20000100' + '18' + HEVC_SETS[0] + '21000100' + '1f' + HEVC_SETS[1] + '22000100' + '07' + HEVC_SETS[2]);
  // Everything else is as it was: the boxes around and after the codec box.
  assert.ok(after.stbl.stco && after.moov.mvex);
  assert.equal(fixed.length, HEVC_INIT.length + after.cfg.length - before.cfg.length);
  // A header without a pixel shape box gets one.
  const bare = Buffer.from(HEVC_INIT); bare.write('free', bare.indexOf('pasp'), 'latin1');
  const made = read(initFromStream(bare, seg), 'hev1', 'hvcC');
  assert.deepEqual([made.entry, made.pasp, made.tkhd, !!made.inner.free], [[512, 320], [10, 9], [569, 320], true]);
  // The corrected header agrees with the video: nothing more to do.
  assert.equal(initFromStream(fixed, seg), fixed);
});

test('H.264: a header that announces 1280×720 for a 640×360 stream gets the stream\'s parameter sets and size', () => {
  const before = read(AVC_INIT, 'avc1', 'avcC');
  assert.deepEqual([before.entry, before.tkhd], [[1280, 720], [1280, 720]]);
  const seg = segment(['09f0', ...AVC_SETS, AVC_PICTURE]), fixed = initFromStream(AVC_INIT, seg); // 09: an access unit delimiter first
  const after = read(fixed, 'avc1', 'avcC');
  assert.deepEqual([after.entry, after.pasp, after.tkhd], [[640, 360], [1, 1], [640, 360]]); // same shape: square pixels
  assert.equal(after.cfg.toString('hex'), '01640016ffe1' + '001a' + AVC_SETS[0] + '01' + '0006' + AVC_SETS[1]);
  assert.ok(after.moov.udta);
  assert.equal(initFromStream(fixed, seg), fixed);
});

test('a header is left alone when the video agrees with it, shows no parameter sets or is not what is expected', () => {
  const own = ['40010c01ffff01400000030000030000030000030099ac09', '42010101400000030000030000030000030099a001402005a1fe5aee46c1ae5504', '4401c073c04c90'];
  assert.equal(initFromStream(HEVC_INIT, segment([...own, HEVC_PICTURE])), HEVC_INIT);
  assert.equal(initFromStream(HEVC_INIT, segment([HEVC_PICTURE, ...HEVC_SETS])), HEVC_INIT); // a picture first: not a keyframe with its sets
  assert.equal(initFromStream(HEVC_INIT, segment([HEVC_SETS[1], HEVC_PICTURE])), HEVC_INIT); // SPS alone
  assert.equal(initFromStream(HEVC_INIT, Buffer.from('not a media segment')), HEVC_INIT);
  assert.equal(initFromStream(HEVC_INIT, segment([HEVC_SETS[0], '4201', HEVC_SETS[2], HEVC_PICTURE])), HEVC_INIT); // an SPS cut short: no picture size
  const noVideo = Buffer.from('not an init segment');
  assert.equal(initFromStream(noVideo, segment([...HEVC_SETS, HEVC_PICTURE])), noVideo);
});
