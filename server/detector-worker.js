// The person check's worker thread (started by detector.js): finds the people, vehicles and other everyday objects
// (the 80 COCO classes) in one picture at a time, off the main thread, with YOLOX-S (OpenCV Zoo
// object_detection_yolox_2022nov, Apache-2.0; about 38 ms a picture on the store's server): 640x640 input,
// letterboxed with grey (114) padding, blue-green-red planes of 0-255, as the model was trained.
// Messages in:  {id, jpeg, minScore, region?, want?}  a picture (an AI frame, at the camera's AI frame width);
//               region ([x, y, w, h], fractions): where the picture moved, and want: the labels that matter (a person,
//               vehicles). When the whole picture shows none of them, the model looks once more at the region alone,
//               enlarged to its input (the zoomed pass): a person far down an aisle is a few dozen pixels in a 768-wide
//               frame shrunk to 640, too small for the model, and two to three times larger in the zoomed pass.
//               pose: the people's poses too (the person tracker's pictures on a camera a theft rule watches): each
//               person at least POSE_MIN_PX tall (the POSE_MAX tallest) gets the pose model's look, on a square cut
//               around them (poseSquare). MediaPipe BlazePose (OpenCV Zoo pose_estimation_mediapipe_2023mar,
//               Apache-2.0, 5.6 MB, about 6 ms a person at full precision): 256x256 input, red-green-blue values of 0-1, the person
//               upright in the middle; 33 body points, of which the tracker uses 13 (POSE_POINTS).
//               hands: { first, skip } (people.js handsTurn; sent only while the detector has nothing else waiting:
//               detector.js): the hands pass, for the merchandise in people's hands (people.js followItems): of the
//               people in the picture, the HANDS_MAX whose turn it is (handsWho) have their hands found, by the palm
//               model on a square around them (personTiles) and by their pose, and a square around those hands (or
//               around the person, when neither sees one: handsRegion) goes to the goods detector, enlarged to its
//               input: an item in a hand is a dozen pixels in the whole picture, and two to four times larger there.
//               The goods, bags and baskets it finds (goods.js goodsOf) join the picture's objects, and each such
//               person gets their palms (hands). The goods detector is D-FINE-S trained on Objects365 (Apache-2.0,
//               42 MB, about as long a run as YOLOX-S): 640x640 input, stretched, red-green-blue planes of 0-1. Until
//               its file is there the person check's model looks in its place, at the posed people's hands alone.
//               people: the people's boxes, already found (a sharper cut of them: analyzer.js sharpPoses): the model
//               does not look for objects; those people are the objects, and the poses and the hands pass are made.
//               cash: { score, cells, all, people }: the cash watch's picture (cash-watch.js; nothing above is done for
//               it): the hands in it, found by the palm model on square tiles of the picture (palmTiles) and on a
//               square around each of `people` ([[x, y, w, h]], 0-1: personTiles), and for those at
//               the places of `score` ([[x, y]], 0-1: the hands whose turn it is) how much the cut around the hand
//               looks like bank notes (cashOf; `all`: for every hand found, as the check of a cash alert asks:
//               cash-watch.js cashEvidence), and the same for each of `cells` ([[x, y, w, h]], 0-1: a box, such
//               as a mark of the AI's; its cut is a square around its middle). MediaPipe palm detection (OpenCV Zoo palm_detection_mediapipe_2023feb, Apache-2.0, 3.9 MB,
//               about 2 ms a tile): 192x192 input, red-green-blue 0-1. CLIP ViT-B/16's picture half (OpenAI, MIT;
//               the 8-bit ONNX of Xenova/clip-vit-base-patch16, 87 MB, about 130 ms a cut at full precision): 224x224 input, compared
//               with the lines of cash-words.json (scripts/clip-words.mjs made their vectors with its text half).
//               scene: { names, people }: a scene picture instead (analyzer.js watchScene; nothing above is done for
//               it): the same picture model compares parts of the picture (sceneCuts: the whole picture and its four
//               quarters, or a cut around each of `people`, as the scene says) with the lines of each scene of
//               `names` in scene-words.json (flames, a spill, a blocked doorway, a weapon in a hand...), and tells how
//               much each part looks like one of the lines that are the scene (sceneOf). Each part's vector is made
//               once, whatever the number of scenes.
//               plates: { region? }: a plate picture instead (analyzer.js readPlates; nothing above is done for it):
//               a vehicle cut out of a camera's full-size picture, or the AI frame with region ([x, y, w, h], 0-1)
//               around the vehicle. FastALPR's plate finder (open-image-models' YOLOv9-t, MIT, 7.8 MB, about 16 ms a
//               cut) finds the plates in it (platesOf) and its plate reader (fast-plate-ocr's cct_s_v2_global, MIT,
//               5.3 MB, about 6 ms a plate) reads each of the PLATES_MAX surest (plateText).
//               {type:'cashModels', files: [palm, clip]}  the cash watch's two models' files (detector.js, once they
//               are downloaded); they are loaded at the first cash picture
//               {type:'plateModels', files: [finder, reader]}  the same for the plate reader, at its first plate
//               picture; files null: its models are freed (no camera reads plates any more)
//               {type:'goodsModels', files: [goods, palm]}  the hands pass's two models, at its first picture
//               {type:'close'}        finish the current picture, free the models and end the thread
// Messages out: {type:'ready', pose} (pose: the pose model loaded) | {id, objects:[{label, score, box:[x, y, w, h],
// zoomed?, pose?, hands?, goods?, faint?}], ms, width, height, poses, poseMs, hands, handsMs} | {id, error}
//               for a cash picture: {id, objects: [], cash: { hands: [{ score, box, cash?, like? }], cells: [0-1, ...] }, ms, width, height}
//               (cash: how much like bank notes, 0-1, on the hands that were looked at; like: what such a hand holds, by
//               name, when the picture model can tell: heldOf; cells: the bank note score per cell)
//               for a scene picture: {id, objects: [], scene: { <name>: [{ box, tile, score, like }] }, ms, width, height}
//               (per part: its box, which tile it is (0 the whole picture, 1-4 its quarters, -1 a cut around a
//               person), how much it looks like the scene, 0-1, and the line it looks most like)
//               for a plate picture: {id, objects: [], plates: [{ box, score, text, chars, conf }], ms, width, height}
//               (per plate, surest first: its box in the picture, how sure the plate finder is of it, 0-1, and what the
//               plate reader read there: plateText)
//               box: fractions of the picture's width and height, top-left origin (like the AI's own boxes);
//               zoomed: found by the zoomed pass or the hands pass; width, height: the picture's, in pixels; pose:
//               { score, kp } (poseOf), on a person whose pose the model found; poses: the people it looked at,
//               poseMs: their time; hands: the hands pass's regions it looked at, handsMs: their time (an object's hands: the
//               palms [{ score, box }] of a person it looked at, [] when it saw none; goods: true: the goods detector's, for the
//               item tracker alone: its bags and knives are guesses at what is in a hand).
//               health: true: a camera health picture instead (camera-health.js; nothing above is done for it): what
//               the health check reads from it (cv.js healthOf).
// Messages out (health): {id, objects: [], health: { sharp, light, color, edges, near }, ms, width, height}
//               {id: 'bench', bench: ms, at}  the CPU tuning's measurement instead (detector.js benchmark): the person
//               check's model run again and again from `at` for that long; out: {id, bench: [each run's ms]}
//               faint (with a picture): the people from this score up too (under minScore: faint: true, no pose), and
//               the goods of the hands pass from GOODS_FAINT.
// Every model runs on the detection engine (inference.js: OpenVINO), and every model's input is cut, scaled and
// converted by OpenCV (cv.js Picture.input). The models whose numbers must stay as they were run at full precision
// (f32): the pose model, the picture model (CLIP); the others at the engine's own choice for the processor. Imported
// on the main thread (analyzer.js, the tests), it only offers objectsOf, zoomRegion, crop, addZoomed, poseSquare,
// poseOf, handsWho, handsRegion, palmTiles, palmsOf, cashOf, heldOf, sceneOf, sceneCuts, cutAround, platesOf,
// plateText, plateRect and LABELS: the models (and OpenCV) are loaded in a worker alone.
import fs from 'node:fs';
import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { decode, nms, iou } from './motion.js';
import { overlap } from '../public/js/boxes.js';
import { goodsOf, isGoods } from './goods.js';
import { loadCv, Picture, healthOf } from './cv.js';
import { load } from './inference.js';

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

