import type { NodesBlock } from './software'
import { acyclic, ends, givenWires, wire, type Socket } from './graph'

export type Point = { x: number; y: number }

/** Joins two sockets. An input holds one wire, so a second one takes the place of the first. */
export function connect(block: NodesBlock, own: string[], from: Socket, to: Socket): { wires: string[]; refused?: string } {
  const link = wire(from, to)
  const input = '>' + link.split('>')[1]
  const given = givenWires(block)
  if (from.node === to.node) return { wires: own, refused: '同一个节点不能接回自己' }
  if (given.some(w => w.endsWith(input))) return { wires: own, refused: '这个输入口的连线是题目给出的' }
  const wires = [...own.filter(w => !w.endsWith(input)), link]
  return acyclic([...given, ...wires]) ? { wires } : { wires: own, refused: '这样会绕成环路' }
}

export const NODE_WIDTH = 176
const HEAD = 36
const GAP = 24

/** Sources on the left, results on the right, the rest between them. Too narrow for that: a zigzag down the page. */
export function arrange({ nodes }: NodesBlock, width: number, row: number, tall = 0) {
  const boxes = nodes.map(n => ({ x: 0, y: 0, height: HEAD + Math.max(n.inputs.length, n.outputs.length) * row + 8 }))
  const across = Math.min(5, Math.floor((width + 40) / (NODE_WIDTH + 40)))
  if (across < 3) {
    let y = 0
    boxes.forEach((box, i) => {
      box.x = i % 2 ? Math.max(0, width - NODE_WIDTH) : 0
      box.y = y
      y += box.height + GAP
    })
    return { boxes, height: y - GAP }
  }
  const first = nodes.flatMap((n, i) => n.inputs.length ? [] : [i])
  const last = nodes.flatMap((n, i) => n.inputs.length && !n.outputs.length ? [i] : [])
  const middle = nodes.flatMap((n, i) => n.inputs.length && n.outputs.length ? [i] : [])
  let room = across - Number(!!first.length) - Number(!!last.length)
  // An uneven number leaves the shorter columns nearer to the result.
  const columns = [first, ...Array.from({ length: room }, () => middle.splice(0, Math.ceil(middle.length / room--))), last].filter(c => c.length)
  const heights = columns.map(c => c.reduce((sum, i) => sum + boxes[i]!.height + GAP, -GAP))
  const height = Math.max(tall, ...heights)
  columns.forEach((column, c) => {
    let y = (height - heights[c]!) / 2
    for (const i of column) {
      const box = boxes[i]!
      box.x = columns.length > 1 ? c * (width - NODE_WIDTH) / (columns.length - 1) : (width - NODE_WIDTH) / 2
      box.y = y
      y += box.height + GAP
    }
  })
  return { boxes, height }
}

export function socketAt(box: Point, side: 'in' | 'out', port: number, row: number): Point {
  return { x: box.x + (side === 'out' ? NODE_WIDTH : 0), y: box.y + HEAD + (port + .5) * row }
}

export function wirePath(a: Point, b: Point) {
  // A wire that runs back to the left turns round close to its sockets.
  const reach = b.x < a.x ? 44 : Math.min(130, Math.max(30, (b.x - a.x) / 2))
  const n = (v: number) => Math.round(v * 10) / 10
  return `M${n(a.x)} ${n(a.y)}C${n(a.x + reach)} ${n(a.y)} ${n(b.x - reach)} ${n(b.y)} ${n(b.x)} ${n(b.y)}`
}
export { ends }
