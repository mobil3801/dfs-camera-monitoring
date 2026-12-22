// The local AI models: face recognition (faces.js: InsightFace's SCRFD face detector and ArcFace recognizer), the
// person check (detector.js: YOLOX-S, with the pose model MediaPipe BlazePose for the tracker's concealment gesture),
// the cash watch (detector.js: MediaPipe palm detection, and the picture half of CLIP ViT-B/16) and the plate reader
// (detector.js: FastALPR's plate finder, a YOLOv9-t of open-image-models, and its plate reader, fast-plate-ocr's
// cct_s_v2_global) and the goods detector (detector.js, goods.js: D-FINE-S trained on Objects365). They come from the
// OpenCV Zoo (Apache-2.0), CLIP (MIT) and D-FINE (Apache-2.0) from Hugging Face at a pinned revision, the plate
// models from their authors' GitHub releases (MIT), the face models from InsightFace's model packs on its GitHub
// releases (a .zip each, of which one file is kept: `zip`; InsightFace's code is MIT, its trained models are
// published for non-commercial research use, and a business needs InsightFace's license for them: README "Face
// recognition"). All are downloaded once into the storage folder's models/ and are checked by SHA-256 before every
// start, so a damaged or swapped file is downloaded again, never loaded.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { MODELS_DIR } from './config.js'; // MODELS_DIR is live: it follows a storage move, so it is read at call time
import { writeFileAtomic } from './storage.js';

const ZOO = 'https://github.com/opencv/opencv_zoo/raw/main/models';
const INSIGHTFACE = 'https://github.com/deepinsight/insightface/releases/download/model-zoo';
// Every model file, named in this one place: { file, url, sha256, zip: the file's name inside the .zip at url }. faces.js and detector.js load them when they are
// first needed; a site server gets them all while it is installed (ensureModels: servers.js asks for it), so its
// first alert does not wait for a download.
export const MODELS = {
  faceDet: { file: 'insightface_det_500m.onnx', url: `${INSIGHTFACE}/buffalo_s.zip`, zip: 'det_500m.onnx', sha256: '5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a' },
  faceRec: { file: 'insightface_w600k_r50.onnx', url: `${INSIGHTFACE}/buffalo_l.zip`, zip: 'w600k_r50.onnx', sha256: '4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43' },
  person: { file: 'object_detection_yolox_2022nov.onnx', url: `${ZOO}/object_detection_yolox/object_detection_yolox_2022nov.onnx`, sha256: 'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063' },
  pose: { file: 'pose_estimation_mediapipe_2023mar.onnx', url: `${ZOO}/pose_estimation_mediapipe/pose_estimation_mediapipe_2023mar.onnx`, sha256: '9d89c599319a18fb7d2e28451a883476164543182bafca5f09eb2cf767ed2f3f' },
  palm: { file: 'palm_detection_mediapipe_2023feb.onnx', url: `${ZOO}/palm_detection_mediapipe/palm_detection_mediapipe_2023feb.onnx`, sha256: '78ff51c38496b7fc8b8ebdb6cc8c1abb02fa6c38427c6848254cdaba57fcce7c' },
  clip: { file: 'clip_vit_base_patch16_vision_q8.onnx', url: 'https://huggingface.co/Xenova/clip-vit-base-patch16/resolve/342fdf2f67aded64d138ff074745fb4a5d2bba5f/onnx/vision_model_quantized.onnx', sha256: '44eece4fe5fe4e0359a88268a327adf758633a1aade3917690b952bef1501f96' },
  goods: { file: 'dfine_s_obj365.onnx', url: 'https://huggingface.co/onnx-community/dfine_s_obj365-ONNX/resolve/a61e4cdfe4f9d3188a305d91e37dbf38688ffbb8/onnx/model.onnx', sha256: '372feaa33ac6ba67d7df8589628f6abc395b3c6981c4edc70dfcfe2949751120' },
  plateDet: { file: 'yolo-v9-t-640-license-plates-end2end.onnx', url: 'https://github.com/ankandrew/open-image-models/releases/download/assets/yolo-v9-t-640-license-plates-end2end.onnx', sha256: 'c3c1026ca7d0585dd88084d68182dd897113712fa734ae1557ca70174440c076' },
  plateOcr: { file: 'cct_s_v2_global.onnx', url: 'https://github.com/ankandrew/cnn-ocr-lp/releases/download/arg-plates/cct_s_v2_global.onnx', sha256: '384bbbd2cea3ef54761d3df70822ef3a349ee1a112aeafddbe0e3ba06bc6e47b' }
};

