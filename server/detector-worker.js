// The person check's worker thread (started by detector.js): finds the people, vehicles and other everyday objects
// (the 80 COCO classes) in one picture at a time, off the main thread, with YOLOX-S (OpenCV Zoo
// object_detection_yolox_2022nov, Apache-2.0): 640x640 input, letterboxed with grey (114) padding, blue-green-red
// planes of 0-255, as the model was trained.
// Messages in:  {id, jpeg, minScore, region?, want?}  a picture (an AI frame, at the camera's AI frame width);
//               region ([x, y, w, h], fractions): where the picture moved, and want: the labels that matter (a person,
//               vehicles). When the whole picture shows none of them, the model looks once more at the region alone,
//               enlarged to its input (the zoomed pass): a person far down an aisle is a few dozen pixels in a 768-wide
//               frame shrunk to 640, too small for the model, and two to three times larger in the zoomed pass.
//               pose: the people's poses too (the person tracker's pictures on a camera a theft rule watches): each
//               person at least POSE_MIN_PX tall (the POSE_MAX tallest) gets the pose model's look, on a square cut
//               around them (poseSquare). MediaPipe BlazePose (OpenCV Zoo pose_estimation_mediapipe_2023mar,
//               Apache-2.0, 5.6 MB, about 6 ms a person): 256x256 input, red-green-blue values of 0-1, the person
//               upright in the middle; 33 body points, of which the tracker uses 13 (POSE_POINTS).
//               hands: the labels of the items and bags the person tracker follows in people's hands (with pose; sent
//               only while the detector has nothing else waiting: detector.js): after the poses, the model looks once
//               more at the hands of the posed people (handsRegions), enlarged to its input (the hands pass): an item
//               in a hand is a dozen pixels in the whole picture, too small for the model, and three to four times
//               larger there. Only those labels are kept from it (a part of a body is no new person).
//               people: the people's boxes, already found (a sharper cut of them: analyzer.js sharpPoses): the model
//               does not look for objects; those people are the objects, and the poses and the hands pass are made.
//               {type:'close'}        finish the current picture, free the models and end the thread
// Messages out: {type:'ready', pose} (pose: the pose model loaded) | {id, objects:[{label, score, box:[x, y, w, h], zoomed?, pose?}], ms, width, height, poses, poseMs, hands, handsMs} | {id, error}
//               box: fractions of the picture's width and height, top-left origin (like the AI's own boxes);
//               zoomed: found by the zoomed pass or the hands pass; width, height: the picture's, in pixels; pose:
//               { score, kp } (poseOf), on a person whose pose the model found; poses: the people it looked at,
//               poseMs: their time; hands: the hands pass's regions it looked at, handsMs: their time.
// Imported on the main thread (analyzer.js, the tests), it only offers objectsOf, zoomRegion, crop, addZoomed,
// poseSquare, poseOf, handsRegions and LABELS: the models are loaded in a worker alone.
import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { decode, letterbox, nms, iou } from './motion.js';

const SIZE = 640, PAD = 114, STRIDES = [8, 16, 32], NMS_IOU = 0.45;
export const LABELS = ['person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear',
  'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee', 'skis', 'snowboard', 'sports ball',
  'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard', 'tennis racket', 'bottle', 'wine glass', 'cup', 'fork',
  'knife', 'spoon', 'bowl', 'banana', 'apple', 'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake',
  'chair', 'couch', 'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone',
  'microwave', 'oven', 'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush'];
const CLASSES = LABELS.length, ROW = 5 + CLASSES;
// The model's anchors, in the order of its output: each stride's grid, row by row, as [x, y, stride].
const ANCHORS = STRIDES.flatMap(st => Array.from({ length: (SIZE / st) ** 2 }, (_, i) => [i % (SIZE / st), Math.floor(i / (SIZE / st)), st]));

