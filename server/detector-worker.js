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
//               cash: { score, cells, all, people }: the cash watch's picture (cash-watch.js; nothing above is done for
//               it): the hands in it, found by the palm model on square tiles of the picture (palmTiles) and on a
//               square around each of `people` ([[x, y, w, h]], 0-1: personTiles), and for those at
//               the places of `score` ([[x, y]], 0-1: the hands whose turn it is) how much the cut around the hand
//               looks like bank notes (cashOf; `all`: for every hand found, as the check of a cash alert asks:
//               cash-watch.js cashEvidence), and the same for each of `cells` ([[x, y, w, h]], 0-1: a box, such
//               as a mark of the AI's; its cut is a square around its middle). MediaPipe palm detection (OpenCV Zoo palm_detection_mediapipe_2023feb, Apache-2.0, 3.9 MB,
//               about 6 ms a tile): 192x192 input, red-green-blue 0-1. CLIP ViT-B/16's picture half (OpenAI, MIT;
//               the 8-bit ONNX of Xenova/clip-vit-base-patch16, 87 MB, about 70 ms a cut): 224x224 input, compared
//               with the lines of cash-words.json (scripts/clip-words.mjs made their vectors with its text half).
//               scene: { names, people }: a scene picture instead (analyzer.js watchScene; nothing above is done for
//               it): the same picture model compares parts of the picture (sceneCuts: the whole picture and its four
//               quarters, or a cut around each of `people`, as the scene says) with the lines of each scene of
//               `names` in scene-words.json (flames, a spill, a blocked doorway, a weapon in a hand...), and tells how
//               much each part looks like one of the lines that are the scene (sceneOf). Each part's vector is made
//               once, whatever the number of scenes.
//               plates: { region? }: a plate picture instead (analyzer.js readPlates; nothing above is done for it):
//               a vehicle cut out of a camera's full-size picture, or the AI frame with region ([x, y, w, h], 0-1)
//               around the vehicle. FastALPR's plate finder (open-image-models' YOLOv9-t, MIT, 7.8 MB, about 80 ms a
//               cut) finds the plates in it (platesOf) and its plate reader (fast-plate-ocr's cct_s_v2_global, MIT,
//               5.3 MB, about 30 ms a plate) reads each of the PLATES_MAX surest (plateText).
//               {type:'cashModels', files: [palm, clip]}  the cash watch's two models' files (detector.js, once they
//               are downloaded); they are loaded at the first cash picture
//               {type:'plateModels', files: [finder, reader]}  the same for the plate reader, at its first plate
//               picture; files null: its models are freed (no camera reads plates any more)
//               {type:'close'}        finish the current picture, free the models and end the thread
// Messages out: {type:'ready', pose} (pose: the pose model loaded) | {id, objects:[{label, score, box:[x, y, w, h], zoomed?, pose?}], ms, width, height, poses, poseMs, hands, handsMs} | {id, error}
//               for a cash picture: {id, objects: [], cash: { hands: [{ score, box, cash? }], cells: [0-1, ...] }, ms, width, height}
//               (cash: how much like bank notes, 0-1, on the hands that were looked at; cells: the same per cell)
//               for a scene picture: {id, objects: [], scene: { <name>: [{ box, tile, score, like }] }, ms, width, height}
//               (per part: its box, which tile it is (0 the whole picture, 1-4 its quarters, -1 a cut around a
//               person), how much it looks like the scene, 0-1, and the line it looks most like)
//               for a plate picture: {id, objects: [], plates: [{ box, score, text, chars, conf }], ms, width, height}
//               (per plate, surest first: its box in the picture, how sure the plate finder is of it, 0-1, and what the
//               plate reader read there: plateText)
//               box: fractions of the picture's width and height, top-left origin (like the AI's own boxes);
//               zoomed: found by the zoomed pass or the hands pass; width, height: the picture's, in pixels; pose:
//               { score, kp } (poseOf), on a person whose pose the model found; poses: the people it looked at,
//               poseMs: their time; hands: the hands pass's regions it looked at, handsMs: their time.
// Imported on the main thread (analyzer.js, the tests), it only offers objectsOf, zoomRegion, crop, addZoomed,
// poseSquare, poseOf, handsRegions, palmTiles, palmsOf, cashOf, sceneOf, sceneCuts, cutAround, platesOf, plateText,
// plateInput and LABELS: the models are loaded in a worker alone.
import fs from 'node:fs';
import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { decode, letterbox, nms, iou, sample } from './motion.js';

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

