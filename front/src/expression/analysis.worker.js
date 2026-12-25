import * as ort from 'onnxruntime-web/wasm'
import { SIZE, classify, detectorInput, expressionInput, locateFace, sceneObserver } from './zoo.js'

let detector, recognizer, input
const scene = sceneObserver()

async function load(base, name) {
  const response = await fetch(new URL('expression/' + name, base), { mode: 'same-origin', cache: 'force-cache' })
  if (!response.ok) throw new Error('Model unavailable')
  const model = new Uint8Array(await response.arrayBuffer())
  return ort.InferenceSession.create(model, { executionProviders: ['wasm'], logSeverityLevel: 3 })
}

async function initialize(base) {
  // The OCR build step already ships the runtime under the site's configured base.
  ort.env.wasm.wasmPaths = new URL('ocr/runtime/1.20.1/', base).href
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  detector = await load(base, 'face_detection_yunet_2023mar.onnx')
  recognizer = await load(base, 'facial_expression_recognition_mobilefacenet_2022july.onnx')
  input = new ort.Tensor('float32', new Float32Array(3 * SIZE * SIZE), [1, 3, SIZE, SIZE])
}

async function analyze(frame) {
  // Reuse the 4.9 MB input tensor. Clear the frame before waiting for the next one.
  let outputs
  try {
    detectorInput(frame, input.data)
    outputs = await detector.run({ input })
  } finally { input.data.fill(0) }
  const face = locateFace(outputs, frame.width, frame.height)
  if (!face.points) return face
  const data = new ort.Tensor('float32', expressionInput(frame, face.points), [1, 3, 112, 112])
  return classify((await recognizer.run({ data })).label.data)
}

// No pixels, landmarks or identity data leave this worker. The player sends
// at most one frame at a time and terminates the worker when switched off.
self.onmessage = async ({ data }) => {
  try {
    if (data.base) {
      await initialize(data.base)
      self.postMessage({ ready: true })
    } else {
      const { cut, dark } = scene(data.frame, data.time)
      const result = dark ? { status: 'dark' } : await analyze(data.frame)
      self.postMessage({ result: { ...result, cut } })
    }
  } catch {
    self.postMessage({ error: data.base ? 'model' : 'inference' })
  }
}
