<script setup lang="ts">
import { computed } from 'vue'

/** Every question is one pixel: lit once it has been practised, red while it is in the mistake book, dark until then.
    The pixels are as large as the space allows; past its capacity one pixel stands for several questions. */
export type PixelTone = 'lit' | 'half' | 'open' | 'wrong' | 'dark'
const props = withDefaults(defineProps<{ cells: { tone: PixelTone; count: number }[]; width: number; height: number; largest?: number; label: string }>(), { largest: 40 })

const layout = computed(() => {
  const total = props.cells.reduce((sum, part) => sum + part.count, 0)
  if (!total) return undefined
  const fit = (pitch: number) => {
    const gap = Math.max(1, Math.round(pitch * 0.2))
    return { pitch, gap, columns: Math.floor((props.width + gap) / pitch), rows: Math.floor((props.height + gap) / pitch) }
  }
  let grid = fit(Math.round(props.largest * 1.25))
  while (grid.columns * grid.rows < total && grid.pitch > 4) grid = fit(grid.pitch - 1)
  const { pitch, gap } = grid
  const per = Math.ceil(total / (grid.columns * grid.rows))
  // Nothing that exists rounds down to no pixel at all.
  const tones = props.cells.flatMap(({ tone, count }) => count ? Array<PixelTone>(Math.max(1, Math.round(count / per))).fill(tone) : [])
  const shown = tones.length, columns = Math.min(grid.columns, shown), side = pitch - gap
  const paths: Record<PixelTone, string> = { lit: '', half: '', open: '', wrong: '', dark: '' }
  tones.forEach((tone, index) => {
    const inset = tone === 'open' ? 1 : 0, length = side - 2 * inset
    paths[tone] += `M${(index % columns) * pitch + inset} ${Math.floor(index / columns) * pitch + inset}h${length}v${length}h-${length}z`
  })
  return { paths, width: columns * pitch - gap, height: Math.ceil(shown / columns) * pitch - gap }
})
</script>

<template>
  <svg v-if="layout" class="question-pixels" role="img" :aria-label="label" :width="layout.width" :height="layout.height"
    :viewBox="`0 0 ${layout.width} ${layout.height}`" shape-rendering="crispEdges">
    <template v-for="(d, tone) in layout.paths" :key="tone"><path v-if="d" :class="tone" :d="d" /></template>
  </svg>
</template>

<style scoped>
.question-pixels { display: block; max-width: 100%; height: auto; }
.lit { fill: var(--ink); }
.half { fill: var(--faint); }
.open { fill: none; stroke: var(--muted); stroke-width: 1.5; }
.wrong { fill: var(--alert); }
.dark { fill: var(--pixel-off, var(--line)); }
</style>
