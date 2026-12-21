// Face recognition worker thread (started by faces.js). Runs off the main thread so JPEG decoding and model
// inference never stall video or the API. Models (OpenCV Zoo, Apache-2.0):
//   YuNet  face_detection_yunet_2023mar.onnx   finds faces and 5 landmarks (eyes, nose, mouth corners)
//   SFace  face_recognition_sface_2021dec.onnx turns an aligned 112x112 face into a 128-number signature;
//          two signatures of the same person have a high cosine similarity.
// Messages in:  {type:'frame', id, camId, jpeg, opts}  a camera frame (skipped when the scene did not change)
//               {type:'image', id, jpeg, opts}         an uploaded photo (always processed)
//               {type:'close'}                         finish the current job, free the models and end the thread
// Messages out: {type:'ready'} | {type:'error', error} | {type:'result', id, camId, skipped, width, height, faces:[
//               {box:[x,y,w,h] in pixels, score, frontal 0-1, blur 0-1, emb: Float32Array(128) unit length, thumb: JPEG bytes}]}
// Both models run on the detection engine (inference.js: OpenVINO) at full precision (f32), so a signature is the
// same number it was (saved faces still match), and OpenCV cuts, scales and aligns their input (cv.js).
import { parentPort, workerData } from 'node:worker_threads';
import { decode, encode, gridOf, motionScore, nms } from './motion.js';
import { loadCv, Picture } from './cv.js';
import { load } from './inference.js';

const DET = 640;                         // YuNet's fixed input size
const STRIDES = [8, 16, 32];
const NMS_IOU = 0.3;
// A frame in which under STILL_PCT % of the picture changed is skipped, and a still scene is re-checked every
// STILL_RECHECK_MS. A face that turns or nods changes only a few of the grid's cells, and a customer standing still at
// the counter gives the clearest faces: at 1.5 % and 10 s (until 2026-12-18) four of five frames were skipped.
const STILL_PCT = 0.4, STILL_RECHECK_MS = 3000;
// Where the 5 landmarks of a 112x112 aligned face belong (the ArcFace template SFace was trained with).
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
// Saved face pictures: the face alone, zoomed to FACE_PX square. The square is the detected face box's longer side
// plus FACE_MARGIN on each side: the forehead and chin fit, the hair, neck and background mostly do not.
const FACE_PX = 224, FACE_MARGIN = 0.1;

await loadCv();
const opts = { threads: workerData.threads || 2, precision: 'f32', cache: workerData.cache || '' };
const det = await load(workerData.det, opts);
const rec = await load(workerData.rec, opts);
const scenes = new Map(); // camId -> { grid, at }

// YuNet output decoding, as OpenCV's FaceDetectorYN does it; boxes and landmarks in frame pixels. Its input: the
// picture (a cv.js Picture) letterboxed into 640x640 with zero padding, blue-green-red planes of 0-255.
async function detect(pic, minScore) {
  const { data, scale } = pic.input({ size: DET, order: 'bgr' });
  const out = await det.run(data, [1, 3, DET, DET]);
  const found = [];
  for (const st of STRIDES) {
    const cols = DET / st, cls = out[`cls_${st}`].data, obj = out[`obj_${st}`].data, bb = out[`bbox_${st}`].data, kp = out[`kps_${st}`].data;
    for (let idx = 0; idx < cls.length; idx++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[idx])) * Math.min(1, Math.max(0, obj[idx])));
      if (score < minScore) continue;
      const r = Math.floor(idx / cols), c = idx % cols;
      const cx = (c + bb[idx * 4]) * st, cy = (r + bb[idx * 4 + 1]) * st, w = Math.exp(bb[idx * 4 + 2]) * st, h = Math.exp(bb[idx * 4 + 3]) * st;
      const lm = [0, 1, 2, 3, 4].map(n => [(kp[idx * 10 + 2 * n] + c) * st / scale, (kp[idx * 10 + 2 * n + 1] + r) * st / scale]);
      found.push({ x: (cx - w / 2) / scale, y: (cy - h / 2) / scale, w: w / scale, h: h / scale, score, lm });
    }
  }
  return nms(found, NMS_IOU);
}

