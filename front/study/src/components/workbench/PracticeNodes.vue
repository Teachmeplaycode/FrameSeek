<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { describeWire, ends, givenWires, type Socket } from '../../services/workbench/graph'
import { arrange, connect, NODE_WIDTH, socketAt, wirePath, type Point } from '../../services/workbench/graphEditor'
import type { NodesBlock } from '../../services/workbench/software'
import ToolFrame from './ToolFrame.vue'

const props = defineProps<{ block: NodesBlock; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()

type Side = 'in' | 'out'
type Held = Socket & { side: Side }
const paint = useId()
const plane = ref<HTMLElement>()
const width = ref(860)
const row = globalThis.matchMedia?.('(pointer: coarse)').matches ? 40 : 28
let observer: ResizeObserver | undefined
onMounted(() => {
  if (plane.value?.clientWidth) width.value = plane.value.clientWidth
  if (typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(([entry]) => { width.value = entry!.contentRect.width })
  observer.observe(plane.value!)
})

// Where the student has pushed a node to. A way of looking at the graph, not a part of the answer.
const moved = ref<Record<number, Point>>({})
watch([width, () => props.block], () => { moved.value = {} })
const layout = computed(() => arrange(props.block, width.value, row, 300))
const boxes = computed(() => layout.value.boxes.map((box, i) => ({ ...box, ...moved.value[i] })))
const given = computed(() => givenWires(props.block))
function path(link: string) {
  const { from, to } = ends(link)!
  return wirePath(socketAt(boxes.value[from.node]!, 'out', from.port, row), socketAt(boxes.value[to.node]!, 'in', to.port, row))
}
const key = (side: Side, node: number, port: number) => `${side}.${node}.${port}`
const wired = computed(() => {
  const map = new Map<string, 'given' | 'own'>()
  for (const [links, kind] of [[given.value, 'given'], [props.cells, 'own']] as const) {
    for (const link of links) {
      const { from, to } = ends(link)!
      if (map.get(key('out', from.node, from.port)) !== 'own') map.set(key('out', from.node, from.port), kind)
      map.set(key('in', to.node, to.port), kind)
    }
  }
  return map
})

// One socket is held, by a click or by the pointer that pulls a wire out of it. The next one of the other side takes the wire.
const held = ref<Held>()
const pointer = ref<Point>()
const refused = ref('')
watch(() => [props.locked, props.block], drop)
function drop() {
  held.value = undefined
  pointer.value = undefined
}
const accepts = (side: Side, node: number, port: number) =>
  !!held.value && held.value.side !== side && held.value.node !== node && (side === 'out' || wired.value.get(key('in', node, port)) !== 'given')
function join(target: Held) {
  const from = target.side === 'out' ? target : held.value!, to = target.side === 'in' ? target : held.value!
  const result = connect(props.block, props.cells, from, to)
  refused.value = result.refused ?? ''
  drop()
  if (!result.refused) emit('change', result.wires)
}
function pick(side: Side, node: number, port: number) {
  if (props.locked) return
  const socket = { side, node, port }
  if (held.value && held.value.side !== side) return join(socket)
  const same = held.value?.node === node && held.value.port === port
  drop()
  refused.value = ''
  if (same) return
  // An input that already has a wire gives it back: it can go into another socket, or nowhere.
  const own = side === 'in' && props.cells.find(link => link.endsWith(`>${node}.${port}`))
  held.value = own ? { side: 'out', ...ends(own)!.from } : socket
  if (own) emit('change', props.cells.filter(link => link !== own))
}
function cut(link: string) {
  if (props.locked) return
  drop()
  refused.value = ''
  emit('change', props.cells.filter(other => other !== link))
}

const local = (e: PointerEvent): Point => {
  const rect = plane.value!.getBoundingClientRect()
  return { x: e.clientX - rect.left, y: e.clientY - rect.top }
}
let release = () => {}
onBeforeUnmount(() => { release(); observer?.disconnect() })
/** Follows the pointer from here until it is let go. `move` runs only once it has clearly been moved. */
function follow(e: PointerEvent, move: (at: Point, start: Point) => void, end?: (e: PointerEvent) => void) {
  release()
  if (!e.isPrimary || e.button !== 0 || props.locked) return
  const start = local(e)
  let pulled = false
  const onMove = (next: PointerEvent) => {
    if (next.pointerId !== e.pointerId) return
    const at = local(next)
    pulled ||= Math.hypot(at.x - start.x, at.y - start.y) > 5
    if (pulled) move(at, start)
  }
  const onEnd = (next: PointerEvent) => {
    if (next.pointerId !== e.pointerId) return
    release()
    if (pulled) end?.(next)
  }
  release = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onEnd)
    window.removeEventListener('pointercancel', onEnd)
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onEnd)
  window.addEventListener('pointercancel', onEnd)
}
function pull(e: PointerEvent, side: Side, node: number, port: number) {
  let begun = false
  follow(e, at => {
    if (!begun) { drop(); pick(side, node, port); begun = true }
    pointer.value = at
  }, last => {
    const target = document.elementFromPoint(last.clientX, last.clientY)?.closest<HTMLElement>('[data-socket]')
    if (last.type !== 'pointerup' || !target || !plane.value?.contains(target)) return drop()
    const [otherSide, otherNode, otherPort] = target.dataset.socket!.split('.')
    if (otherSide === held.value?.side) return drop()
    join({ side: otherSide as Side, node: Number(otherNode), port: Number(otherPort) })
  })
}
function push(e: PointerEvent, i: number) {
  const from = boxes.value[i]!
  follow(e, (at, start) => {
    const limit = (v: number, most: number) => Math.min(Math.max(0, most), Math.max(0, v))
    moved.value = { ...moved.value, [i]: {
      x: limit(from.x + at.x - start.x, width.value - NODE_WIDTH), y: limit(from.y + at.y - start.y, layout.value.height - from.height),
    } }
  })
}
const loose = computed(() => {
  if (!held.value || !pointer.value) return ''
  const at = socketAt(boxes.value[held.value.node]!, held.value.side, held.value.port, row)
  return held.value.side === 'out' ? wirePath(at, pointer.value) : wirePath(pointer.value, at)
})
const status = computed(() => {
  if (refused.value) return refused.value
  if (held.value) {
    const { node, port, side } = held.value
    const n = props.block.nodes[node]!
    return `${n.name} · ${(side === 'out' ? n.outputs : n.inputs)[port]} 接到哪个${side === 'out' ? '输入' : '输出'}口？`
  }
  return props.cells.length ? `已连 ${props.cells.length} 条，点连线可断开` : '点一个输出口，再点要接的输入口'
})
</script>

