<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { Crosshair, Minus, Plus } from 'lucide-vue-next'
import type { KnowledgeMastery, KnowledgePoint, MasteryLevel } from '../types'
import { ForceSimulation, labelWidthFor, type SimLink } from '../services/knowledge/forceLayout'
import { MASTERY_LABELS } from '../services/knowledge/mastery'

const props = defineProps<{
  points: KnowledgePoint[]
  mastery: Map<string, KnowledgeMastery>
  selectedId: string | null
  chapterFilter: string
  /** Space covered by overlays on the left; fitting centres the graph in the rest. */
  padLeft?: number
}>()

const emit = defineEmits<{ select: [id: string | null] }>()

const host = ref<HTMLElement | null>(null)
const size = ref({ width: 900, height: 600 })
const view = ref({ x: 0, y: 0, k: 1 })
const frame = ref(0)
const hoveredId = ref<string | null>(null)
const sim = shallowRef<ForceSimulation | null>(null)
let raf = 0
let observer: ResizeObserver | undefined

const byId = computed(() => new Map(props.points.map((point) => [point.id, point])))

function radiusFor(point: KnowledgePoint) {
  const linked = props.mastery.get(point.id)?.questionCount ?? 0
  return 7 + point.importance * 3 + Math.min(5, linked)
}

function buildSimulation() {
  const previous = sim.value ? new Map(sim.value.nodes.map((node) => [node.id, { x: node.x, y: node.y }])) : undefined
  const links: SimLink[] = []
  for (const point of props.points) {
    for (const id of point.prerequisites) links.push({ source: id, target: point.id, strength: 1 })
    for (const id of point.related) links.push({ source: point.id, target: id, strength: 0.45 })
  }
  const next = new ForceSimulation(
    props.points.map((point) => ({ id: point.id, radius: radiusFor(point), group: point.chapter || '未分章', labelWidth: labelWidthFor(point.title) })),
    links,
    previous,
  )
  next.run(previous?.size ? 60 : 320)
  sim.value = next
  if (!previous?.size) fit()
  frame.value += 1
}

const edges = computed(() => {
  void frame.value
  const current = sim.value
  if (!current) return []
  return current.links.map((link) => {
    const source = current.node(link.source)!
    const target = current.node(link.target)!
    const prerequisite = link.strength === 1
    // Stop arrows at the node edge instead of the centre.
    const dx = target.x - source.x
    const dy = target.y - source.y
    const distance = Math.max(1, Math.hypot(dx, dy))
    const inset = target.radius + 5
    return {
      key: `${link.source}>${link.target}`,
      prerequisite,
      x1: source.x,
      y1: source.y,
      x2: target.x - (dx / distance) * inset,
      y2: target.y - (dy / distance) * inset,
      active: hoveredId.value === link.source || hoveredId.value === link.target || props.selectedId === link.source || props.selectedId === link.target,
    }
  })
})

const neighbors = computed(() => {
  const focus = hoveredId.value ?? props.selectedId
  if (!focus) return null
  const set = new Set([focus])
  for (const link of sim.value?.links ?? []) {
    if (link.source === focus) set.add(link.target)
    if (link.target === focus) set.add(link.source)
  }
  return set
})

const nodes = computed(() => {
  void frame.value
  return (sim.value?.nodes ?? []).map((node) => {
    const point = byId.value.get(node.id)!
    const entry = props.mastery.get(node.id)
    const level: MasteryLevel = entry?.level ?? 'unseen'
    const value = entry?.mastery
    const filtered = props.chapterFilter && (point.chapter || '未分章') !== props.chapterFilter
    return {
      id: node.id,
      x: node.x,
      y: node.y,
      r: node.radius,
      point,
      level,
      percent: value === null || value === undefined ? null : Math.round(value * 100),
      due: entry?.due ?? false,
      dim: Boolean(filtered || (neighbors.value && !neighbors.value.has(node.id))),
      diamond: point.importance === 3,
    }
  })
})

const clusters = computed(() => {
  void frame.value
  const groups = new Map<string, { x: number; y: number; minY: number; count: number }>()
  for (const node of sim.value?.nodes ?? []) {
    const group = groups.get(node.group) ?? { x: 0, y: 0, minY: Infinity, count: 0 }
    group.x += node.x
    group.y += node.y
    group.minY = Math.min(group.minY, node.y - node.radius)
    group.count += 1
    groups.set(node.group, group)
  }
  if (groups.size < 2) return []
  return [...groups].filter(([, group]) => group.count >= 2).map(([name, group]) => ({ name, x: group.x / group.count, y: group.minY - 34 }))
})