// The objects in the model's output (Float32Array of anchors x [x, y, log w, log h, objectness, 80 class scores],
// the box relative to its anchor, the scores already 0-1) of at least minScore (objectness x class score), one per
// object (nms, per class). scale: model pixels per picture pixel (letterbox); width, height: the picture's.
export function objectsOf(out, scale, width, height, minScore) {
  const found = [];
  for (let i = 0, o = 0; i < ANCHORS.length; i++, o += ROW) {
    const obj = out[o + 4];
    if (obj < minScore) continue;
    let best = 0, cls = 0;
    for (let c = 0; c < CLASSES; c++) if (out[o + 5 + c] > best) { best = out[o + 5 + c]; cls = c; }
    const score = obj * best;
    if (score < minScore) continue;
    const [gx, gy, st] = ANCHORS[i], w = Math.exp(out[o + 2]) * st, h = Math.exp(out[o + 3]) * st;
    found.push({ cls, score, x: ((out[o] + gx) * st - w / 2) / scale, y: ((out[o + 1] + gy) * st - h / 2) / scale, w: w / scale, h: h / scale });
  }
  const clip = v => Math.max(0, Math.min(1, v));
  return nms(found, NMS_IOU, (a, b) => a.cls === b.cls).map(f => {
    const x0 = clip(f.x / width), y0 = clip(f.y / height), x1 = clip((f.x + f.w) / width), y1 = clip((f.y + f.h) / height);
    return { label: LABELS[f.cls], score: Math.round(f.score * 100) / 100, box: [x0, y0, x1 - x0, y1 - y0].map(v => Math.round(v * 1000) / 1000) };
  });
}

// The zoomed pass's region for a movement's box ([x, y, w, h], fractions; motion.js MotionGate): the box grown by
// ZOOM_PAD of its size on each side, at least ZOOM_MIN of the picture each way, kept inside the picture; null when
// there is no box or the region would be more than ZOOM_MAX_AREA of the picture (enlarged by too little to help).
const ZOOM_PAD = 0.5, ZOOM_MIN = 0.3, ZOOM_MAX_AREA = 0.36;
export function zoomRegion(box) {
  if (!box) return null;
  const w = Math.min(1, Math.max(ZOOM_MIN, box[2] * (1 + 2 * ZOOM_PAD))), h = Math.min(1, Math.max(ZOOM_MIN, box[3] * (1 + 2 * ZOOM_PAD)));
  if (w * h > ZOOM_MAX_AREA) return null;
  const x = Math.min(1 - w, Math.max(0, box[0] + box[2] / 2 - w / 2)), y = Math.min(1 - h, Math.max(0, box[1] + box[3] / 2 - h / 2));
  return [x, y, w, h].map(v => Math.round(v * 1000) / 1000);
}

// w x h pixels of a decoded picture from pixel (x, y), as a picture of their own: black where they reach past it.
function cut(img, x, y, w, h) {
  const out = { width: w, height: h, data: new Uint8Array(w * h * 4) };
  const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(img.width, x + w), y1 = Math.min(img.height, y + h);
  for (let r = y0; r < y1 && x1 > x0; r++) out.data.set(img.data.subarray((r * img.width + x0) * 4, (r * img.width + x1) * 4), ((r - y) * w + x0 - x) * 4);
  return out;
}
// The part of a decoded picture inside region ([x, y, w, h], fractions), as a picture of its own, with the region it
// really covers (whole pixels).
export function crop(img, region) {
  const x0 = Math.max(0, Math.floor(region[0] * img.width)), y0 = Math.max(0, Math.floor(region[1] * img.height));
  const x1 = Math.min(img.width, Math.max(x0 + 1, Math.ceil((region[0] + region[2]) * img.width))), y1 = Math.min(img.height, Math.max(y0 + 1, Math.ceil((region[1] + region[3]) * img.height)));
  return { ...cut(img, x0, y0, x1 - x0, y1 - y0), region: [x0 / img.width, y0 / img.height, (x1 - x0) / img.width, (y1 - y0) / img.height] };
}
// The objects of the zoomed pass (boxes as fractions of the region r), added to the whole picture's objects with
// their boxes as fractions of the whole picture, each one that is not an object of the whole picture again (the same
// label, overlapping more than NMS_IOU), marked zoomed.
export function addZoomed(objects, zoomed, r) {
  const out = [...objects], asRect = b => ({ x: b[0], y: b[1], w: b[2], h: b[3] });
  for (const o of zoomed) {
    const box = [r[0] + o.box[0] * r[2], r[1] + o.box[1] * r[3], o.box[2] * r[2], o.box[3] * r[3]].map(v => Math.round(v * 1000) / 1000);
    if (!out.some(k => k.label === o.label && iou(asRect(k.box), asRect(box)) > NMS_IOU)) out.push({ ...o, box, zoomed: true });
  }
  return out;
}

