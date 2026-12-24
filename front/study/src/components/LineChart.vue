<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

/** Single-series line chart with a hover crosshair, optional markers and a reference line. */
const props = withDefaults(defineProps<{
  series: { x: number; y: number }[]
  label: string
  xFormat: (x: number) => string
  yFormat?: (y: number) => string
  markers?: { x: number; y: number; label: string }[]
  threshold?: { y: number; label: string }
  height?: number
  yMax?: number
  /** Room for the labels left of the plot. */
  gutter?: number
}>(), { yFormat: (y: number) => `${Math.round(y * 100)}%`, markers: () => [], height: 170, yMax: 1, gutter: 38 })

const host = ref<HTMLElement | null>(null)
// Measured before the first draw, so the SVG never props its container wider than it is.
const width = ref(0)
const hover = ref<number | null>(null)
const hoverMarker = ref<number | null>(null)
let observer: ResizeObserver | undefined

const pad = { top: 12, right: 14, bottom: 24, left: props.gutter }
const minX = computed(() => props.series[0]?.x ?? 0)
const maxX = computed(() => props.series[props.series.length - 1]?.x ?? 1)
const sx = (x: number) => pad.left + ((x - minX.value) / Math.max(1e-9, maxX.value - minX.value)) * (width.value - pad.left - pad.right)
const sy = (y: number) => pad.top + (1 - Math.min(props.yMax, Math.max(0, y)) / props.yMax) * (props.height - pad.top - pad.bottom)
const baseline = computed(() => sy(0))

const line = computed(() => props.series.map((point, index) => `${index ? 'L' : 'M'}${sx(point.x).toFixed(1)} ${sy(point.y).toFixed(1)}`).join(''))
const area = computed(() => props.series.length
  ? `${line.value}L${sx(maxX.value).toFixed(1)} ${baseline.value}L${sx(minX.value).toFixed(1)} ${baseline.value}Z`
  : '')
const gridValues = computed(() => [0, 0.5, 1].map((value) => value * props.yMax))
const xTicks = computed(() => {
  if (props.series.length < 2) return []
  return [minX.value, (minX.value + maxX.value) / 2, maxX.value]
})
const active = computed(() => (hover.value === null ? null : props.series[hover.value]))
const tooltip = computed(() => {
  if (hoverMarker.value !== null) {
    const marker = props.markers[hoverMarker.value]
    return { left: sx(marker.x), top: sy(marker.y), title: marker.label, value: `${props.xFormat(marker.x)}该复习` }
  }
  if (!active.value) return null
  return { left: sx(active.value.x), top: sy(active.value.y), title: props.xFormat(active.value.x), value: props.yFormat(active.value.y) }
})
const tableRows = computed(() => {
  const stride = Math.max(1, Math.ceil(props.series.length / 12))
  return props.series.filter((_, index) => index % stride === 0 || index === props.series.length - 1)
})

function onMove(event: PointerEvent) {
  if (!host.value || props.series.length < 2) return
  const x = event.clientX - host.value.getBoundingClientRect().left
  let best = 0
  for (let index = 1; index < props.series.length; index += 1) {
    if (Math.abs(sx(props.series[index].x) - x) < Math.abs(sx(props.series[best].x) - x)) best = index
  }
  hover.value = best
}

onMounted(() => {
  observer = new ResizeObserver(([entry]) => { width.value = Math.floor(entry.contentRect.width) })
  if (host.value) {
    observer.observe(host.value)
    width.value = Math.floor(host.value.getBoundingClientRect().width)
  }
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <figure class="line-chart">
    <div ref="host" class="line-chart__plot" :style="{ height: `${height}px` }" @pointermove="onMove" @pointerleave="hover = null; hoverMarker = null">
      <svg v-if="width > 0" :width="width" :height="height" :viewBox="`0 0 ${width} ${height}`" role="img" :aria-label="label">
        <g class="line-chart__grid">
          <template v-for="value in gridValues" :key="value">
            <line :x1="pad.left" :x2="width - pad.right" :y1="sy(value)" :y2="sy(value)" />
            <text :x="pad.left - 8" :y="sy(value) + 4" text-anchor="end">{{ yFormat(value) }}</text>
          </template>
          <text v-for="(tick, index) in xTicks" :key="index" :x="sx(tick)" :y="height - 6" :text-anchor="index === 0 ? 'start' : index === xTicks.length - 1 ? 'end' : 'middle'">{{ xFormat(tick) }}</text>
        </g>
        <g v-if="threshold" class="line-chart__threshold">
          <line :x1="pad.left" :x2="width - pad.right" :y1="sy(threshold.y)" :y2="sy(threshold.y)" />
          <text :x="width - pad.right" :y="sy(threshold.y) - 5" text-anchor="end">{{ threshold.label }}</text>
        </g>
        <path class="line-chart__area" :d="area" />
        <path class="line-chart__line" :d="line" />
        <g v-if="active" class="line-chart__cross">
          <line :x1="sx(active.x)" :x2="sx(active.x)" :y1="pad.top" :y2="baseline" />
          <circle :cx="sx(active.x)" :cy="sy(active.y)" r="5" />
        </g>
        <g class="line-chart__markers">
          <g v-for="(marker, index) in markers" :key="index" @pointerenter="hoverMarker = index" @pointerleave="hoverMarker = null">
            <circle class="hit" :cx="sx(marker.x)" :cy="sy(marker.y)" r="11" />
            <circle class="dot" :cx="sx(marker.x)" :cy="sy(marker.y)" r="4.5" />
          </g>
        </g>
      </svg>
      <div v-if="tooltip" class="line-chart__tooltip" :style="{ left: `${tooltip.left}px`, top: `${tooltip.top}px` }" role="status">
        <strong>{{ tooltip.value }}</strong>
        <span>{{ tooltip.title }}</span>
      </div>
    </div>
    <table class="sr-only">
      <caption>{{ label }}</caption>
      <tr v-for="(row, index) in tableRows" :key="index"><th scope="row">{{ xFormat(row.x) }}</th><td>{{ yFormat(row.y) }}</td></tr>
    </table>
  </figure>
</template>