function sparklePath(radius: number) {
  const r = radius
  const k = r * 0.09
  return `M0 ${-r}C${k} ${-k * 2.6} ${k * 2.6} ${-k} ${r} 0C${k * 2.6} ${k} ${k} ${k * 2.6} 0 ${r}C${-k} ${k * 2.6} ${-k * 2.6} ${k} ${-r} 0C${-k * 2.6} ${-k} ${-k} ${-k * 2.6} 0 ${-r}Z`
}

function fit() {
  const current = sim.value
  if (!current) return
  const bounds = current.bounds()
  const width = bounds.maxX - bounds.minX
  const height = bounds.maxY - bounds.minY
  const pad = size.value.width > 900 ? props.padLeft ?? 0 : 0
  const available = size.value.width - pad
  const k = Math.min(1.4, Math.max(0.25, Math.min(available / width, size.value.height / height) * 0.86))
  view.value = {
    k,
    x: pad + available / 2 - ((bounds.minX + bounds.maxX) / 2) * k,
    y: size.value.height / 2 - ((bounds.minY + bounds.maxY) / 2) * k,
  }
}

function zoom(factor: number, cx = size.value.width / 2, cy = size.value.height / 2) {
  const { x, y, k } = view.value
  const next = Math.min(3, Math.max(0.2, k * factor))
  view.value = { k: next, x: cx - ((cx - x) / k) * next, y: cy - ((cy - y) / k) * next }
}

function animate() {
  cancelAnimationFrame(raf)
  const step = () => {
    const current = sim.value
    if (!current || current.alpha <= 0.02) return
    current.tick()
    frame.value += 1
    raf = requestAnimationFrame(step)
  }
  raf = requestAnimationFrame(step)
}

type Drag = { kind: 'pan' | 'node'; id?: string; startX: number; startY: number; originX: number; originY: number; moved: boolean }
let drag: Drag | null = null

function localPoint(event: PointerEvent) {
  const rect = host.value!.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function onPointerDown(event: PointerEvent, id?: string) {
  if (event.button !== 0) return
  const { x, y } = localPoint(event)
  const node = id ? sim.value?.node(id) : undefined
  drag = {
    kind: node ? 'node' : 'pan',
    id,
    startX: x,
    startY: y,
    originX: node ? node.x : view.value.x,
    originY: node ? node.y : view.value.y,
    moved: false,
  }
  ;(event.currentTarget as Element).setPointerCapture?.(event.pointerId)
  event.stopPropagation()
}

function onPointerMove(event: PointerEvent) {
  if (!drag) return
  const { x, y } = localPoint(event)
  const dx = x - drag.startX
  const dy = y - drag.startY
  if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true
  if (drag.kind === 'pan') {
    view.value = { ...view.value, x: drag.originX + dx, y: drag.originY + dy }
    return
  }
  const node = sim.value?.node(drag.id!)
  if (!node) return
  node.pinned = true
  node.x = drag.originX + dx / view.value.k
  node.y = drag.originY + dy / view.value.k
  sim.value!.reheat(0.25)
  animate()
}

function onPointerUp() {
  if (drag && !drag.moved) emit('select', drag.kind === 'node' ? drag.id ?? null : null)
  drag = null
}

function onWheel(event: WheelEvent) {
  const { x, y } = localPoint(event as unknown as PointerEvent)
  zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, x, y)
}

function centerOn(id: string | null) {
  const node = id ? sim.value?.node(id) : undefined
  if (!node) return
  // Keep the focused node clear of the left overview and the right detail drawer.
  view.value = { ...view.value, x: size.value.width * 0.42 - node.x * view.value.k, y: size.value.height / 2 - node.y * view.value.k }
}

watch(() => props.points, buildSimulation)
watch(() => props.selectedId, (id, previous) => {
  if (id && id !== previous) centerOn(id)
})

onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    size.value = { width: entry.contentRect.width, height: entry.contentRect.height }
  })
  if (host.value) {
    observer.observe(host.value)
    const rect = host.value.getBoundingClientRect()
    if (rect.width) size.value = { width: rect.width, height: rect.height }
  }
  buildSimulation()
  if (props.selectedId) centerOn(props.selectedId)
})