// Is this detection laid out like a face? The detector also fires on the top of a head, a hand or a pattern; its
// 5 landmarks then make no sense. With the eyes turned level (left eye at 0,0, right eye at 1,0, in eye distances):
// the head tilts under 45 degrees, the eye distance fits the box (0.2-0.8 of its width; a profile face is narrow),
// the nose sits below the eyes and between them, the mouth below the nose with its corners in order, and every
// landmark is inside the face box. Returns how frontal the face is (1 = nose midway between the eyes, 0 = profile),
// or -1 for no face.
function faceShape(f) {
  const [e0, e1, nose, m0, m1] = f.lm, ex = e1[0] - e0[0], ey = e1[1] - e0[1], d = Math.hypot(ex, ey);
  if (d < 0.2 * f.w || d > 0.8 * f.w || ex / d < Math.SQRT1_2) return -1;
  const c = ex / d, s = ey / d, rot = p => [((p[0] - e0[0]) * c + (p[1] - e0[1]) * s) / d, (-(p[0] - e0[0]) * s + (p[1] - e0[1]) * c) / d];
  const N = rot(nose), M0 = rot(m0), M1 = rot(m1), mouthY = (M0[1] + M1[1]) / 2;
  if (N[1] < 0.15 || N[0] < -0.3 || N[0] > 1.3) return -1;
  if (mouthY < N[1] + 0.1 || mouthY > 2 || M1[0] - M0[0] < 0.3) return -1;
  const sx = f.w * 0.1, sy = f.h * 0.1;
  if (!f.lm.every(([x, y]) => x >= f.x - sx && x <= f.x + f.w + sx && y >= f.y - sy && y <= f.y + f.h + sy)) return -1;
  return Math.max(0, 1 - Math.abs(N[0] - 0.5) * 2);
}

// Second look: the area around the detection (VERIFY_SPAN times the face box) zoomed to VERIFY_PX and run through
// the detector again. A real face is found again near the middle with about the same box; the top of a head, a
// hand, lights or a pattern that fooled the detector in the small picture usually is not (on store frames, at the default
// 0.75 confidence, it dropped 10 of 11 such detections and kept the clear face). Returns the second score or 0.
const VERIFY_PX = 320, VERIFY_SPAN = 2.5;
// The square of side `side` around (cx, cy) of the picture, zoomed to px x px: each new pixel's middle maps onto the
// picture (OpenCV's inverse map), its edge pixels going on past it, or `fill` there.
// sharp: a picture for people (cv.js Picture.warp), not the detector's input.
const zoom = (pic, cx, cy, side, px, fill = null, sharp = false) => { const step = side / px; return pic.warp([step, 0, cx - side / 2 + 0.5 * step - 0.5, 0, step, cy - side / 2 + 0.5 * step - 0.5], px, px, { inverse: true, fill, sharp }); };
async function verify(pic, f, minScore) {
  const side = Math.max(f.w, f.h) * VERIFY_SPAN, step = side / VERIFY_PX, part = zoom(pic, f.x + f.w / 2, f.y + f.h / 2, side, VERIFY_PX);
  const mid = VERIFY_PX / 2, size = Math.max(f.w, f.h) / step;
  let found;
  try { found = await detect(part, minScore); } finally { part.free(); }
  const again = found.find(g =>
    Math.abs(g.x + g.w / 2 - mid) < size * 0.35 && Math.abs(g.y + g.h / 2 - mid) < size * 0.35 && Math.max(g.w, g.h) > size * 0.6 && Math.max(g.w, g.h) < size * 1.6);
  return again ? again.score : 0;
}

// Least-squares similarity transform (rotation + uniform scale + shift) taking the landmarks onto TEMPLATE.
function similarity(src) {
  const n = src.length, ms = [0, 0], md = [0, 0];
  for (let i = 0; i < n; i++) { ms[0] += src[i][0] / n; ms[1] += src[i][1] / n; md[0] += TEMPLATE[i][0] / n; md[1] += TEMPLATE[i][1] / n; }
  let num1 = 0, num2 = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const sx = src[i][0] - ms[0], sy = src[i][1] - ms[1], dx = TEMPLATE[i][0] - md[0], dy = TEMPLATE[i][1] - md[1];
    num1 += sx * dx + sy * dy; num2 += sx * dy - sy * dx; den += sx * sx + sy * sy;
  }
  const a = num1 / den, b = num2 / den;
  return { a, b, tx: md[0] - (a * ms[0] - b * ms[1]), ty: md[1] - (b * ms[0] + a * ms[1]) };
}

