// Adapted for ONNX Runtime Web from OpenCV's FaceDetectorYN::postProcess and
// OpenCV Zoo's facial_fer_model.py (Apache-2.0). See public/expression/NOTICE.txt.
// Copyright (C) 2022, Shenzhen Institute of Artificial Intelligence and Robotics for Society.
// Third party copyrights are property of their respective owners.
export const SIZE = 640
const TARGET = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]]
const CLASSES = ['angry', 'disgust', 'fearful', 'happy', 'neutral', 'sad', 'surprised']
const clamp = x => Math.max(0, Math.min(1, x))

// The fixed YuNet graph expects unscaled BGR planes, padded on the bottom and right.
export function detectorInput({ data, width, height }, pixels = new Float32Array(3 * SIZE * SIZE)) {
  const area = SIZE * SIZE
  for (let y = 0, src = 0; y < height; y++) {
    for (let x = 0, dst = y * SIZE; x < width; x++, dst++, src += 4) {
      pixels[dst] = data[src + 2]
      pixels[dst + area] = data[src + 1]
      pixels[dst + 2 * area] = data[src]
    }
  }
  return pixels
}

function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  if (w <= 0 || h <= 0) return 0
  return w * h / (a.w * a.h + b.w * b.h - w * h)
}

export function locateFace(outputs, width, height) {
  const candidates = []
  for (const stride of [8, 16, 32]) {
    const cols = SIZE / stride
    const cls = outputs['cls_' + stride].data, obj = outputs['obj_' + stride].data
    const boxes = outputs['bbox_' + stride].data, landmarks = outputs['kps_' + stride].data
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(clamp(cls[i]) * clamp(obj[i]))
      if (!(score >= 0.8)) continue
      const col = i % cols, row = Math.floor(i / cols)
      const cx = (col + boxes[4 * i]) * stride, cy = (row + boxes[4 * i + 1]) * stride
      if (cx < 0 || cy < 0 || cx >= width || cy >= height) continue
      const w = Math.exp(boxes[4 * i + 2]) * stride, h = Math.exp(boxes[4 * i + 3]) * stride
      const points = TARGET.map((_, k) => [
        (col + landmarks[10 * i + 2 * k]) * stride, (row + landmarks[10 * i + 2 * k + 1]) * stride,
      ])
      candidates.push({ score, x: cx - w / 2, y: cy - h / 2, w, h, points })
    }
  }
  if (!candidates.length) return { status: 'absent' }
  // Only one visible face is eligible. A second non-suppressed detection is enough to abstain.
  const best = candidates.reduce((a, b) => a.score >= b.score ? a : b)
  if (candidates.some(other => overlap(best, other) < 0.3)) return { status: 'multiple' }
  const { points, w, h } = best
  const eyeSpan = Math.hypot(points[0][0] - points[1][0], points[0][1] - points[1][1])
  if (Math.min(w, h) < 44 || eyeSpan < w * 0.22 ||
      points.some(([x, y]) => !(x >= 0 && x < width && y >= 0 && y < height))) {
    return { status: 'unclear' }
  }
  return { points }
}

// Closed form of the upstream five-point similarity fit, mapping aligned pixels
// back to the input. Sampling here also works on browsers without OffscreenCanvas.
export function expressionInput({ data, width, height }, points) {
  const mean = list => list.reduce(([u, v], [x, y]) => [u + x / 5, v + y / 5], [0, 0])
  const [x0, y0] = mean(TARGET), [u0, v0] = mean(points)
  let dot = 0, cross = 0, norm = 0
  TARGET.forEach(([x, y], i) => {
    const u = points[i][0] - u0, v = points[i][1] - v0
    dot += (x - x0) * u + (y - y0) * v
    cross += (x - x0) * v - (y - y0) * u
    norm += (x - x0) ** 2 + (y - y0) ** 2
  })
  const a = dot / norm, b = cross / norm
  const area = 112 * 112
  const rgb = new Float32Array(3 * area).fill(-1)
  for (let y = 0; y < 112; y++) {
    for (let x = 0; x < 112; x++) {
      const u = u0 + a * (x - x0) - b * (y - y0), v = v0 + b * (x - x0) + a * (y - y0)
      const left = Math.floor(u), top = Math.floor(v)
      if (left < 0 || top < 0 || left + 1 >= width || top + 1 >= height) continue
      const dx = u - left, dy = v - top
      for (let c = 0; c < 3; c++) {
        const p = (top * width + left) * 4 + c, q = p + 4 * width
        const pixel = (data[p] * (1 - dx) + data[p + 4] * dx) * (1 - dy)
          + (data[q] * (1 - dx) + data[q + 4] * dx) * dy
        rgb[c * area + y * 112 + x] = pixel / 127.5 - 1
      }
    }
  }
  return rgb
}

export function classify(logits) {
  // These are logits, not calibrated confidence scores. Use softmax only as an
  // abstention heuristic; never expose it as a probability of someone's feelings.
  const max = Math.max(...logits)
  const weight = 1 / Array.from(logits).reduce((sum, v) => sum + Math.exp(v - max), 0)
  if (logits.length !== CLASSES.length || !(weight >= 0.65)) return { status: 'uncertain' }
  return { status: 'detected', label: CLASSES[logits.indexOf(max)] }
}

// A coarse change in the whole picture can end a run. Keep only one tiny grid
// in the worker. This is a shot-change heuristic, never an identity comparison.
export function sceneObserver() {
  let last, previous
  return ({ data, width, height }, time) => {
    const grid = new Uint8Array(16 * 12)
    let difference = 0, brightness = 0
    for (let i = 0; i < grid.length; i++) {
      const x = Math.floor((i % 16 + .5) * width / 16)
      const y = Math.floor((Math.floor(i / 16) + .5) * height / 12)
      const k = (y * width + x) * 4
      grid[i] = (data[k] + 2 * data[k + 1] + data[k + 2]) / 4
      brightness += grid[i]
      if (previous) difference += Math.abs(grid[i] - previous[i])
    }
    const cut = time > last && time - last < .3 && difference / grid.length > 45
    previous = grid
    last = time
    return { dark: brightness / grid.length < 18, cut }
  }
}
