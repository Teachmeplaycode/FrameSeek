import type { Dot } from './curve'

export const round2 = (v: number) => Math.round(v * 100) / 100
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v))

/** Keeps the points in order: the first and the last stay at the edges, the others between their neighbours. */
export function movePoint(points: Dot[], i: number, x: number, y: number): Dot[] {
  const last = points.length - 1
  const at = i === 0 ? 0 : i === last ? 1 : clamp(round2(x), round2(points[i - 1]![0] + .02), round2(points[i + 1]![0] - .02))
  return points.map((p, k) => k === i ? [at, clamp(round2(y), 0, 1)] : p)
}
export function addPoint(points: Dot[], x: number, y: number): { points: Dot[]; index: number } | undefined {
  const at = round2(x)
  if (points.length >= 8 || points.some(p => Math.abs(p[0] - at) < .02)) return
  const index = points.findIndex(p => p[0] > at)
  if (index < 1) return
  return { points: [...points.slice(0, index), [at, clamp(round2(y), 0, 1)], ...points.slice(index)], index }
}

// Monotone cubic through the points: it never swings past a neighbour.
function tangents(points: Dot[]) {
  const slope = points.slice(1).map(([x, y], i) => (y - points[i]![1]) / (x - points[i]![0]))
  return points.map((_, i) => {
    const a = slope[i - 1], b = slope[i]
    if (a === undefined || b === undefined) return a ?? b ?? 0
    return a * b <= 0 ? 0 : 3 * (points[i + 1]![0] - points[i - 1]![0])
      / ((2 * points[i + 1]![0] - points[i]![0] - points[i - 1]![0]) / a + (points[i + 1]![0] + points[i]![0] - 2 * points[i - 1]![0]) / b)
  })
}
export function curvePath(points: Dot[], width: number, height: number) {
  const tangent = tangents(points)
  const at = (x: number, y: number) => `${Math.round(x * width * 10) / 10} ${Math.round((1 - y) * height * 10) / 10}`
  return 'M' + at(...points[0]!) + points.slice(1).map(([x, y], i) => {
    const [px, py] = points[i]!
    const third = (x - px) / 3
    return `C${at(px + third, py + tangent[i]! * third)} ${at(x - third, y - tangent[i + 1]! * third)} ${at(x, y)}`
  }).join('')
}
/** The height of the curve at x. */
export function curveAt(points: Dot[], x: number) {
  const i = Math.max(1, points.findIndex(p => p[0] >= x))
  const [ax, ay] = points[i - 1]!, [bx, by] = points[i]!
  const tangent = tangents(points), h = bx - ax, t = (x - ax) / h
  return ay * (1 + 2 * t) * (1 - t) ** 2 + by * t * t * (3 - 2 * t) + h * t * (1 - t) * (tangent[i - 1]! * (1 - t) - tangent[i]! * t)
}