// The pose model's points the tracker uses (people.js arms), in this order: their index among the model's 33.
export const POSE_POINTS = { nose: 0, lShoulder: 11, rShoulder: 12, lElbow: 13, rElbow: 14, lWrist: 15, rWrist: 16, lHip: 23, rHip: 24, lKnee: 25, rKnee: 26, lAnkle: 27, rAnkle: 28 };
const POSE_IDX = Object.values(POSE_POINTS);
const POSE_SIZE = 256, POSE_GROW = 1.25, POSE_MIN_PX = 72, POSE_MAX = 4, POSE_SCORE = 0.5;
// The square the pose model looks at for a person's box ([x, y, w, h], fractions) in a picture of width x height
// pixels: around the box's middle, its longer side (in pixels) and a quarter more, as whole pixels { x, y, side }
// (it may reach past the edges of the picture: that part is black, as in MediaPipe's own cut).
export function poseSquare(box, width, height) {
  const side = Math.max(1, Math.round(Math.max(box[2] * width, box[3] * height) * POSE_GROW));
  return { x: Math.round((box[0] + box[2] / 2) * width - side / 2), y: Math.round((box[1] + box[3] / 2) * height - side / 2), side };
}
// The pose in the model's answer (landmarks: 39 points of [x, y, z, visibility, presence] in the 256x256 input,
// the last two before a sigmoid; conf: whether it holds a person, 0-1) for the square sq of a width x height
// picture: { score, kp }, kp: POSE_POINTS' points as [x, y, visibility] (fractions of the picture, 0-1), or null
// when the model is not sure it saw a person.
export function poseOf(landmarks, conf, sq, width, height) {
  if (!(conf >= POSE_SCORE)) return null;
  const k = sq.side / POSE_SIZE, r = v => Math.round(v * 1000) / 1000, sig = v => 1 / (1 + Math.exp(-v));
  const kp = POSE_IDX.map(i => [r((sq.x + landmarks[i * 5] * k) / width), r((sq.y + landmarks[i * 5 + 1] * k) / height), Math.round(sig(landmarks[i * 5 + 3]) * 100) / 100]);
  return { score: Math.round(conf * 100) / 100, kp };
}
// The hands pass's regions (as fractions of the picture) in a picture of width x height pixels: one around the hands
// of each posed person (objects' people with a pose: the wrists the pose model sees, POSE_POINTS lWrist and rWrist,
// from HAND_VIS), a square around both wrists with HAND_PAD of the person's height on each side (an item held reaches
// past the wrist), at least SIZE / HANDS_ZOOM pixels a side (no more enlarged than that), kept inside the picture.
// The tallest HANDS_MAX people's, each only when the model's input enlarges it HANDS_GAIN times or more (the hands
// of someone near the camera are large enough in the whole picture already).
const HAND_VIS = 0.3, HAND_PAD = 0.15, HANDS_MAX = 2, HANDS_GAIN = 1.6, HANDS_ZOOM = 4;
const WRISTS = [Object.keys(POSE_POINTS).indexOf('lWrist'), Object.keys(POSE_POINTS).indexOf('rWrist')];
export function handsRegions(objects, width, height) {
  const out = [], r = v => Math.round(v * 1000) / 1000;
  for (const o of objects.filter(x => x.label === 'person' && x.pose?.kp).sort((a, b) => b.box[3] - a.box[3])) {
    const wr = WRISTS.map(i => o.pose.kp[i]).filter(p => p && p[2] >= HAND_VIS);
    if (!wr.length) continue;
    const pad = HAND_PAD * o.box[3] * height, xs = wr.map(p => p[0] * width), ys = wr.map(p => p[1] * height);
    const side = Math.min(width, height, Math.max(SIZE / HANDS_ZOOM, Math.max(...xs) - Math.min(...xs) + 2 * pad, Math.max(...ys) - Math.min(...ys) + 2 * pad));
    if (SIZE / side < HANDS_GAIN) continue;
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const x = Math.min(width - side, Math.max(0, cx - side / 2)), y = Math.min(height - side, Math.max(0, cy - side / 2));
    out.push([r(x / width), r(y / height), r(side / width), r(side / height)]);
    if (out.length >= HANDS_MAX) break;
  }
  return out;
}