// letterbox's planes (blue, green, red, 0-255) of a size x size input as the pose and palm models take it: pixel by
// pixel, red-green-blue, 0-1.
function toPixels(planes, size) {
  const n = size * size, t = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { t[i * 3] = planes[2 * n + i] / 255; t[i * 3 + 1] = planes[n + i] / 255; t[i * 3 + 2] = planes[i] / 255; }
  return t;
}

// ---------- the cash watch's picture (track.js) ----------
// The palm model's anchors, in the order of its output: a 24x24 grid with 2 anchors a cell, then a 12x12 grid with
// 6, row by row, each the cell's middle as a fraction of the input.
const PALM_SIZE = 192, PALM_ROW = 18, PALM_NMS = 0.3;
const PALM_ANCHORS = [[24, 2], [12, 6]].flatMap(([g, n]) => Array.from({ length: g * g * n }, (_, i) => [(Math.floor(i / n) % g + 0.5) / g, (Math.floor(i / n / g) + 0.5) / g]));
// The squares of a width x height picture the palm model looks at, as whole pixels [{ x, y, side }]: the picture's
// shorter side each, spread evenly along its longer one (two for a 16:9 picture, overlapping a little), so a hand is
// two to three times larger in the model's input than in the whole picture shrunk to it.
export function palmTiles(width, height) {
  const side = Math.min(width, height), long = Math.max(width, height), n = Math.ceil(long / side);
  return Array.from({ length: n }, (_, i) => { const at = n > 1 ? Math.round(i * (long - side) / (n - 1)) : 0; return width >= height ? { x: at, y: 0, side } : { x: 0, y: at, side }; });
}
// The squares around the people in view the palm model looks at too ([[x, y, w, h]] boxes, 0-1: the people the person
// tracker follows, the largest PT_PEOPLE of them): a clerk seen from a ceiling camera across the room has hands of
// 20 px in a 768 px frame, 9 px in the model's input from the picture's own tiles, which it does not find; in a
// square around the person (their box and PT_PAD, PT_MIN px at least) they are twice as large there, and found
// (0.79 against nothing: MOBIL, COUNTER-GAS&REG, 2026-12-20). A person so large that their square is no smaller than
// PT_GAIN of the picture's own tiles gets none: nothing would be larger in it.
const PT_PEOPLE = 2, PT_PAD = 1.15, PT_MIN = 96, PT_GAIN = 0.7;
export function personTiles(people, width, height) {
  const base = Math.min(width, height), out = [];
  for (const [x, y, w, h] of [...(people || [])].sort((a, b) => b[2] * b[3] - a[2] * a[3]).slice(0, PT_PEOPLE)) {
    const side = Math.round(Math.min(base, Math.max(PT_MIN, Math.max(w * width, h * height) * PT_PAD)));
    if (side > base * PT_GAIN) continue;
    const at = (mid, full) => Math.max(0, Math.min(full - side, Math.round(mid * full - side / 2)));
    out.push({ x: at(x + w / 2, width), y: at(y + h / 2, height), side });
  }
  return out;
}
// The hands in the palm model's answer for one tile (boxes: anchors x 18 numbers, the box's middle and size in input
// pixels relative to its anchor, then 7 points; scores: one per anchor, before a sigmoid) of at least minScore, as
// { score, x, y, w, h } in the picture's pixels (tile: its square there).
export function palmsOf(boxes, scores, tile, minScore) {
  const k = tile.side / PALM_SIZE, out = [];
  for (let i = 0; i < PALM_ANCHORS.length; i++) {
    const score = 1 / (1 + Math.exp(-scores[i]));
    if (score < minScore) continue;
    const o = i * PALM_ROW, w = boxes[o + 2] * k, h = boxes[o + 3] * k;
    out.push({ score, x: tile.x + (boxes[o] + PALM_ANCHORS[i][0] * PALM_SIZE) * k - w / 2, y: tile.y + (boxes[o + 1] + PALM_ANCHORS[i][1] * PALM_SIZE) * k - h / 2, w, h });
  }
  return out;
}
// The square cut of a picture around (cx, cy) with the given side, all in pixels (black where it reaches past it).
export const cutAround = (img, cx, cy, side) => { const s = Math.max(8, Math.round(side)); return cut(img, Math.round(cx - s / 2), Math.round(cy - s / 2), s, s); };
// How much a cut looks like the lines of words that carry a flag, 0-1: its picture vector (CLIP's, any length)
// against each line ([{ <flag>?, text, e }], unit vectors), as CLIP scores them (100 x the cosine, then a softmax over
// the lines): { share: the share of the flagged lines, like: the flagged line it looks most like }.
function likeness(vector, words, flag) {
  const n = Math.hypot(...vector) || 1;
  const z = words.map(w => { let d = 0; for (let i = 0; i < vector.length; i++) d += vector[i] * w.e[i]; return 100 * d / n; });
  const top = Math.max(...z), p = z.map(v => Math.exp(v - top)), sum = p.reduce((a, b) => a + b, 0);
  let best = -1;
  words.forEach((w, i) => { if (w[flag] && (best < 0 || p[i] > p[best])) best = i; });
  return { share: Math.round(words.reduce((a, w, i) => a + (w[flag] ? p[i] : 0), 0) / sum * 100) / 100, like: best < 0 ? '' : words[best].text || '' };
}
// How much a cut looks like bank notes, 0-1 (cash-words.json: the lines with cash).
export const cashOf = (vector, words) => likeness(vector, words, 'cash').share;
// How much a part of a picture looks like a scene, { score: 0-1, like: the line it looks most like }
// (scene-words.json: the scene's lines with hit).
export const sceneOf = (vector, words) => { const { share, like } = likeness(vector, words, 'hit'); return { score: share, like }; };
// The parts of a picture a scene is looked for in ([x, y, w, h], fractions): 'tiles', the whole picture and its four
// quarters (flames or a spill fill a part of a wide picture); 'people', a cut around each of the SCENE_PEOPLE largest
// people (their box and SCENE_PAD of it on each side: what a person holds).
const SCENE_PEOPLE = 3, SCENE_PAD = 0.2;
export function sceneCuts(kind, people = []) {
  if (kind !== 'people') return [[0, 0, 1, 1], [0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]];
  return [...people].sort((a, b) => b[2] * b[3] - a[2] * a[3]).slice(0, SCENE_PEOPLE).map(([x, y, w, h]) => {
    const x0 = Math.max(0, x - w * SCENE_PAD), y0 = Math.max(0, y - h * SCENE_PAD);
    return [x0, y0, Math.min(1, x + w * (1 + SCENE_PAD)) - x0, Math.min(1, y + h * (1 + SCENE_PAD)) - y0];
  });
}
// A hand's cut for cashOf: CASH_CUT times the palm's box (the fingers and what they hold reach past the palm), at
// least CASH_CUT_MIN pixels. The palm model's hands count from PALM_SCORE.
const CLIP_SIZE = 224, CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073], CLIP_STD = [0.26862954, 0.26130258, 0.27577711];
// A cell's cut: CELL_CUT times the box's longer side.
// A hand's cut is at least CASH_CUT_W of the picture's width as well: bills in a hand are as long as the hand and stick
// out of it, and a cut that is too tight shows a hand and a strip of paper (the same hand with bills, 768 px frame:
// 0.20 in a 48 px cut, 0.36-0.56 in 60 px, 0.80-0.83 in 77 px, 0.84-0.92 in 95 px; a phone, a knee and a pack of
// cigarettes stay under 0.13 at every size). The palm model's box of a hand is smaller from a zoomed tile
// (personTiles) than from the picture's own, so the cut must not hang on it alone.
const CASH_CUT_W = 0.11;
const CASH_CUT = 2.5, CASH_CUT_MIN = 48, CELL_CUT = 1.4, PALM_SCORE = 0.5, PALMS_MAX = 6, SCORE_REACH = 0.12, SCORE_SIZES = 3;
// letterbox's planes of a size x size input as CLIP (mean, std: its own) and the plate finder (none) take it: red,
// green and blue planes of 0-1, each value less the plane's mean and divided by its spread.
function toPlanes(planes, size, mean = [0, 0, 0], std = [1, 1, 1]) {
  const n = size * size, t = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) for (let i = 0, src = (2 - c) * n; i < n; i++) t[c * n + i] = (planes[src + i] / 255 - mean[c]) / std[c];
  return t;
}