// How blurred the saved face picture (the JPEG) is, 0 (sharp) to 1, over its middle (BLUR_BOX of the FACE_PX square: the face
// without hair and background): Crete-Roffet's measure, how much of the picture's pixel-to-pixel change survives
// blurring it once more with a BLUR_TAPS box. A sharp picture loses much of it, a blurred one (motion, focus, or a
// small face zoomed up) little. It is a ratio of changes, so dim light and darker skin do not count as blur (on
// MOBIL's faces, 2026-12-18: 4 % of the blurriest tenth were dark faces, 54 % of the sharpest). The worse direction counts.
const BLUR_BOX = [40, 40, 184, 184], BLUR_TAPS = 9; // x0, y0, x1, y1
function blurOf(rgba, S) {
  const [X0, Y0, X1, Y1] = BLUR_BOX, R = BLUR_TAPS >> 1, w = X1 - X0 + 2 * R + 2, h = Y1 - Y0 + 2 * R + 2;
  const g = new Float32Array(w * h); // the box and R + 1 more on each side, gray
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = ((Y0 - R - 1 + y) * S + X0 - R - 1 + x) * 4; g[y * w + x] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]; }
  let worst = 0;
  for (const [dx, dy] of [[1, 0], [0, 1]]) {
    const b = new Float32Array(w * h); // g blurred along this direction
    for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) { let s = 0; for (let k = -R; k <= R; k++) s += g[(y + k * dy) * w + x + k * dx]; b[y * w + x] = s / BLUR_TAPS; }
    let all = 0, kept = 0;
    for (let y = R + 1; y < h - R; y++) for (let x = R + 1; x < w - R; x++) {
      const i = y * w + x, j = (y - dy) * w + x - dx, d = Math.abs(g[i] - g[j]);
      all += d; kept += Math.max(0, d - Math.abs(b[i] - b[j]));
    }
    worst = Math.max(worst, all ? 1 - kept / all : 1);
  }
  return Math.round(worst * 1000) / 1000;
}

// Aligned 112x112 face (the similarity transform onto TEMPLATE, by OpenCV's warpAffine), RGB planes, 0-255 (SFace's
// input), then its unit-length signature.
async function embed(pic, lm) {
  const { a, b, tx, ty } = similarity(lm), S = 112, face = pic.warp([a, -b, tx, b, a, ty], S, S);
  let t;
  try { t = face.input({ size: S }).data; } finally { face.free(); }
  const out = await rec.run(t, [1, 3, S, S]);
  const e = Float32Array.from(out.fc1.data);
  let n = 0; for (const x of e) n += x * x; n = Math.sqrt(n) || 1;
  for (let i = 0; i < e.length; i++) e[i] /= n;
  return e;
}

// The saved face picture: only the face (its box, FACE_MARGIN around it), zoomed to FACE_PX square, and how blurred
// it is (blurOf). A face at the edge of the frame keeps its place in the square; the part outside the frame is grey.
// A face is often 40-60 pixels wide in the frame (MOBIL, 2026-12-21: 1280 x 720 frames), so the zoom is 4 to 6 times:
// the saved picture is the sharp zoom (cv.js Picture.warp: bicubic, compression noise flattened, crisper edges), which
// shows what the camera recorded more clearly and invents nothing. Its blur is still measured on the plain linear
// zoom, the picture faces.js BLUR_CLEAR and BLUR_MAX were measured on: sharpening must not let a smeared face pass.
function thumb(pic, f) {
  const jpegOf = sharp => {
    const part = zoom(pic, f.x + f.w / 2, f.y + f.h / 2, Math.max(f.w, f.h) * (1 + 2 * FACE_MARGIN), FACE_PX, [128, 128, 128], sharp);
    try { return encode(part.rgba().data, FACE_PX, FACE_PX, 90); } finally { part.free(); }
  };
  return { thumb: jpegOf(true), blur: blurOf(decode(jpegOf(false)).data, FACE_PX) }; // blur: of the JPEG, as it was measured (faces.js BLUR_MAX)
}

async function handle(m) {
  const img = decode(Buffer.from(m.jpeg));
  const base = { type: 'result', id: m.id, camId: m.camId, width: img.width, height: img.height, faces: [] };
  if (m.type === 'frame') {
    const g = gridOf(img), prev = scenes.get(m.camId), now = Date.now();
    if (prev && now - prev.at < STILL_RECHECK_MS && motionScore(prev.grid, g) < STILL_PCT) return { ...base, skipped: true };
    scenes.set(m.camId, { grid: g, at: now });
  }
  const o = m.opts || {};
  const minPx = m.type === 'image' ? 24 : o.minFacePx || 40;
  const minScore = o.detectScore || 0.75, found = [], pic = new Picture(img);
  try {
    for (const f of await detect(pic, minScore)) {
      if (Math.min(f.w, f.h) < minPx || (f.frontal = faceShape(f)) < 0) continue;
      if (!(await verify(pic, f, minScore))) continue; // the second look must be as sure as the first
      found.push(f);
    }
    for (const f of found) base.faces.push({ box: [f.x, f.y, f.w, f.h].map(Math.round), score: f.score, frontal: f.frontal, emb: await embed(pic, f.lm), ...thumb(pic, f) });
  } finally { pic.free(); }
  return base;
}

// One job at a time. Stopping goes through 'close' because killing a thread while the models run (worker.terminate())
// crashes the whole process. The models are freed with the thread.
let current = Promise.resolve();
parentPort.on('message', m => {
  if (m.type === 'close') {
    current.finally(() => parentPort.close());
    return;
  }
  current = current.then(() => handle(m)).then(r => parentPort.postMessage(r), e => parentPort.postMessage({ type: 'result', id: m.id, camId: m.camId, error: e.message, faces: [] }));
});
parentPort.postMessage({ type: 'ready' });
