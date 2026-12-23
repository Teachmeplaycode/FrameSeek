import type { NodesBlock } from './software'

// A node graph on a plane: which sockets a wire joins and whether it may.
export type Socket = { node: number; port: number }

// A wire is kept as "0.1>2.0": from the second output of the first node to the first input of the third.
export const wire = (from: Socket, to: Socket) => `${from.node}.${from.port}>${to.node}.${to.port}`

export function ends(link: string): { from: Socket; to: Socket } | undefined {
  const m = /^(\d)\.(\d)>(\d)\.(\d)$/.exec(link)
  return m ? { from: { node: +m[1]!, port: +m[2]! }, to: { node: +m[3]!, port: +m[4]! } } : undefined
}

export function givenWires({ nodes, links }: NodesBlock) {
  return links.map(([node, output, target, input]) => {
    const from = nodes.findIndex(n => n.name === node)
    const to = nodes.findIndex(n => n.name === target)
    return wire({ node: from, port: nodes[from]?.outputs.indexOf(output) ?? -1 },
      { node: to, port: nodes[to]?.inputs.indexOf(input) ?? -1 })
  })
}

export function acyclic(wires: string[]) {
  let rest = wires.flatMap(link => ends(link) ?? []).map(({ from, to }) => [from.node, to.node])
  for (;;) {
    // Take away every wire that leaves a node nothing runs into. What stays goes round in a circle.
    const next = rest.filter(([from]) => rest.some(([, to]) => to === from))
    if (next.length === rest.length) return !rest.length
    rest = next
  }
}

export function validWires(block: NodesBlock, own: string[]) {
  const all = [...givenWires(block), ...own]
  const inputs = new Set<string>()
  return all.every(link => {
    const e = ends(link)
    if (!e || e.from.port >= (block.nodes[e.from.node]?.outputs.length ?? 0)
      || e.to.port >= (block.nodes[e.to.node]?.inputs.length ?? 0)) return false
    const input = link.split('>')[1]!
    return !inputs.has(input) && !!inputs.add(input)
  }) && acyclic(all)
}

export function describeWire({ nodes }: NodesBlock, link: string) {
  const e = ends(link)!
  const a = nodes[e.from.node]!, b = nodes[e.to.node]!
  return `${a.name} · ${a.outputs[e.from.port]} → ${b.name} · ${b.inputs[e.to.port]}`
}
