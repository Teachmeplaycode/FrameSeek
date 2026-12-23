import { examples } from './examples'
import { writePoints } from './software'
import type { Work, Workbench } from './spec'

// What the answer area looks like in use: a few of the starter exercises, begun but never finished,
// so that watching one does not give its answer away.
export type Frame = { work: Work; hold: number }
export type Scene = { id: string; label: string; sheet: Workbench; frames: Frame[] }

const one = (cells: string[], hold = 950): Frame[] => cells.map((_, i) => ({ work: [cells.slice(0, i + 1)], hold }))
const glide = (count: number, cells: (share: number) => Work): Frame[] => Array.from({ length: count }, (_, i) => {
  const t = (i + 1) / count
  return { work: cells(t * t * (3 - 2 * t)), hold: 45 }
})
const tone = (k: number): Work => [writePoints([[0, 0], [.25, .25 - k], [.5, .5], [.75, .75 + k], [1, 1]].map(p => p.map(v => Math.round(v * 100) / 100) as [number, number]))]

const FRAMES: Record<string, Frame[]> = {
  scatter: one(['0.0>2.0', '2.0>3.0', '1.3>3.1']),
  tone: glide(26, share => tone(share * .07)),
  blender_keys: one(['Tab', 'E', 'Ctrl+B']),
  displace: glide(20, share => [[], ['', '', (1 + share * .6).toFixed(1)]]),
  premiere: one(['1', '4']),
  comfy: one(['0.0>4.0', '1.0>4.3', '0.1>3.0', '4.0>5.0']),
}
export const reel: Scene[] = Object.entries(FRAMES).map(([id, frames]) => ({ ...sceneOf(id)!, frames }))
export function sceneOf(id: string): Scene | undefined {
  const example = examples.find(e => e.id === id)
  return example && { id, label: example.label, sheet: example.sheet, frames: FRAMES[id] ?? [] }
}
