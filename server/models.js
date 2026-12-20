// The local AI models: face recognition (faces.js: YuNet, SFace), the person check (detector.js: YOLOX-S, with the
// pose model MediaPipe BlazePose for the tracker's concealment gesture) and the cash watch (detector.js: MediaPipe
// palm detection, and the picture half of CLIP ViT-B/16). They come from the OpenCV Zoo (Apache-2.0), CLIP from
// Hugging Face at a pinned revision (MIT). All are downloaded once into the storage folder's models/ and are checked by SHA-256 before every start,
// so a damaged or swapped file is downloaded again, never loaded.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MODELS_DIR, LOCAL_AI_URL, LOCAL_AI_MODEL } from './config.js'; // MODELS_DIR is live: it follows a storage move, so it is read at call time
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
  clip: { file: 'clip_vit_base_patch16_vision_q8.onnx', url: 'https://huggingface.co/Xenova/clip-vit-base-patch16/resolve/342fdf2f67aded64d138ff074745fb4a5d2bba5f/onnx/vision_model_quantized.onnx', sha256: '44eece4fe5fe4e0359a88268a327adf758633a1aade3917690b952bef1501f96' }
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
// All of them, one after another: [{ file, ok, error }]. The local vision model too, where this server has a model
// server (ensureLocalModel).
export async function ensureModels() {
  const out = [];
  for (const m of Object.values(MODELS)) out.push(await ensureModel(m).then(() => ({ file: m.file, ok: true }), e => ({ file: m.file, ok: false, error: e.message })));
  if (LOCAL_AI_URL) out.push(await ensureLocalModel().then(() => ({ file: LOCAL_AI_MODEL, ok: true }), e => ({ file: LOCAL_AI_MODEL, ok: false, error: e.message })));
  return out;
}

// ---------- the local vision model ----------
// The model server beside the app (config.js LOCAL_AI_URL: Ollama) downloads and keeps its own models; the app only
// asks it to. local: what Settings shows of it (localModel): state 'off' (no model server here), 'missing',
// 'downloading' (pct of it), 'ready', and the last error.
const local = { model: LOCAL_AI_MODEL, state: LOCAL_AI_URL ? 'missing' : 'off', pct: 0, error: '' };
export const localModel = () => ({ ...local });
const ollama = (path, init = {}, timeoutMs = 20000) => fetch(LOCAL_AI_URL + path, { ...init, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
// Whether the model server has the model ("gemma3:12b"; a name without a tag is its ":latest").
async function hasLocalModel() {
  const res = await ollama('/api/tags');
  if (!res.ok) throw new Error(`The model server answered HTTP ${res.status}`);
  const want = LOCAL_AI_MODEL.includes(':') ? LOCAL_AI_MODEL : LOCAL_AI_MODEL + ':latest';
  return ((await res.json()).models || []).some(m => m.name === want || m.model === want);
}
// Resolves once the model server has the model, downloaded first when it is missing (about 8 GB for Gemma 3 12B: the
// answer is read as it comes, one line of progress at a time, so a long download is not a request without an answer).
// Asked again while a download runs, it waits for that one. Rejects with what the model server said.
let pulling = null;
export function ensureLocalModel() {
  if (!LOCAL_AI_URL) return Promise.reject(new Error('This server has no model server (LOCAL_AI_URL is not set).'));
  return pulling ||= (async () => {
    try {
      if (!await hasLocalModel()) {
        Object.assign(local, { state: 'downloading', pct: 0, error: '' });
        console.log(`[models] downloading the local vision model ${LOCAL_AI_MODEL}`);
        const res = await ollama('/api/pull', { method: 'POST', body: JSON.stringify({ model: LOCAL_AI_MODEL }) }, 2 * 3600e3);
        if (!res.ok || !res.body) throw new Error(`The model server answered HTTP ${res.status}`);
        let rest = '', ok = false;
        const line = s => {
          if (!s.trim()) return;
          const x = JSON.parse(s);
          if (x.error) throw new Error(x.error);
          if (x.total > 0) local.pct = Math.max(local.pct, Math.floor((x.completed || 0) / x.total * 100));
          if (x.status === 'success') ok = true;
        };
        for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
          const lines = (rest + chunk).split('\n'); rest = lines.pop();
          lines.forEach(line);
        }
        line(rest);
        if (!ok) throw new Error('The download ended before the model was complete.');
        console.log(`[models] the local vision model ${LOCAL_AI_MODEL} is in place`);
      }
      Object.assign(local, { state: 'ready', pct: 100, error: '' });
    } catch (e) {
      const error = e.name === 'TimeoutError' ? 'The model server did not answer in time.' : e.cause?.code === 'ECONNREFUSED' || e.message === 'fetch failed' ? 'The model server is not reachable.' : e.message;
      Object.assign(local, { state: 'missing', error });
      throw new Error(error);
    } finally { pulling = null; }
  })();
}
// At the app's start (index.js): the model is made sure of in the background, tried again every RETRY_MS until it is
// there (the model server may start after the app, and a download can break).
const RETRY_MS = 5 * 60e3;
export function startLocalModel() {
  if (!LOCAL_AI_URL) return;
  const go = () => ensureLocalModel().catch(e => { console.warn(`[models] local vision model ${LOCAL_AI_MODEL}: ${e.message}`); setTimeout(go, RETRY_MS).unref(); });
  go();
}
