// Image work kept off the server's main thread (motion.js imageWork). A message is one job:
//  { jpeg, groups }: outlines alert rule zones on a frame (zones.js drawZones) -> { jpeg }
//  { jpeg, fit }: a full-size snapshot at most `fit` pixels wide, with its motion grid (motion.js fitFrame) -> { jpeg, grid }
// A picture that cannot be worked on is answered with { error }.
import { parentPort } from 'node:worker_threads';
import { outlineZones } from './zones.js';
import { fitFrame } from './motion.js';

parentPort.on('message', ({ id, jpeg, groups, fit }) => {
  const buf = Buffer.from(jpeg);
  try { parentPort.postMessage(fit ? { id, ...fitFrame(buf, fit) } : { id, jpeg: outlineZones(buf, groups) }); }
  catch (e) { parentPort.postMessage({ id, error: e.message || 'The picture could not be read' }); }
});
