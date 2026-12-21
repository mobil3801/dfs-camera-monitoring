// The engine of the server's own models (README "Detection engine"): OpenVINO (openvino-node, Apache-2.0) on the
// CPU, for every model the server runs itself: the person check's YOLOX-S and the pose, palm, picture (CLIP) and
// plate models (detector-worker.js), and face recognition's SCRFD and ArcFace (face-worker.js). One engine, and this is
// its one place: a worker thread loads its models here and runs them here. It replaced ONNX Runtime on 2026-12-20,
// after both ran on 395 of MOBIL's saved frames on the store's server: OpenVINO found every person ONNX Runtime found
// at the person check's 0.25, YOLOX-S in 38 ms instead of 66.
//
// load(file, { threads, precision, cache, shape }) resolves to a model: { inputs, outputs, run(data, dims, type) } where
// run(...) resolves to { [output name]: { data, dims } }, under the names the model file gives its outputs (OpenVINO
// may rename an output when it compiles the model, so they are taken from the file and matched by position).
//   threads: the CPU threads one run may use (detector.js: the tuning's, tuning.js); precision: 'f32' for a model
//   whose numbers must stay exactly as they were (the face models: saved signatures must still match; the pose model:
//   its fast mode moved 17 of 150 people's poses; CLIP: the cash and scene thresholds were set on its numbers);
//   undefined: OpenVINO's own choice for the processor (bf16 where it computes bf16 itself, as the AMD EPYC of the
//   store's server does, else f32). cache: a folder where OpenVINO keeps the compiled models, so a thread that starts
//   again does not compile them again (CLIP takes seconds). shape: the input's size ([1, 3, h, w]) for a model whose
//   file takes any size (InsightFace's face models): fixed, OpenVINO runs it faster (the face detector 8 ms, not 12).
//   type: 'f32' (Float32Array) or 'u8' (Uint8Array) of the input.
// Each run blocks its worker thread until the answer: OpenVINO's synchronous infer, as the worker handles one picture
// at a time anyway (its asynchronous one did not run in parallel across worker threads). CPU pinning is off, or the
// threads of several workers share the same cores (2 workers did 26 pictures a second with it, 45 without).
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let ov = null, core = null, cached = '';
const engine = () => { ov ||= require('openvino-node').addon; return ov; };

export async function load(file, { threads = 2, precision, cache = '', shape = null } = {}) {
  const o = engine();
  if (!core) core = new o.Core();
  if (cache && cache !== cached) { core.setProperty({ CACHE_DIR: cache }); cached = cache; }
  const model = await core.readModel(file);
  if (shape) model.reshape(`[${shape.join(',')}]`);
  const inputs = model.inputs.map(i => i.anyName), outputs = model.outputs.map(x => x.anyName);
  const compiled = await core.compileModel(model, 'CPU', { INFERENCE_NUM_THREADS: threads, PERFORMANCE_HINT: 'LATENCY', ENABLE_CPU_PINNING: 'NO', ...(precision && { INFERENCE_PRECISION_HINT: precision }) });
  const req = compiled.createInferRequest();
  return {
    inputs, outputs,
    async run(data, dims, type = 'f32') {
      req.infer([new o.Tensor(type === 'u8' ? o.element.u8 : o.element.f32, dims, data)]);
      // A copy: the request's output memory is used again by its next run.
      return Object.fromEntries(outputs.map((name, i) => { const t = req.getOutputTensor(i); return [name, { data: t.data.slice(), dims: t.getShape() }]; }));
    }
  };
}