<template>
  <ToolFrame :status="status" :problem="!!refused">
    <div class="graph" @keydown.esc.stop="drop">
      <div ref="plane" class="plane" :style="{ height: layout.height + 'px' }" @click.self="drop"
        @pointermove="held && $event.pointerType === 'mouse' && (pointer = local($event))">
        <svg aria-hidden="true" width="100%" height="100%">
          <defs><linearGradient :id="paint" gradientUnits="userSpaceOnUse" x1="0" x2="100%"><stop stop-color="#CCF43F" /><stop offset=".55" stop-color="#6CE880" /><stop offset="1" stop-color="#2ED9A6" /></linearGradient></defs>
          <path v-for="link in given" :key="link" class="wire wire--given" :d="path(link)" />
          <g v-for="link in cells" :key="link" class="own" @click="cut(link)">
            <title>点击断开</title>
            <path class="reach" :d="path(link)" />
            <path class="wire" pathLength="1" :d="path(link)" :stroke="`url(#${paint})`" />
          </g>
          <path v-if="loose" class="wire wire--loose" :d="loose" />
        </svg>
        <section v-for="(node, i) in block.nodes" :key="node.name" class="node" :aria-label="node.name"
          :style="{ width: NODE_WIDTH + 'px', height: boxes[i]!.height + 'px', transform: `translate(${boxes[i]!.x}px, ${boxes[i]!.y}px)` }">
          <h4 :title="node.name" @pointerdown="push($event, i)">{{ node.name }}</h4>
          <div class="sockets" :style="{ '--row': row + 'px' }">
            <div v-for="side in (['in', 'out'] as const)" :key="side">
              <button v-for="(name, port) in side === 'in' ? node.inputs : node.outputs" :key="name" type="button"
                :class="side" :data-socket="key(side, i, port)" :data-wired="wired.get(key(side, i, port))"
                :data-open="accepts(side, i, port) || undefined" :disabled="locked || (side === 'in' && wired.get(key(side, i, port)) === 'given')"
                :aria-pressed="held?.side === side && held.node === i && held.port === port" :title="name"
                :aria-label="`${node.name} 的${side === 'in' ? '输入' : '输出'} ${name}`"
                @pointerdown="pull($event, side, i, port)" @click="pick(side, i, port)"><span>{{ name }}</span></button>
            </div>
          </div>
        </section>
      </div>
      <ul class="sr-only"><li v-for="link in [...given, ...cells]" :key="link">{{ describeWire(block, link) }}</li></ul>
    </div>
    <template #actions>
      <button type="button" :disabled="locked || !cells.length" @click="cut(cells.at(-1)!)">撤销</button>
      <button type="button" :disabled="locked || !cells.length" @click="drop(); emit('change', [])">清空连线</button>
    </template>
  </ToolFrame>
