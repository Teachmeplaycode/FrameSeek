// A curve through a few points, as in the curves panel of a photo editor or an easing editor. Both axes run 0 to 1.
export type Dot = [number, number]

export function validPoints(points: Dot[]) {
  return points.length >= 2 && points.length <= 8 && points[0]![0] === 0 && points.at(-1)![0] === 1
    && points.every(([x, y], i) => [x, y].every(v => Number.isFinite(v) && v >= 0 && v <= 1) && (!i || x > points[i - 1]![0]))
}