// The part of a width x height picture inside region ([x, y, w, h], fractions), in whole pixels: { rect: [x, y, w,
// h] (the cut, cv.js Picture.input), width, height (its size), region: the region it really covers (fractions) }.
export function crop(width, height, region) {
  const x0 = Math.max(0, Math.floor(region[0] * width)), y0 = Math.max(0, Math.floor(region[1] * height));
  const x1 = Math.min(width, Math.max(x0 + 1, Math.ceil((region[0] + region[2]) * width))), y1 = Math.min(height, Math.max(y0 + 1, Math.ceil((region[1] + region[3]) * height)));
  return { rect: [x0, y0, x1 - x0, y1 - y0], width: x1 - x0, height: y1 - y0, region: [x0 / width, y0 / height, (x1 - x0) / width, (y1 - y0) / height] };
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
// The people whose hands the hands pass looks at in a picture (its objects): HANDS_MAX of them, those in turn.first
// (boxes of the picture before, in order: people.js handsTurn) before the others, the tallest of those first; none in
// turn.skip (staff). A person is the one of a box they overlap by HANDS_SAME.
const HANDS_MAX = 2, HANDS_SAME = 0.3;
export function handsWho(objects, turn) {
  const at = (boxes, o) => (boxes || []).findIndex(b => overlap(b, o.box) >= HANDS_SAME), rank = o => { const i = at(turn?.first, o); return i < 0 ? Infinity : i; };
  return objects.filter(o => o.label === 'person' && !o.faint && at(turn?.skip, o) < 0).map(o => ({ o, r: rank(o) }))
    .sort((a, b) => (a.r === b.r ? b.o.box[3] - a.o.box[3] : a.r - b.r)).slice(0, HANDS_MAX).map(x => x.o);
}
// The region (as fractions of a picture of width x height pixels) the hands pass enlarges for one person: a square
// around their hands (the wrists their pose sees, from HAND_VIS, and the palms of the palm model, o.hands) with HAND_PAD
// of the person's height on each side; without any hand, around the person and BODY_PAD of their height (anyone: false:
// none then). At least SIZE / HANDS_ZOOM pixels a side (no more enlarged than that), kept inside the picture. gain: null
// when the model's input enlarges it less than that. The goods detector needs some of the person and the place around
// a hand to see what is in it: of 95 labeled frames with an item in a hand (MERL Shopping), it found something at the
// hand in 59 with these numbers, in 43 with the hands cut out close (0.15 and 4 times).
const HAND_VIS = 0.3, HAND_PAD = 0.5, BODY_PAD = 0.25, HANDS_GAIN = 1.6, HANDS_ZOOM = 2.5;
const WRISTS = [Object.keys(POSE_POINTS).indexOf('lWrist'), Object.keys(POSE_POINTS).indexOf('rWrist')];
export function handsRegion(o, width, height, { anyone = true, gain = 0 } = {}) {
  const [x, y, w, h] = o.box, r = v => Math.round(v * 1000) / 1000, wrists = WRISTS.map(i => o.pose?.kp[i]).filter(p => p && p[2] >= HAND_VIS);
  let rects = [...wrists.map(p => [p[0], p[1], 0, 0]), ...(o.hands || []).map(p => p.box)], pad = HAND_PAD * h * height;
  if (!rects.length) { if (!anyone) return null; rects = [o.box]; pad = BODY_PAD * h * height; }
  const x0 = Math.min(...rects.map(b => b[0])) * width - pad, x1 = Math.max(...rects.map(b => b[0] + b[2])) * width + pad, y0 = Math.min(...rects.map(b => b[1])) * height - pad, y1 = Math.max(...rects.map(b => b[1] + b[3])) * height + pad;
  const side = Math.min(width, height, Math.max(SIZE / HANDS_ZOOM, x1 - x0, y1 - y0));
  if (SIZE / side < gain) return null;
  const at = (mid, full) => Math.min(full - side, Math.max(0, mid - side / 2));
  return [r(at((x0 + x1) / 2, width) / width), r(at((y0 + y1) / 2, height) / height), r(side / width), r(side / height)];
}

// A square cut ({ x, y, side }, whole pixels) as the pose and palm models take it: pixel by pixel, red-green-blue,
// 0-1, black where it reaches past the picture.
const squareInput = (pic, sq, size) => pic.input({ rect: [sq.x, sq.y, sq.side, sq.side], size, layout: 'pixels', scale: 1 / 255 }).data;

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
// (large: a square of them all the same, for the hands pass, which looks at no other tile.)
const PT_PEOPLE = 2, PT_PAD = 1.15, PT_MIN = 96, PT_GAIN = 0.7;
export function personTiles(people, width, height, large = false) {
  const base = Math.min(width, height), out = [];
  for (const [x, y, w, h] of [...(people || [])].sort((a, b) => b[2] * b[3] - a[2] * a[3]).slice(0, PT_PEOPLE)) {
    const side = Math.round(Math.min(base, Math.max(PT_MIN, Math.max(w * width, h * height) * PT_PAD)));
    if (side > base * PT_GAIN && !large) continue;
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
// The square cut around (cx, cy) with the given side, all in pixels, as a rect [x, y, side, side] of whole pixels (it
// may reach past the picture: black there, cv.js Picture.input).
export const cutAround = (cx, cy, side) => { const s = Math.max(8, Math.round(side)); return [Math.round(cx - s / 2), Math.round(cy - s / 2), s, s]; };
// How much a cut looks like the lines of words that carry a flag, 0-1: its picture vector (CLIP's, any length)
// against each line ([{ <flag>?, text, e }], unit vectors), as CLIP scores them (100 x the cosine, then a softmax over
// the lines): { share: the share of the flagged lines, like: the flagged line it looks most like }.
function likeness(vector, words, flag) {
  const p = shares(vector, words);
  let best = -1;
  words.forEach((w, i) => { if (w[flag] && (best < 0 || p[i] > p[best])) best = i; });
  return { share: Math.round(words.reduce((a, w, i) => a + (w[flag] ? p[i] : 0), 0) * 100) / 100, like: best < 0 ? '' : words[best].text || '' };
}
// Each line's share of a cut (the softmax over the lines, likeness above), in the lines' order.
function shares(vector, words) {
  const n = Math.hypot(...vector) || 1;
  const z = words.map(w => { let d = 0; for (let i = 0; i < vector.length; i++) d += vector[i] * w.e[i]; return 100 * d / n; });
  const top = Math.max(...z), p = z.map(v => Math.exp(v - top)), sum = p.reduce((a, b) => a + b, 0);
  return p.map(v => v / sum);
}
// How much a cut looks like bank notes, 0-1 (cash-words.json: the lines with cash). The lines that are only there
// for a name (extra: heldOf) do not count: the score stays as it was measured.
export const cashOf = (vector, words) => likeness(vector, words.filter(w => !w.extra), 'cash').share;
// What a hand holds, as the picture model names it: the name of the line its cut looks most like among all the lines
// (cash-words.json name: 'lottery ticket', 'scratch card', 'coins', 'phone', 'receipt', 'card', 'cigarettes',
// 'merchandise', 'paper', 'cash'), when that line has one and the lines of that name together are at least HELD_SHARE
// of the softmax; else '' (an empty hand, a counter, or nothing it can tell). A name is the model's best guess of a
// small cut, never a measurement: the words on a box say what to look at, not what is true.
const HELD_SHARE = 0.5;
export function heldOf(vector, words) {
  const p = shares(vector, words), name = words[p.indexOf(Math.max(...p))]?.name;
  return name && words.reduce((a, w, i) => a + (w.name === name ? p[i] : 0), 0) >= HELD_SHARE ? name : '';
}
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

// ---------- the hands pass (people.js followItems) ----------
// The goods detector's scores are low on a small picture (0.25 to 0.45 on a box that is right): a good counts from
// GOODS_SCORE and keeps a track from GOODS_FAINT; what is held is decided by how it moves with a hand, not by its
// score. A palm counts from GOODS_PALM, lower than the cash watch's, on the person it was looked for: inside their
// outline or PALM_OFF of its size outside (an arm that reaches out), and no larger than PALM_BIG of it (a plain shirt).
const GOODS_SCORE = 0.2, GOODS_FAINT = 0.12, GOODS_PALM = 0.4, PALM_OFF = 0.15, PALM_BIG = 0.25;

// ---------- the plate reader's picture (analyzer.js readPlates) ----------
// The plate finder takes a 640x640 input (letterbox, grey padding, red-green-blue planes of 0-1, as open-image-models
// prepares it) and answers rows of [batch, x1, y1, x2, y2, class, score] in input pixels, one per plate (it does its
// own suppression). FastALPR keeps the plates from PLATE_SCORE. The plate reader takes each plate cut from the
// picture stretched to 128x64 (plateRect) and answers, for each of a plate's OCR_SLOTS places, how likely each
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
// The plate reader's cut for a plate's box ({ x, y, w, h }, pixels) in a width x height picture: the box as whole
// pixels, kept inside the picture (FastALPR's cut), as a rect [x, y, w, h]. It is stretched to OCR_W x OCR_H by
// OpenCV's linear resize, as FastALPR does it, pixel by pixel red, green and blue of 0-255 (the worker below).
export function plateRect(b, width, height) {
  const x0 = Math.max(0, Math.min(width - 1, Math.trunc(b.x))), y0 = Math.max(0, Math.min(height - 1, Math.trunc(b.y)));
  const x1 = Math.max(x0 + 1, Math.min(width, Math.trunc(b.x + b.w))), y1 = Math.max(y0 + 1, Math.min(height, Math.trunc(b.y + b.h)));
  return [x0, y0, x1 - x0, y1 - y0];
}

if (!isMainThread) {
  await loadCv();
  // threads: the CPU threads of one model run (detector.js: the tuning's); cache: where the engine keeps the models
  // it compiled (inference.js).
  const opts = { threads: workerData.threads || 2, cache: workerData.cache || '' }, exact = { ...opts, precision: 'f32' };
  const det = await load(workerData.model, opts);
  // The objects in a part of the picture (crop: null for the whole picture).
  async function run(pic, part, minScore) {
    const { data, scale } = pic.input({ rect: part?.rect, size: SIZE, pad: PAD, order: 'bgr' });
    const out = await det.run(data, [1, 3, SIZE, SIZE]);
    return objectsOf(out[det.outputs[0]].data, scale, part ? part.width : pic.width, part ? part.height : pic.height, minScore);
  }
  // The pose model, when detector.js has it (a failed download, or a model that does not load, leaves the person check
  // running without poses).
  const poseModel = workerData.pose ? await load(workerData.pose, exact).catch(() => null) : null;
  async function poses(pic, objects) {
    const people = objects.filter(o => o.label === 'person' && !o.faint && o.box[3] * pic.height >= POSE_MIN_PX).sort((a, b) => b.box[3] - a.box[3]).slice(0, POSE_MAX);
    for (const o of people) {
      const sq = poseSquare(o.box, pic.width, pic.height);
      const out = await poseModel.run(squareInput(pic, sq, POSE_SIZE), [1, POSE_SIZE, POSE_SIZE, 3]);
      const pose = poseOf(out[poseModel.outputs[0]].data, out[poseModel.outputs[1]].data[0], sq, pic.width, pic.height);
      if (pose) o.pose = pose;
    }
    return people.length;
  }
  // The palm model, for the cash watch and the hands pass: loaded once, by the first of them.
  let palmModel = null;
  const loadPalm = file => palmModel ||= load(file, opts).catch(e => { palmModel = null; throw e; });
  // The cash watch's two models, loaded at its first picture (their files come once detector.js has them).
  let cashFiles = null, cashModels = null;
  const loadCash = () => cashModels ||= (async () => {
    if (!cashFiles) throw new Error('The cash watch has no models yet');
    const words = JSON.parse(fs.readFileSync(new URL('./cash-words.json', import.meta.url), 'utf8')).words;
    const scenes = JSON.parse(fs.readFileSync(new URL('./scene-words.json', import.meta.url), 'utf8')).scenes;
    return { palm: await loadPalm(cashFiles.palm), clip: await load(cashFiles.clip, exact), words, scenes };
  })().catch(e => { cashModels = null; throw e; });
  // A part of a picture (rect: whole pixels) as the picture model's vector.
  const vectorOf = async (clip, pic, rect) => (await clip.run(pic.input({ rect, size: CLIP_SIZE, scale: 1 / 255, mean: CLIP_MEAN, std: CLIP_STD }).data, [1, 3, CLIP_SIZE, CLIP_SIZE])).image_embeds.data;
  // The palm model's hands in the square tiles of a picture, of at least minScore: { score, x, y, w, h } (pixels), one
  // per hand, the surest first.
  async function palmsIn(palm, pic, tiles, minScore) {
    const found = [];
    for (const tile of tiles) {
      const out = await palm.run(squareInput(pic, tile, PALM_SIZE), [1, PALM_SIZE, PALM_SIZE, 3]);
      const a = out[palm.outputs[0]], b = out[palm.outputs[1]], boxesFirst = a.dims.at(-1) === PALM_ROW;
      found.push(...palmsOf((boxesFirst ? a : b).data, (boxesFirst ? b : a).data, tile, minScore));
    }
    return nms(found, PALM_NMS);
  }
  // The hands pass's two models, loaded at its first picture (their files come once detector.js has them); null when one
  // does not load (the pass goes on with the person check's model: the tracker's picture must not fail for it).
  let goodsFiles = null, goodsModels = null;
  const loadGoods = () => goodsModels ||= (async () => ({ goods: await load(goodsFiles.goods, { ...opts, shape: [1, 3, SIZE, SIZE] }), palm: await loadPalm(goodsFiles.palm) }))()
    .catch(e => { console.warn('[detector] goods detector not loaded:', e.message); return null; });
  // The hands pass (turn: people.js handsTurn; the picture's objects with their poses): the objects with the goods, bags and
  // baskets at the hands it looked at, and how many regions those were. Without its models, YOLOX-S's own at the posed hands.
  async function handsPass(pic, objects, turn, minScore) {
    const who = handsWho(objects, turn), W = pic.width, H = pic.height, r = v => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
    const m = goodsFiles && who.length ? await loadGoods() : null; let regions = 0;
    for (const o of who) {
      if (m) {
        const [x, y, w, h] = o.box, mine = f => { const cx = (f.x + f.w / 2) / W, cy = (f.y + f.h / 2) / H; return Math.max(f.w, f.h) <= PALM_BIG * Math.max(w * W, h * H) && cx >= x - PALM_OFF * w && cx <= x + w + PALM_OFF * w && cy >= y - PALM_OFF * h && cy <= y + h + PALM_OFF * h; };
        o.hands = (await palmsIn(m.palm, pic, personTiles([o.box], W, H, true), GOODS_PALM)).filter(mine).slice(0, 2).map(f => ({ score: Math.round(f.score * 100) / 100, box: [r(f.x / W), r(f.y / H), r(f.w / W), r(f.h / H)] }));
      }
      const region = handsRegion(o, W, H, m ? {} : { anyone: false, gain: HANDS_GAIN });
      if (!region) continue;
      const part = crop(W, H, region); regions++;
      let found;
      if (m) {
        const out = await m.goods.run(pic.input({ rect: part.rect, size: [SIZE, SIZE], scale: 1 / 255 }).data, [1, 3, SIZE, SIZE]), z = out.logits || out[m.goods.outputs[0]], b = out.pred_boxes || out[m.goods.outputs[1]];
        found = goodsOf(z.data, b.data, z.dims[2], GOODS_SCORE, GOODS_FAINT).map(o => ({ ...o, goods: true }));
      } else found = (await run(pic, part, minScore)).filter(o => isGoods(o.label));
      objects = addZoomed(objects, found, part.region);
    }
    return { objects, regions };
  }
  // The plate reader's two models, loaded at its first picture (their files come once detector.js has them), and freed
  // when no camera reads plates any more (after the pictures before that).
  let plateFiles = null, plateModels = null;
  const loadPlates = () => plateModels ||= (async () => {
    if (!plateFiles) throw new Error('The plate reader has no models yet');
    return { finder: await load(plateFiles.finder, opts), reader: await load(plateFiles.reader, opts) };
  })().catch(e => { plateModels = null; throw e; });
  async function platePass(pic, q) {
    const { finder, reader } = await loadPlates(), part = q.region ? crop(pic.width, pic.height, q.region) : { rect: null, width: pic.width, height: pic.height, region: [0, 0, 1, 1] }, r = part.region;
    const { data, scale } = pic.input({ rect: part.rect, size: PLATE_SIZE, pad: PAD, scale: 1 / 255 });
    const out = (await finder.run(data, [1, 3, PLATE_SIZE, PLATE_SIZE]))[finder.outputs[0]];
    const k = v => Math.round(v * 1000) / 1000, plates = [], [ox, oy] = part.rect || [0, 0];
    for (const b of platesOf(out.data, out.dims[0], scale).slice(0, PLATES_MAX)) {
      const [x, y, w, h] = plateRect(b, part.width, part.height);
      const read = await reader.run(pic.input({ rect: [ox + x, oy + y, w, h], size: [OCR_W, OCR_H], u8: true }).data, [1, OCR_H, OCR_W, 3], 'u8');
      plates.push({ box: [k(r[0] + b.x / part.width * r[2]), k(r[1] + b.y / part.height * r[3]), k(b.w / part.width * r[2]), k(b.h / part.height * r[3])], score: Math.round(b.score * 100) / 100, ...plateText((read.plate || read[reader.outputs[0]]).data) });
    }
    return plates;
  }
  async function scenePass(pic, q) {
    const { clip, scenes } = await loadCash(), vectors = {}, out = {};
    for (const name of q.names || []) {
      const s = scenes[name]; if (!s) continue;
      const cuts = sceneCuts(s.cuts, q.people || []);
      if (!vectors[s.cuts]) { vectors[s.cuts] = []; for (const box of cuts) vectors[s.cuts].push(await vectorOf(clip, pic, crop(pic.width, pic.height, box).rect)); }
      out[name] = cuts.map((box, i) => ({ box: box.map(v => Math.round(v * 1000) / 1000), tile: s.cuts === 'people' ? -1 : i, ...sceneOf(vectors[s.cuts][i], s.words) }));
    }
    return out;
  }
  async function cashPass(pic, q) {
    const { palm, clip, words } = await loadCash(), W = pic.width, H = pic.height;
    const found = await palmsIn(palm, pic, [...palmTiles(W, H), ...personTiles(q.people, W, H)], PALM_SCORE);
    const looksLike = async rect => cashOf(await vectorOf(clip, pic, rect), words);
    // A hand's cut: how much it looks like bank notes, and what it holds by name (heldOf), from the one vector.
    const holds = async h => { const v = await vectorOf(clip, pic, around(h)); h.cash = cashOf(v, words); const like = heldOf(v, words); if (like) h.like = like; };
    const r = v => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
    const hands = found.slice(0, PALMS_MAX).map(f => ({ score: Math.round(f.score * 100) / 100, box: [r(f.x / W), r(f.y / H), r((f.x + f.w) / W) - r(f.x / W), r((f.y + f.h) / H) - r(f.y / H)].map(v => Math.round(v * 1000) / 1000), px: f }));
    // The hands to look at: the nearest one to each place asked for (where the hand was a picture ago: it may have
    // moved SCORE_REACH of the picture's width since, or SCORE_SIZES times its own size).
    // The nearest pairs first, as cash-watch.js matches them.
    const pairs = (q.score || []).flatMap(p => hands.map(h => ({ p, h, d: Math.hypot(p[0] * W - h.px.x - h.px.w / 2, p[1] * H - h.px.y - h.px.h / 2) })).filter(x => x.d <= Math.max(SCORE_SIZES * Math.max(x.h.px.w, x.h.px.h), SCORE_REACH * W))), done = new Set();
    const around = h => cutAround(h.px.x + h.px.w / 2, h.px.y + h.px.h / 2, Math.max(CASH_CUT_MIN, CASH_CUT_W * W, CASH_CUT * Math.max(h.px.w, h.px.h)));
    for (const { p, h } of pairs.sort((a, b) => a.d - b.d)) {
      if (done.has(p) || h.cash !== undefined) continue;
      done.add(p);
      await holds(h);
    }
    if (q.all) for (const h of hands) if (h.cash === undefined) await holds(h);
    const cells = [];
    for (const [x, y, w, h] of q.cells || []) cells.push(await looksLike(cutAround((x + w / 2) * W, (y + h / 2) * H, Math.max(CASH_CUT_MIN, CELL_CUT * Math.max(w * W, h * H)))));
    return { hands: hands.map(({ px, ...h }) => h), cells };
  }
  async function handle(m) {
    const started = performance.now(), pic = new Picture(decode(Buffer.from(m.jpeg)));
    const done = more => ({ id: m.id, objects: [], ...more, ms: Math.round(performance.now() - started), width: pic.width, height: pic.height });
    try {
      if (m.health) return done({ health: healthOf(pic) });
      if (m.cash) return done({ cash: await cashPass(pic, m.cash) });
      if (m.scene) return done({ scene: await scenePass(pic, m.scene) });
      if (m.plates) return done({ plates: await platePass(pic, m.plates) });
      // faint: the people from that score up too, marked (the person tracker's: detector.js); any other object counts from minScore.
      const floor = m.faint > 0 && m.faint < m.minScore ? m.faint : m.minScore;
      let objects = m.people ? m.people.map(box => ({ label: 'person', score: 1, box })) : (await run(pic, null, floor)).filter(o => o.score >= m.minScore || o.label === 'person').map(o => (o.score < m.minScore ? { ...o, faint: true } : o));
      if (!m.people && m.region && m.want?.length && !objects.some(o => m.want.includes(o.label))) {
        const part = crop(pic.width, pic.height, m.region);
        objects = addZoomed(objects, await run(pic, part, m.minScore), part.region);
      }
      const posed = performance.now(), n = m.pose && poseModel ? await poses(pic, objects) : 0;
      const handed = performance.now(), pass = m.hands ? await handsPass(pic, objects, m.hands, m.minScore) : { objects, regions: 0 };
      return { ...done({ objects: pass.objects }), poses: n, poseMs: Math.round(handed - posed), hands: pass.regions, handsMs: Math.round(performance.now() - handed) };
    } finally { pic.free(); }
  }
  // The CPU tuning's measurement (detector.js benchmark): from `at`, the person check's model again and again for
  // `bench` ms, on a grey picture (its time does not depend on what the picture shows): each run's time.
  async function bench(m) {
    const data = new Float32Array(3 * SIZE * SIZE).fill(PAD), dims = [1, 3, SIZE, SIZE], times = [];
    for (let i = 0; i < 2; i++) await det.run(data, dims);
    await new Promise(r => setTimeout(r, Math.max(0, m.at - Date.now())));
    for (const end = Date.now() + m.bench; Date.now() < end;) { const s = performance.now(); await det.run(data, dims); times.push(performance.now() - s); }
    return { id: m.id, bench: times };
  }
  // One picture at a time. Stopping goes through 'close' (as in face-worker.js): killing the thread while a model
  // runs (worker.terminate()) crashes the whole process. The models are freed with the thread.
  let current = Promise.resolve();
  parentPort.on('message', m => {
    if (m.type === 'close') { current.finally(() => parentPort.close()); return; }
    if (m.bench) { current = current.then(() => bench(m)).then(r => parentPort.postMessage(r), e => parentPort.postMessage({ id: m.id, error: e.message })); return; }
    if (m.type === 'cashModels') { cashFiles = { palm: m.files[0], clip: m.files[1] }; return; }
    if (m.type === 'goodsModels') { goodsFiles = { goods: m.files[0], palm: m.files[1] }; return; }
    if (m.type === 'plateModels') {
      plateFiles = m.files ? { finder: m.files[0], reader: m.files[1] } : null;
      if (!m.files) current = current.then(() => { plateModels = null; });
      return;
    }
    current = current.then(() => handle(m)).then(r => parentPort.postMessage(r), e => parentPort.postMessage({ id: m.id, error: e.message }));
  });
  parentPort.postMessage({ type: 'ready', pose: !!poseModel });
}