</template>

<style scoped>
/* Nodes on a dotted plane. A wire that was given is grey, one that was drawn carries the signal. */
.graph { padding: 30px 28px; background: radial-gradient(var(--line) 1.2px, transparent 1.3px) 0 0 / 20px 20px; }
.plane { position: relative; }
svg { position: absolute; inset: 0; overflow: visible; }
.wire { fill: none; stroke-width: 2; pointer-events: none; }
.wire--given { stroke: var(--faint); }
.wire--loose { stroke: var(--signal-lit); stroke-dasharray: 2 5; }
.own { cursor: pointer; }
.own .wire { stroke-dasharray: 1; animation: draw 0.32s var(--ease) backwards; }
.reach { fill: none; stroke: transparent; stroke-width: 16; pointer-events: stroke; }
.own:hover .wire { stroke: var(--alert); stroke-width: 3; }
@keyframes draw { from { stroke-dashoffset: 1; } }
.node { position: absolute; border-radius: var(--radius); background: var(--wash); box-shadow: 0 0 0 1px var(--line-strong); }
h4 { height: 36px; padding: 0 12px; overflow: hidden; border-bottom: 1px solid var(--line-strong); font: inherit; line-height: 36px; text-overflow: ellipsis; white-space: nowrap; cursor: grab; touch-action: none; user-select: none; }
h4:active { cursor: grabbing; }
.sockets { display: flex; justify-content: space-between; }
.sockets > div { display: grid; align-content: start; min-width: 0; }
.sockets button { position: relative; height: var(--row); padding: 0 12px; border: 0; background: none; color: var(--muted); text-align: left; touch-action: none; }
.sockets button span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sockets .out { text-align: right; }
.sockets button:disabled { opacity: 1; }
.sockets button:is(:not(:disabled):hover, [aria-pressed=true], [data-open]) { color: var(--ink); }
/* The socket itself, half in and half out of the node. */
.sockets button::before { content: ''; position: absolute; top: calc(50% - 5px); left: -5px; width: 10px; height: 10px; border-radius: 3px; background: var(--paper); box-shadow: inset 0 0 0 2px var(--faint); }
.sockets .out::before { right: -5px; left: auto; }
.sockets [data-wired]::before { background: var(--faint); }
.sockets [data-wired=own]::before { background: var(--signal-lit); box-shadow: none; }
.sockets button:is(:not(:disabled):hover, [data-open])::before { box-shadow: inset 0 0 0 2px var(--signal-lit); }
.sockets [aria-pressed=true]::before { background: var(--signal-lit); box-shadow: 0 0 0 4px color-mix(in srgb, var(--signal-lit) 26%, transparent); }
.sockets button:focus-visible { outline-offset: -3px; }
@media (max-width: 600px) { .graph { padding: 22px 24px; } }
</style>
