// Image work kept off the server's main thread (zones.js drawZones): outlines alert rule zones on a frame.
import { parentPort } from 'node:worker_threads';
import { outlineZones } from './zones.js';

parentPort.on('message', ({ id, jpeg, groups }) => {
  parentPort.postMessage({ id, jpeg: outlineZones(Buffer.from(jpeg), groups) });
});
