// The person check's worker thread (started by detector.js): finds the people, vehicles and other everyday objects
// (the 80 COCO classes) in one picture at a time, off the main thread, with YOLOX-S (OpenCV Zoo
// object_detection_yolox_2022nov, Apache-2.0): 640x640 input, letterboxed with grey (114) padding, blue-green-red
// planes of 0-255, as the model was trained.
// Messages in:  {id, jpeg, minScore}  a picture (an AI frame, at the camera's AI frame width)
//               {type:'close'}        finish the current picture, free the model and end the thread
// Messages out: {type:'ready'} | {id, objects:[{label, score, box:[x, y, w, h]}], ms} | {id, error}
//               box: fractions of the picture's width and height, top-left origin (like the AI's own boxes).
// Imported on the main thread (the tests), it only offers objectsOf and LABELS: the model is loaded in a worker alone.
import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { decode, letterbox, nms } from './motion.js';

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

if (!isMainThread) {
  const { default: ort } = await import('onnxruntime-node');
  const session = await ort.InferenceSession.create(workerData.model, { logSeverityLevel: 3, intraOpNumThreads: workerData.threads || 2, graphOptimizationLevel: 'all' });
  const input = session.inputNames[0], output = session.outputNames[0];
  async function handle(m) {
    const started = performance.now(), img = decode(Buffer.from(m.jpeg));
    const { data, scale } = letterbox(img, SIZE, PAD);
    const out = await session.run({ [input]: new ort.Tensor('float32', data, [1, 3, SIZE, SIZE]) });
    return { id: m.id, objects: objectsOf(out[output].data, scale, img.width, img.height, m.minScore), ms: Math.round(performance.now() - started) };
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
