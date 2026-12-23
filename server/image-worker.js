// Image work kept off the server's main thread (motion.js imageWork). A message is one job:
//  { jpeg, groups, marks, tiles }: outlines and tints alert rule zones on a frame and draws the server's own marks on
//    it; with tiles, on the moments of a look's video (zones.js drawZones) -> { jpeg }
//  { jpeg, fit }: a full-size snapshot at most `fit` pixels wide, with its motion grid (motion.js fitFrame) -> { jpeg, grid }
// A picture that cannot be worked on is answered with { error }.
import { parentPort } from 'node:worker_threads';
import { outlineZones } from './zones.js';
import { fitFrame } from './motion.js';
import { nameThread } from './cpu.js';

nameThread('pictures'); // the CPU split (cpu.js)

parentPort.on('message', ({ id, jpeg, groups, marks, tiles, fit }) => {
  const buf = Buffer.from(jpeg);
  try { parentPort.postMessage(fit ? { id, ...fitFrame(buf, fit) } : { id, jpeg: outlineZones(buf, groups, marks, tiles) }); }
  catch (e) { parentPort.postMessage({ id, error: e.message || 'The picture could not be read' }); }
});
