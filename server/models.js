// The local AI models: face recognition (faces.js: YuNet, SFace), the person check (detector.js: YOLOX-S, with the
// pose model MediaPipe BlazePose for the tracker's concealment gesture), the cash watch (detector.js: MediaPipe
// palm detection, and the picture half of CLIP ViT-B/16) and the plate reader (detector.js: FastALPR's plate finder,
// a YOLOv9-t of open-image-models, and its plate reader, fast-plate-ocr's cct_s_v2_global). They come from the
// OpenCV Zoo (Apache-2.0), CLIP from Hugging Face at a pinned revision (MIT), the plate models from their authors'
// GitHub releases (MIT). All are downloaded once into the storage folder's models/ and are checked by SHA-256 before every start,
// so a damaged or swapped file is downloaded again, never loaded.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MODELS_DIR } from './config.js'; // MODELS_DIR is live: it follows a storage move, so it is read at call time
import { writeFileAtomic } from './storage.js';

const ZOO = 'https://github.com/opencv/opencv_zoo/raw/main/models';
// Every model file, named in this one place: { file, url, sha256 }. faces.js and detector.js load them when they are
// first needed; a site server gets them all while it is installed (ensureModels: servers.js asks for it), so its
// first alert does not wait for a download.
export const MODELS = {
  faceDet: { file: 'face_detection_yunet_2023mar.onnx', url: `${ZOO}/face_detection_yunet/face_detection_yunet_2023mar.onnx`, sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' },
  faceRec: { file: 'face_recognition_sface_2021dec.onnx', url: `${ZOO}/face_recognition_sface/face_recognition_sface_2021dec.onnx`, sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79' },
  person: { file: 'object_detection_yolox_2022nov.onnx', url: `${ZOO}/object_detection_yolox/object_detection_yolox_2022nov.onnx`, sha256: 'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063' },
  pose: { file: 'pose_estimation_mediapipe_2023mar.onnx', url: `${ZOO}/pose_estimation_mediapipe/pose_estimation_mediapipe_2023mar.onnx`, sha256: '9d89c599319a18fb7d2e28451a883476164543182bafca5f09eb2cf767ed2f3f' },
  palm: { file: 'palm_detection_mediapipe_2023feb.onnx', url: `${ZOO}/palm_detection_mediapipe/palm_detection_mediapipe_2023feb.onnx`, sha256: '78ff51c38496b7fc8b8ebdb6cc8c1abb02fa6c38427c6848254cdaba57fcce7c' },
  clip: { file: 'clip_vit_base_patch16_vision_q8.onnx', url: 'https://huggingface.co/Xenova/clip-vit-base-patch16/resolve/342fdf2f67aded64d138ff074745fb4a5d2bba5f/onnx/vision_model_quantized.onnx', sha256: '44eece4fe5fe4e0359a88268a327adf758633a1aade3917690b952bef1501f96' },
  plateDet: { file: 'yolo-v9-t-640-license-plates-end2end.onnx', url: 'https://github.com/ankandrew/open-image-models/releases/download/assets/yolo-v9-t-640-license-plates-end2end.onnx', sha256: 'c3c1026ca7d0585dd88084d68182dd897113712fa734ae1557ca70174440c076' },
  plateOcr: { file: 'cct_s_v2_global.onnx', url: 'https://github.com/ankandrew/cnn-ocr-lp/releases/download/arg-plates/cct_s_v2_global.onnx', sha256: '384bbbd2cea3ef54761d3df70822ef3a349ee1a112aeafddbe0e3ba06bc6e47b' }
};

async function sha256(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}
// m: { file, url, sha256 }. Resolves to the model's file, downloaded first when it is missing or damaged (onDownload
// is called as the download begins). Rejects when the download fails or brings a file with another checksum.
export async function ensureModel(m, onDownload = () => {}) {
  const file = path.join(MODELS_DIR, m.file);
  if (fs.existsSync(file) && await sha256(file) === m.sha256) return file;
  onDownload();
  const res = await fetch(m.url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`Downloading the model ${m.file} failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (crypto.createHash('sha256').update(buf).digest('hex') !== m.sha256) throw new Error(`The downloaded model ${m.file} is damaged (checksum mismatch). Try again later.`);
  return writeFileAtomic(file, buf);
}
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