// The bytes at m.url. keep: a pack that holds several models (m.zip) is kept PACK_KEEP_MS, so the next model of the
// same pack does not download it again.
const PACK_KEEP_MS = 120e3, packs = new Map(); // url -> Promise of its bytes
function download(m, keep = false) {
  if (packs.has(m.url)) return packs.get(m.url);
  const p = (async () => {
    const res = await fetch(m.url, { signal: AbortSignal.timeout(m.zip ? 900000 : 300000) }); // a pack is hundreds of MB
    if (!res.ok) throw new Error(`Downloading the model ${m.file} failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  })();
  if (keep) { packs.set(m.url, p); p.catch(() => {}).finally(() => setTimeout(() => packs.delete(m.url), PACK_KEEP_MS).unref()); }
  return p;
}
// One file of a .zip, by its name (in whatever folder of the zip), as its central directory lists it: stored or
// deflated. null when the zip has no such file.
function fileInZip(buf, name) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) return null;
  for (let o = buf.readUInt32LE(end + 16), n = buf.readUInt16LE(end + 10); n > 0 && buf.readUInt32LE(o) === 0x02014b50; n--) {
    const method = buf.readUInt16LE(o + 10), size = buf.readUInt32LE(o + 20), nameLen = buf.readUInt16LE(o + 28), at = buf.readUInt32LE(o + 42);
    const full = buf.toString('utf8', o + 46, o + 46 + nameLen);
    if (full === name || full.endsWith('/' + name)) {
      const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28), body = buf.subarray(start, start + size);
      return method === 0 ? Buffer.from(body) : zlib.inflateRawSync(body);
    }
    o += 46 + nameLen + buf.readUInt16LE(o + 30) + buf.readUInt16LE(o + 32);
  }
  return null;
}

async function sha256(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}
// m: { file, url, sha256, zip }. Resolves to the model's file, downloaded first when it is missing or damaged (onDownload
// is called as the download begins). Rejects when the download fails or brings a file with another checksum.
export async function ensureModel(m, onDownload = () => {}) {
  const file = path.join(MODELS_DIR, m.file);
  if (fs.existsSync(file) && await sha256(file) === m.sha256) return file;
  onDownload();
  const buf = m.zip ? fileInZip(await download(m, true), m.zip) : await download(m);
  if (!buf) throw new Error(`The downloaded pack has no ${m.zip} in it. Try again later.`);
  if (crypto.createHash('sha256').update(buf).digest('hex') !== m.sha256) throw new Error(`The downloaded model ${m.file} is damaged (checksum mismatch). Try again later.`);
  return writeFileAtomic(file, buf);
}
// Model files of earlier versions that nothing loads any more (the OpenCV Zoo's YuNet face detector and SFace
// recognizer, replaced by InsightFace's): deleted from the models folder at every start (faces.js startFaces).
const RETIRED = ['face_detection_yunet_2023mar.onnx', 'face_recognition_sface_2021dec.onnx'];
export const dropRetiredModels = () => { for (const f of RETIRED) fs.rmSync(path.join(MODELS_DIR, f), { force: true }); };
// The detection engine's folder of compiled models (inference.js: OpenVINO keeps each model it compiled there, so a
// thread starts in a fraction of the time). Emptied when it grows past CACHE_MAX (models no longer used, an older
// engine's), and filled again as the models are loaded.
const CACHE_MAX = 2e9;
export function engineCache() {
  const dir = path.join(MODELS_DIR, 'engine-cache');
  try {
    let n = 0;
    for (const f of fs.readdirSync(dir)) n += fs.statSync(path.join(dir, f)).size;
    if (n > CACHE_MAX) fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* not there yet */ }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
// Which model files are on the server now (the detection status: detector.js engineStatus): [{ key, file, here, size }].
// Their checksums are checked as they are loaded (ensureModel), not here.
export const modelFiles = () => Object.entries(MODELS).map(([key, m]) => {
  try { return { key, file: m.file, here: true, size: fs.statSync(path.join(MODELS_DIR, m.file)).size }; } catch { return { key, file: m.file, here: false, size: 0 }; }
});
// All of them, one after another: [{ file, ok, error }].
export async function ensureModels() {
  const out = [];
  for (const m of Object.values(MODELS)) out.push(await ensureModel(m).then(() => ({ file: m.file, ok: true }), e => ({ file: m.file, ok: false, error: e.message })));
  return out;
}
