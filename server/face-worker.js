// Face recognition worker thread (started by faces.js). Runs off the main thread so JPEG decoding and model
// inference never stall video or the API. Models (OpenCV Zoo, Apache-2.0):
//   YuNet  face_detection_yunet_2023mar.onnx   finds faces and 5 landmarks (eyes, nose, mouth corners)
//   SFace  face_recognition_sface_2021dec.onnx turns an aligned 112x112 face into a 128-number signature;
//          two signatures of the same person have a high cosine similarity.
// Messages in:  {type:'frame', id, camId, jpeg, opts}  a camera frame (skipped when the scene did not change)
//               {type:'image', id, jpeg, opts}         an uploaded photo (always processed)
//               {type:'close'}                         finish the current job, free the models and end the thread
// Messages out: {type:'ready'} | {type:'error', error} | {type:'result', id, camId, skipped, width, height, faces:[
//               {box:[x,y,w,h] in pixels, score, emb: Float32Array(128) unit length, thumb: JPEG bytes}]}
import { parentPort, workerData } from 'node:worker_threads';
import ort from 'onnxruntime-node';
import { decode, encode, gridOf, motionScore } from './motion.js';

const DET = 640;                         // YuNet's fixed input size
const STRIDES = [8, 16, 32];
const NMS_IOU = 0.3;
const STILL_PCT = 1.5, STILL_RECHECK_MS = 10000; // a still scene is re-checked every 10 s
// Where the 5 landmarks of a 112x112 aligned face belong (the ArcFace template SFace was trained with).
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
const THUMB = 128;

const opts = { logSeverityLevel: 3, intraOpNumThreads: 2, graphOptimizationLevel: 'all' };
const det = await ort.InferenceSession.create(workerData.det, opts);
const rec = await ort.InferenceSession.create(workerData.rec, opts);
const scenes = new Map(); // camId -> { grid, at }

// Bilinear sample of channel c at (x, y) of an RGBA image (clamped to the edges).
function sample(img, x, y, c) {
  const W = img.width, H = img.height, d = img.data;
  x = Math.min(W - 1, Math.max(0, x)); y = Math.min(H - 1, Math.max(0, y));
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1), fx = x - x0, fy = y - y0;
  const a = d[(y0 * W + x0) * 4 + c], b = d[(y0 * W + x1) * 4 + c], e = d[(y1 * W + x0) * 4 + c], f = d[(y1 * W + x1) * 4 + c];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (e * (1 - fx) + f * fx) * fy;
}

// Letterbox the frame into 640x640 (zero padding right/bottom), BGR planes, 0-255: YuNet's input. Bilinear, with
// the source columns and weights worked out once per frame (this runs for every pixel of every frame).
function detInput(img) {
  const W = img.width, H = img.height, d = img.data;
  const s = Math.min(DET / W, DET / H), w = Math.round(W * s), h = Math.round(H * s);
  const t = new Float32Array(3 * DET * DET), plane = DET * DET;
  const cx0 = new Int32Array(w), cx1 = new Int32Array(w), cfx = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const sx = Math.min(W - 1, Math.max(0, (x + 0.5) / s - 0.5)), x0 = sx | 0;
    cx0[x] = x0 * 4; cx1[x] = Math.min(W - 1, x0 + 1) * 4; cfx[x] = sx - x0;
  }
  for (let y = 0; y < h; y++) {
    const sy = Math.min(H - 1, Math.max(0, (y + 0.5) / s - 0.5)), y0 = sy | 0, fy = sy - y0;
    const r0 = y0 * W * 4, r1 = Math.min(H - 1, y0 + 1) * W * 4, row = y * DET;
    for (let x = 0; x < w; x++) {
      const a = r0 + cx0[x], b = r0 + cx1[x], c = r1 + cx0[x], e = r1 + cx1[x], fx = cfx[x], o = row + x;
      const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
      t[o] = d[a + 2] * w00 + d[b + 2] * w01 + d[c + 2] * w10 + d[e + 2] * w11;
      t[plane + o] = d[a + 1] * w00 + d[b + 1] * w01 + d[c + 1] * w10 + d[e + 1] * w11;
      t[2 * plane + o] = d[a] * w00 + d[b] * w01 + d[c] * w10 + d[e] * w11;
    }
  }
  return { tensor: new ort.Tensor('float32', t, [1, 3, DET, DET]), scale: s };
}

const iou = (a, b) => {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const i = x * y; return i / (a.w * a.h + b.w * b.h - i || 1);
};

// YuNet output decoding, as OpenCV's FaceDetectorYN does it; boxes and landmarks in frame pixels.
async function detect(img, minScore) {
  const { tensor, scale } = detInput(img);
  const out = await det.run({ input: tensor });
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
  found.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const f of found) if (keep.every(k => iou(k, f) < NMS_IOU)) keep.push(f);
  return keep;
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

// Aligned 112x112 face, RGB planes, 0-255 (SFace's input), then its unit-length signature.
async function embed(img, lm) {
  const { a, b, tx, ty } = similarity(lm), k = a * a + b * b, S = 112, plane = S * S;
  const t = new Float32Array(3 * plane);
  for (let v = 0; v < S; v++) for (let u = 0; u < S; u++) {
    const qx = u - tx, qy = v - ty, x = (a * qx + b * qy) / k, y = (-b * qx + a * qy) / k, o = v * S + u;
    t[o] = sample(img, x, y, 0); t[plane + o] = sample(img, x, y, 1); t[2 * plane + o] = sample(img, x, y, 2);
  }
  const out = await rec.run({ data: new ort.Tensor('float32', t, [1, 3, S, S]) });
  const e = Float32Array.from(out.fc1.data);
  let n = 0; for (const x of e) n += x * x; n = Math.sqrt(n) || 1;
  for (let i = 0; i < e.length; i++) e[i] /= n;
  return e;
}

// Square crop around the face (with some margin) as a small JPEG for the Faces page.
function thumb(img, f) {
  const side = Math.max(f.w, f.h) * 1.6, x0 = f.x + f.w / 2 - side / 2, y0 = f.y + f.h / 2 - side / 2, step = side / THUMB;
  const out = new Uint8Array(THUMB * THUMB * 4);
  for (let y = 0; y < THUMB; y++) for (let x = 0; x < THUMB; x++) {
    const sx = x0 + (x + 0.5) * step - 0.5, sy = y0 + (y + 0.5) * step - 0.5, o = (y * THUMB + x) * 4;
    out[o] = sample(img, sx, sy, 0); out[o + 1] = sample(img, sx, sy, 1); out[o + 2] = sample(img, sx, sy, 2); out[o + 3] = 255;
  }
  return encode(out, THUMB, THUMB, 88);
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
  const found = (await detect(img, o.detectScore || 0.75)).filter(f => Math.min(f.w, f.h) >= minPx);
  for (const f of found) base.faces.push({ box: [f.x, f.y, f.w, f.h].map(Math.round), score: f.score, emb: await embed(img, f.lm), thumb: thumb(img, f) });
  return base;
}

// One job at a time. Stopping goes through 'close' because killing a thread while the models run (worker.terminate())
// crashes the whole process.
let current = Promise.resolve();
parentPort.on('message', m => {
  if (m.type === 'close') {
    current.finally(async () => { await det.release(); await rec.release(); parentPort.close(); });
    return;
  }
  current = current.then(() => handle(m)).then(r => parentPort.postMessage(r), e => parentPort.postMessage({ type: 'result', id: m.id, camId: m.camId, error: e.message, faces: [] }));
});
parentPort.postMessage({ type: 'ready' });