onBeforeUnmount(() => {
  cancelAnimationFrame(raf)
  observer?.disconnect()
})

defineExpose({ fit })
</script>

<template>
  <div
    ref="host"
    class="kgraph"
    role="application"
    aria-label="知识图谱：拖动画布平移，滚轮缩放，拖动节点固定位置，点击节点查看详情"
    @pointerdown="onPointerDown($event)"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @wheel.prevent="onWheel"
  >
    <svg :width="size.width" :height="size.height" :viewBox="`0 0 ${size.width} ${size.height}`">
      <defs>
        <pattern id="kg-grid" :width="36" :height="36" patternUnits="userSpaceOnUse">
          <circle cx="18" cy="18" r="1" fill="rgb(16 18 23 / 16%)" />
        </pattern>
        <pattern id="kg-halftone" width="4.5" height="4.5" patternUnits="userSpaceOnUse">
          <rect width="4.5" height="4.5" fill="var(--blue-wash)" />
          <circle cx="2.25" cy="2.25" r="1.45" fill="var(--blue)" />
        </pattern>
        <marker id="kg-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0L8 4L0 8z" fill="var(--ink)" />
        </marker>
      </defs>
      <g :transform="`translate(${view.x} ${view.y}) scale(${view.k})`">
        <rect x="-4000" y="-4000" width="8000" height="8000" fill="url(#kg-grid)" />
        <text v-for="cluster in clusters" :key="cluster.name" class="kg-cluster" :x="cluster.x" :y="cluster.y" text-anchor="middle">{{ cluster.name }}</text>
        <line
          v-for="edge in edges"
          :key="edge.key"
          class="kg-edge"
          :class="{ prerequisite: edge.prerequisite, active: edge.active }"
          :x1="edge.x1"
          :y1="edge.y1"
          :x2="edge.x2"
          :y2="edge.y2"
          :marker-end="edge.prerequisite ? 'url(#kg-arrow)' : undefined"
        />
        <g
          v-for="node in nodes"
          :key="node.id"
          class="kg-node"
          :class="[`level-${node.level}`, { dim: node.dim, selected: node.id === selectedId }]"
          :transform="`translate(${node.x} ${node.y})`"
          tabindex="0"
          role="button"
          :aria-label="`${node.point.title}，${MASTERY_LABELS[node.level]}${node.percent !== null ? `，掌握度 ${node.percent}%` : ''}`"
          :aria-pressed="node.id === selectedId"
          @pointerdown="onPointerDown($event, node.id)"
          @pointerenter="hoveredId = node.id"
          @pointerleave="hoveredId = null"
          @keydown.enter.prevent="emit('select', node.id)"
          @keydown.space.prevent="emit('select', node.id)"
        >
          <circle v-if="node.id === selectedId" class="kg-target" :r="node.r + 12" aria-hidden="true" />
          <circle v-if="node.diamond" class="kg-core" :r="node.r + 5" />
          <path v-if="node.level === 'mastered'" class="kg-shape kg-shape--sparkle" :d="sparklePath(node.r * 1.55)" />
          <circle v-else class="kg-shape" :r="node.r" :fill="node.level === 'learning' ? 'url(#kg-halftone)' : undefined" />
          <circle v-if="node.level === 'weak'" class="kg-weak-dot" r="3.2" />
          <circle v-if="node.due" class="kg-due" :cx="node.r * 0.8" :cy="-node.r * 0.8" r="4" />
          <text class="kg-label" :y="node.r + 17" text-anchor="middle">{{ node.point.title }}</text>
          <text class="kg-meter" :y="node.r + 31" text-anchor="middle">{{ node.percent === null ? '—' : `${node.percent}%` }}</text>
        </g>
      </g>
    </svg>

    <div class="kgraph-tools" @pointerdown.stop>
      <button type="button" class="icon-btn" aria-label="放大" @click="zoom(1.2)"><Plus :size="16" /></button>
      <button type="button" class="icon-btn" aria-label="缩小" @click="zoom(1 / 1.2)"><Minus :size="16" /></button>
      <button type="button" class="icon-btn" aria-label="适配视图" title="适配视图" @click="fit"><Crosshair :size="16" /></button>
    </div>
  </div>
</template>
