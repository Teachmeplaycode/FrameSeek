// What the homepage picture and the layers drawn over it know about each other. There is one
// homepage, both sides update every frame, and neither should re-render the other, so this is a
// plain object rather than React state.
//
//   lens    the viewfinder, in viewport pixels: { left, top, width, height } or null
//   boxes   id -> { left, top, width, height, on } in viewport pixels, shown sharp inside the raster
//   pick    (x, y, near, far) -> a random slat between those distances: { x, y, u } or null
//   snap    moves a frame onto the raster's grid
export const heroStage = { lens: null, boxes: new Map(), pick: null, snap: null }

const TAPE_SECONDS = 3600 // the ribbon stands for an hour of footage

/** A position on the ribbon as the time an hour-long tape would show there. */
export function tapeClock(u) {
  const total = Math.floor(u * TAPE_SECONDS)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}