// letterbox's planes (blue, green, red, 0-255) as the pose model's input: pixel by pixel, red-green-blue, 0-1.
function toPoseInput(planes) {
  const n = POSE_SIZE * POSE_SIZE, t = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { t[i * 3] = planes[2 * n + i] / 255; t[i * 3 + 1] = planes[n + i] / 255; t[i * 3 + 2] = planes[i] / 255; }
  return t;
}

if (!isMainThread) {
  const { default: ort } = await import('onnxruntime-node');
  const session = await ort.InferenceSession.create(workerData.model, { logSeverityLevel: 3, intraOpNumThreads: workerData.threads || 2, graphOptimizationLevel: 'all' });
  const input = session.inputNames[0], output = session.outputNames[0];
  async function run(img, minScore) {
    const { data, scale } = letterbox(img, SIZE, PAD);
    const out = await session.run({ [input]: new ort.Tensor('float32', data, [1, 3, SIZE, SIZE]) });
    return objectsOf(out[output].data, scale, img.width, img.height, minScore);
  }
  // The pose model, when detector.js has it (a failed download, or a model that does not load, leaves the person check
  // running without poses).
  const poseSession = workerData.pose ? await ort.InferenceSession.create(workerData.pose, { logSeverityLevel: 3, intraOpNumThreads: workerData.threads || 2, graphOptimizationLevel: 'all' }).catch(() => null) : null;
  async function poses(img, objects) {
    const people = objects.filter(o => o.label === 'person' && o.box[3] * img.height >= POSE_MIN_PX).sort((a, b) => b.box[3] - a.box[3]).slice(0, POSE_MAX);
    for (const o of people) {
      const sq = poseSquare(o.box, img.width, img.height);
      const out = await poseSession.run({ [poseSession.inputNames[0]]: new ort.Tensor('float32', toPoseInput(letterbox(cut(img, sq.x, sq.y, sq.side, sq.side), POSE_SIZE).data), [1, POSE_SIZE, POSE_SIZE, 3]) });
      const pose = poseOf(out[poseSession.outputNames[0]].data, out[poseSession.outputNames[1]].data[0], sq, img.width, img.height);
      if (pose) o.pose = pose;
    }
    return people.length;
  }
  async function handle(m) {
    const started = performance.now(), img = decode(Buffer.from(m.jpeg));
    let objects = m.people ? m.people.map(box => ({ label: 'person', score: 1, box })) : await run(img, m.minScore);
    if (!m.people && m.region && m.want?.length && !objects.some(o => m.want.includes(o.label))) {
      const part = crop(img, m.region);
      objects = addZoomed(objects, await run(part, m.minScore), part.region);
    }
    const posed = performance.now(), n = m.pose && poseSession ? await poses(img, objects) : 0;
    const handed = performance.now(), regions = n && m.hands?.length ? handsRegions(objects, img.width, img.height) : [];
    if (regions.length) {
      const keep = new Set(m.hands);
      for (const region of regions) { const part = crop(img, region); objects = addZoomed(objects, (await run(part, m.minScore)).filter(o => keep.has(o.label)), part.region); }
    }
    return { id: m.id, objects, ms: Math.round(performance.now() - started), width: img.width, height: img.height, poses: n, poseMs: Math.round(handed - posed), hands: regions.length, handsMs: Math.round(performance.now() - handed) };
  }
  // One picture at a time. Stopping goes through 'close' (as in face-worker.js): killing the thread while the model
  // runs (worker.terminate()) crashes the whole process.
  let current = Promise.resolve();
  parentPort.on('message', m => {
    if (m.type === 'close') { current.finally(async () => { await session.release(); await poseSession?.release(); parentPort.close(); }); return; }
    current = current.then(() => handle(m)).then(r => parentPort.postMessage(r), e => parentPort.postMessage({ id: m.id, error: e.message }));
  });
  parentPort.postMessage({ type: 'ready', pose: !!poseSession });
}
