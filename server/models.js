// The local AI models: face recognition (faces.js: YuNet, SFace), the person check (detector.js: YOLOX-S, with the
// pose model MediaPipe BlazePose for the tracker's concealment gesture) and the cash watch (detector.js: MediaPipe
// palm detection, and the picture half of CLIP ViT-B/16). They come from the OpenCV Zoo (Apache-2.0), CLIP from
// Hugging Face at a pinned revision (MIT). All are downloaded once into the storage folder's models/ and are checked by SHA-256 before every start,
// so a damaged or swapped file is downloaded again, never loaded.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MODELS_DIR } from './config.js'; // live: it follows a storage move, so it is read at call time
import { writeFileAtomic } from './storage.js';

export const ZOO = 'https://github.com/opencv/opencv_zoo/raw/main/models';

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