// ---------- the plate reader's picture (analyzer.js readPlates) ----------
// The plate finder takes a 640x640 input (letterbox, grey padding, red-green-blue planes of 0-1, as open-image-models
// prepares it) and answers rows of [batch, x1, y1, x2, y2, class, score] in input pixels, one per plate (it does its
// own suppression). FastALPR keeps the plates from PLATE_SCORE. The plate reader takes each plate cut from the
// picture stretched to 128x64 (plateInput) and answers, for each of a plate's OCR_SLOTS places, how likely each
// character of PLATE_ALPHABET is there, already 0-1 (its last character, the pad, fills the places of a shorter plate).
const PLATE_SIZE = 640, PLATE_SCORE = 0.4, PLATES_MAX = 2, OCR_W = 128, OCR_H = 64, OCR_SLOTS = 10;
const PLATE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_', PLATE_PAD_CHAR = '_';
// The plates in the plate finder's answer (rows: n rows of 7 numbers) of at least minScore, as boxes in the
// picture's pixels { x, y, w, h, score } (scale: model pixels per picture pixel, letterbox), surest first.
export function platesOf(rows, n, scale, minScore = PLATE_SCORE) {
  const out = [];
  for (let i = 0, o = 0; i < n; i++, o += 7) {
    const score = rows[o + 6], x = rows[o + 1] / scale, y = rows[o + 2] / scale, w = rows[o + 3] / scale - x, h = rows[o + 4] / scale - y;
    if (score >= minScore && w > 0 && h > 0) out.push({ x, y, w, h, score });
  }
  return out.sort((a, b) => b.score - a.score);
}
// A plate's text in the plate reader's answer (probs: OCR_SLOTS places x the alphabet's characters), as fast-plate-ocr
// decodes it: the likeliest character of each place, the pads at the end left out. chars: how likely each character
// of the text is (0-1); conf: the mean over all places, as FastALPR gives a reading's confidence.
export function plateText(probs, slots = OCR_SLOTS, alphabet = PLATE_ALPHABET) {
  const n = alphabet.length, best = [];
  for (let k = 0; k < slots; k++) {
    let j = 0;
    for (let c = 1; c < n; c++) if (probs[k * n + c] > probs[k * n + j]) j = c;
    best.push([alphabet[j], probs[k * n + j]]);
  }
  let len = slots; while (len > 0 && best[len - 1][0] === PLATE_PAD_CHAR) len--;
  const r = v => Math.round(v * 100) / 100;
  return { text: best.slice(0, len).map(b => b[0]).join(''), chars: best.slice(0, len).map(b => r(b[1])), conf: r(best.reduce((s, b) => s + b[1], 0) / slots) };
}
// The plate reader's input for a plate's box ({ x, y, w, h }, pixels) in a decoded picture: the box as whole pixels,
// kept inside the picture (FastALPR's cut), stretched to OCR_W x OCR_H as OpenCV's linear resize does it, pixel by
// pixel red, green and blue of 0-255.
export function plateInput(img, b) {
  const x0 = Math.max(0, Math.trunc(b.x)), y0 = Math.max(0, Math.trunc(b.y));
  const x1 = Math.max(x0 + 1, Math.min(img.width, Math.trunc(b.x + b.w))), y1 = Math.max(y0 + 1, Math.min(img.height, Math.trunc(b.y + b.h)));
  const sx = (x1 - x0) / OCR_W, sy = (y1 - y0) / OCR_H, t = new Uint8Array(OCR_W * OCR_H * 3);
  for (let y = 0; y < OCR_H; y++) {
    const py = Math.min(y1 - 1, Math.max(y0, y0 + (y + 0.5) * sy - 0.5));
    for (let x = 0; x < OCR_W; x++) {
      const px = Math.min(x1 - 1, Math.max(x0, x0 + (x + 0.5) * sx - 0.5)), o = (y * OCR_W + x) * 3;
      for (let c = 0; c < 3; c++) t[o + c] = Math.round(sample(img, px, py, c));
    }
  }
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
      const out = await poseSession.run({ [poseSession.inputNames[0]]: new ort.Tensor('float32', toPixels(letterbox(cut(img, sq.x, sq.y, sq.side, sq.side), POSE_SIZE).data, POSE_SIZE), [1, POSE_SIZE, POSE_SIZE, 3]) });
      const pose = poseOf(out[poseSession.outputNames[0]].data, out[poseSession.outputNames[1]].data[0], sq, img.width, img.height);
      if (pose) o.pose = pose;
    }
    return people.length;
  }
  // The cash watch's two models, loaded at its first picture (their files come once detector.js has them).
  const opts = { logSeverityLevel: 3, intraOpNumThreads: workerData.threads || 2, graphOptimizationLevel: 'all' };
  let cashFiles = null, cashModels = null;
  const loadCash = () => cashModels ||= (async () => {
    if (!cashFiles) throw new Error('The cash watch has no models yet');
    const words = JSON.parse(fs.readFileSync(new URL('./cash-words.json', import.meta.url), 'utf8')).words;
    const scenes = JSON.parse(fs.readFileSync(new URL('./scene-words.json', import.meta.url), 'utf8')).scenes;
    return { palm: await ort.InferenceSession.create(cashFiles.palm, opts), clip: await ort.InferenceSession.create(cashFiles.clip, opts), words, scenes };
  })().catch(e => { cashModels = null; throw e; });
  // A part of a picture as the picture model's vector.
  const vectorOf = async (clip, part) => (await clip.run({ pixel_values: new ort.Tensor('float32', toPlanes(letterbox(part, CLIP_SIZE).data, CLIP_SIZE, CLIP_MEAN, CLIP_STD), [1, 3, CLIP_SIZE, CLIP_SIZE]) })).image_embeds.data;
  // The plate reader's two models, loaded at its first picture (their files come once detector.js has them), and freed
  // when no camera reads plates any more (freePlates: after the pictures before it).
  let plateFiles = null, plateModels = null;
  const loadPlates = () => plateModels ||= (async () => {
    if (!plateFiles) throw new Error('The plate reader has no models yet');
    return { finder: await ort.InferenceSession.create(plateFiles.finder, opts), reader: await ort.InferenceSession.create(plateFiles.reader, opts) };
  })().catch(e => { plateModels = null; throw e; });
  const freePlates = async () => { const p = await plateModels?.catch(() => null); plateModels = null; try { await p?.finder.release(); await p?.reader.release(); } catch { /* freed with the thread */ } };
  async function platePass(img, q) {
    const { finder, reader } = await loadPlates(), part = q.region ? crop(img, q.region) : { ...img, region: [0, 0, 1, 1] }, r = part.region;
    const { data, scale } = letterbox(part, PLATE_SIZE, PAD);
    const out = (await finder.run({ [finder.inputNames[0]]: new ort.Tensor('float32', toPlanes(data, PLATE_SIZE), [1, 3, PLATE_SIZE, PLATE_SIZE]) }))[finder.outputNames[0]];
    const k = v => Math.round(v * 1000) / 1000, plates = [];
    for (const b of platesOf(out.data, out.dims[0], scale).slice(0, PLATES_MAX)) {
      const read = await reader.run({ [reader.inputNames[0]]: new ort.Tensor('uint8', plateInput(part, b), [1, OCR_H, OCR_W, 3]) });
      plates.push({ box: [k(r[0] + b.x / part.width * r[2]), k(r[1] + b.y / part.height * r[3]), k(b.w / part.width * r[2]), k(b.h / part.height * r[3])], score: Math.round(b.score * 100) / 100, ...plateText((read.plate || read[reader.outputNames[0]]).data) });
    }
    return plates;
  }
  async function scenePass(img, q) {
    const { clip, scenes } = await loadCash(), vectors = {}, out = {};
    for (const name of q.names || []) {
      const s = scenes[name]; if (!s) continue;
      const cuts = sceneCuts(s.cuts, q.people || []);
      vectors[s.cuts] ||= await cuts.reduce(async (list, box) => [...await list, await vectorOf(clip, crop(img, box))], Promise.resolve([]));
      out[name] = cuts.map((box, i) => ({ box: box.map(v => Math.round(v * 1000) / 1000), tile: s.cuts === 'people' ? -1 : i, ...sceneOf(vectors[s.cuts][i], s.words) }));
    }
    return out;
  }
  async function cashPass(img, q) {
    const { palm, clip, words } = await loadCash(), W = img.width, H = img.height, found = [];
    for (const tile of [...palmTiles(W, H), ...personTiles(q.people, W, H)]) {
      const out = await palm.run({ [palm.inputNames[0]]: new ort.Tensor('float32', toPixels(letterbox(cut(img, tile.x, tile.y, tile.side, tile.side), PALM_SIZE).data, PALM_SIZE), [1, PALM_SIZE, PALM_SIZE, 3]) });
      const a = out[palm.outputNames[0]], b = out[palm.outputNames[1]], boxesFirst = a.dims.at(-1) === PALM_ROW;
      found.push(...palmsOf((boxesFirst ? a : b).data, (boxesFirst ? b : a).data, tile, PALM_SCORE));
    }
    const looksLike = async part => cashOf(await vectorOf(clip, part), words);
    const r = v => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
    const hands = nms(found, PALM_NMS).slice(0, PALMS_MAX).map(f => ({ score: Math.round(f.score * 100) / 100, box: [r(f.x / W), r(f.y / H), r((f.x + f.w) / W) - r(f.x / W), r((f.y + f.h) / H) - r(f.y / H)].map(v => Math.round(v * 1000) / 1000), px: f }));
    // The hands to look at: the nearest one to each place asked for (where the hand was a picture ago: it may have
    // moved SCORE_REACH of the picture's width since, or SCORE_SIZES times its own size).
    // The nearest pairs first, as cash-watch.js matches them.
    const pairs = (q.score || []).flatMap(p => hands.map(h => ({ p, h, d: Math.hypot(p[0] * W - h.px.x - h.px.w / 2, p[1] * H - h.px.y - h.px.h / 2) })).filter(x => x.d <= Math.max(SCORE_SIZES * Math.max(x.h.px.w, x.h.px.h), SCORE_REACH * W))), done = new Set();
    const around = h => cutAround(img, h.px.x + h.px.w / 2, h.px.y + h.px.h / 2, Math.max(CASH_CUT_MIN, CASH_CUT_W * W, CASH_CUT * Math.max(h.px.w, h.px.h)));
    for (const { p, h } of pairs.sort((a, b) => a.d - b.d)) {
      if (done.has(p) || h.cash !== undefined) continue;
      done.add(p);
      h.cash = await looksLike(around(h));
    }
    if (q.all) for (const h of hands) if (h.cash === undefined) h.cash = await looksLike(around(h));
    const cells = [];
    for (const [x, y, w, h] of q.cells || []) cells.push(await looksLike(cutAround(img, (x + w / 2) * W, (y + h / 2) * H, Math.max(CASH_CUT_MIN, CELL_CUT * Math.max(w * W, h * H)))));
    return { hands: hands.map(({ px, ...h }) => h), cells };
  }
  async function handle(m) {
    const started = performance.now(), img = decode(Buffer.from(m.jpeg));
    if (m.cash) return { id: m.id, objects: [], cash: await cashPass(img, m.cash), ms: Math.round(performance.now() - started), width: img.width, height: img.height };
    if (m.scene) return { id: m.id, objects: [], scene: await scenePass(img, m.scene), ms: Math.round(performance.now() - started), width: img.width, height: img.height };
    if (m.plates) return { id: m.id, objects: [], plates: await platePass(img, m.plates), ms: Math.round(performance.now() - started), width: img.width, height: img.height };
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
    if (m.type === 'close') { current.finally(async () => { await session.release(); await poseSession?.release(); const c = await cashModels?.catch(() => null); await c?.palm.release(); await c?.clip.release(); await freePlates(); parentPort.close(); }); return; }
    if (m.type === 'cashModels') { cashFiles = { palm: m.files[0], clip: m.files[1] }; return; }
    if (m.type === 'plateModels') {
      plateFiles = m.files ? { finder: m.files[0], reader: m.files[1] } : null;
      if (!m.files) current = current.then(freePlates);
      return;
    }
    current = current.then(() => handle(m)).then(r => parentPort.postMessage(r), e => parentPort.postMessage({ id: m.id, error: e.message }));
  });
  parentPort.postMessage({ type: 'ready', pose: !!poseSession });
}
