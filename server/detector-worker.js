// The person check's worker thread (started by detector.js): finds the people, vehicles and other everyday objects
// (the 80 COCO classes) in one picture at a time, off the main thread, with YOLOX-S (OpenCV Zoo
// object_detection_yolox_2022nov, Apache-2.0): 640x640 input, letterboxed with grey (114) padding, blue-green-red
// planes of 0-255, as the model was trained.
// Messages in:  {id, jpeg, minScore, region?, want?}  a picture (an AI frame, at the camera's AI frame width);
//               region ([x, y, w, h], fractions): where the picture moved, and want: the labels that matter (a person,
//               vehicles). When the whole picture shows none of them, the model looks once more at the region alone,
//               enlarged to its input (the zoomed pass): a person far down an aisle is a few dozen pixels in a 768-wide
//               frame shrunk to 640, too small for the model, and two to three times larger in the zoomed pass.
//               {type:'close'}        finish the current picture, free the model and end the thread
// Messages out: {type:'ready'} | {id, objects:[{label, score, box:[x, y, w, h], zoomed?}], ms, width, height} | {id, error}
//               box: fractions of the picture's width and height, top-left origin (like the AI's own boxes);
//               zoomed: found by the zoomed pass; width, height: the picture's, in pixels.
// Imported on the main thread (analyzer.js, the tests), it only offers objectsOf, zoomRegion, crop, addZoomed and
// LABELS: the model is loaded in a worker alone.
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

// The part of a decoded picture inside region ([x, y, w, h], fractions), as a picture of its own, with the region it
// really covers (whole pixels).
export function crop(img, region) {
  const x0 = Math.max(0, Math.floor(region[0] * img.width)), y0 = Math.max(0, Math.floor(region[1] * img.height));
  const x1 = Math.min(img.width, Math.max(x0 + 1, Math.ceil((region[0] + region[2]) * img.width))), y1 = Math.min(img.height, Math.max(y0 + 1, Math.ceil((region[1] + region[3]) * img.height)));
  const w = x1 - x0, h = y1 - y0, data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) data.set(img.data.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x1) * 4), y * w * 4);
  return { width: w, height: h, data, region: [x0 / img.width, y0 / img.height, w / img.width, h / img.height] };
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

if (!isMainThread) {
  const { default: ort } = await import('onnxruntime-node');
  const session = await ort.InferenceSession.create(workerData.model, { logSeverityLevel: 3, intraOpNumThreads: workerData.threads || 2, graphOptimizationLevel: 'all' });
  const input = session.inputNames[0], output = session.outputNames[0];
  async function run(img, minScore) {
    const { data, scale } = letterbox(img, SIZE, PAD);
    const out = await session.run({ [input]: new ort.Tensor('float32', data, [1, 3, SIZE, SIZE]) });
    return objectsOf(out[output].data, scale, img.width, img.height, minScore);
  }
  async function handle(m) {
    const started = performance.now(), img = decode(Buffer.from(m.jpeg));
    let objects = await run(img, m.minScore);
    if (m.region && m.want?.length && !objects.some(o => m.want.includes(o.label))) {
      const part = crop(img, m.region);
      objects = addZoomed(objects, await run(part, m.minScore), part.region);
    }
    return { id: m.id, objects, ms: Math.round(performance.now() - started), width: img.width, height: img.height };
  }
  // One picture at a time. Stopping goes through 'close' (as in face-worker.js): killing the thread while the model
  // runs (worker.terminate()) crashes the whole process.
  let current = Promise.resolve();
  parentPort.on('message', m => {
    if (m.type === 'close') { current.finally(async () => { await session.release(); parentPort.close(); }); return; }
    current = current.then(() => handle(m)).then(r => parentPort.postMessage(r), e => parentPort.postMessage({ id: m.id, error: e.message }));
  });
  parentPort.postMessage({ type: 'ready' });
}
