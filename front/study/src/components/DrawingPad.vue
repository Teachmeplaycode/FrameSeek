<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { Grid3X3, Trash2, Undo2 } from 'lucide-vue-next'
import { isPreparedMathImage } from '../services/questions/mathPhoto'

const props = defineProps<{ modelValue: string; disabled?: boolean }>()
const emit = defineEmits<{
  'update:modelValue': [value: string]
  busy: [value: boolean]
}>()

type Point = { x: number; y: number }
type Drawing = { image: HTMLImageElement | null; strokes: Point[][]; grid: boolean }

const WIDTH = 900
const HEIGHT = 600
const canvas = ref<HTMLCanvasElement | null>(null)
const baseImage = shallowRef<HTMLImageElement | null>(null)
const strokes = shallowRef<Point[][]>([])
const cleared = shallowRef<Drawing | null>(null)
const grid = ref(false)
const drawing = ref(false)
const loading = ref(false)
const error = ref('')
const hasDrawing = computed(() => Boolean(baseImage.value || strokes.value.length))
const controlsLocked = computed(() => props.disabled || drawing.value || loading.value)
let pointer: { id: number; points: Point[] } | null = null
let published: string | undefined
let restoreVersion = 0

function paintGrid(context: CanvasRenderingContext2D) {
  const x0 = WIDTH / 2
  const y0 = HEIGHT / 2
  const gap = 36
  context.beginPath()
  context.strokeStyle = '#dedfe3'
  context.lineWidth = 1
  for (let x = x0 % gap; x < WIDTH; x += gap) {
    context.moveTo(x, 0)
    context.lineTo(x, HEIGHT)
  }
  for (let y = y0 % gap; y < HEIGHT; y += gap) {
    context.moveTo(0, y)
    context.lineTo(WIDTH, y)
  }
  context.stroke()
  context.beginPath()
  context.strokeStyle = '#60646e'
  context.lineWidth = 2
  context.moveTo(0, y0)
  context.lineTo(WIDTH - 14, y0)
  context.lineTo(WIDTH - 25, y0 - 7)
  context.moveTo(WIDTH - 14, y0)
  context.lineTo(WIDTH - 25, y0 + 7)
  context.moveTo(x0, HEIGHT)
  context.lineTo(x0, 14)
  context.lineTo(x0 - 7, 25)
  context.moveTo(x0, 14)
  context.lineTo(x0 + 7, 25)
  context.stroke()
  context.fillStyle = '#303136'
  context.font = '23px sans-serif'
  context.fillText('x', WIDTH - 28, y0 + 27)
  context.fillText('y', x0 + 14, 30)
  context.fillText('O', x0 - 23, y0 + 26)
}

function paintStroke(context: CanvasRenderingContext2D, points: Point[]) {
  const first = points[0]
  context.beginPath()
  context.fillStyle = '#000'
  if (points.length === 1) {
    context.arc(first.x, first.y, 2.4, 0, 2 * Math.PI)
    context.fill()
    return
  }
  context.strokeStyle = '#000'
  context.lineWidth = 4.8
  context.lineCap = 'round'
  context.lineJoin = 'round'
  context.moveTo(first.x, first.y)
  for (const point of points.slice(1)) context.lineTo(point.x, point.y)
  context.stroke()
}

function redraw() {
  const context = canvas.value?.getContext('2d')
  if (!context) return
  context.fillStyle = '#fff'
  context.fillRect(0, 0, WIDTH, HEIGHT)
  if (grid.value) paintGrid(context)
  if (baseImage.value) context.drawImage(baseImage.value, 0, 0, WIDTH, HEIGHT)
  for (const stroke of strokes.value) paintStroke(context, stroke)
}

async function restore(value: string) {
  const version = ++restoreVersion
  grid.value = false
  baseImage.value = null
  strokes.value = []
  cleared.value = null
  loading.value = Boolean(value)
  error.value = ''
  redraw()
  if (!value) return
  try {
    const image = new Image()
    image.src = value
    await image.decode()
    if (version === restoreVersion) baseImage.value = image
  } catch {
    if (version === restoreVersion) error.value = '未能恢复画图。你可清空后重新绘制。'
  } finally {
    if (version === restoreVersion) {
      loading.value = false
      redraw()
    }
  }
}

function publish() {
  let value = hasDrawing.value ? canvas.value?.toDataURL('image/png') ?? '' : ''
  if (value && !isPreparedMathImage(value) && canvas.value) {
    const smaller = document.createElement('canvas')
    smaller.width = Math.round(WIDTH * 0.6)
    smaller.height = Math.round(HEIGHT * 0.6)
    smaller.getContext('2d')?.drawImage(canvas.value, 0, 0, smaller.width, smaller.height)
    value = smaller.toDataURL('image/png')
  }
  if (value && !isPreparedMathImage(value)) {
    error.value = '画图过大，暂时无法保存。'
    return
  }
  published = value
  error.value = ''
  emit('update:modelValue', value)
}

function pointAt(event: PointerEvent, board: HTMLCanvasElement): Point {
  const bounds = board.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(WIDTH, (event.clientX - bounds.left) * WIDTH / bounds.width)),
    y: Math.max(0, Math.min(HEIGHT, (event.clientY - bounds.top) * HEIGHT / bounds.height)),
  }
}

function startStroke(event: PointerEvent) {
  const board = canvas.value
  const context = board?.getContext('2d')
  if (!board || !context || controlsLocked.value || !event.isPrimary || event.button !== 0) return
  const point = pointAt(event, board)
  pointer = { id: event.pointerId, points: [point] }
  drawing.value = true
  board.setPointerCapture(event.pointerId)
  paintStroke(context, [point])
  emit('busy', true)
}

function extendStroke(event: PointerEvent) {
  const board = canvas.value
  const context = board?.getContext('2d')
  if (!board || !context || !pointer || event.pointerId !== pointer.id) return
  const point = pointAt(event, board)
  const previous = pointer.points[pointer.points.length - 1]
  if (point.x === previous.x && point.y === previous.y) return
  pointer.points.push(point)
  paintStroke(context, [previous, point])
}

function finishStroke(event: PointerEvent) {
  if (!pointer || event.pointerId !== pointer.id) return
  if (event.type === 'pointerup') extendStroke(event)
  strokes.value = [...strokes.value, pointer.points]
  pointer = null
  drawing.value = false
  redraw()
  publish()
  emit('busy', false)
}

function undo() {
  if (controlsLocked.value) return
  if (strokes.value.length) strokes.value = strokes.value.slice(0, -1)
  else if (cleared.value) {
    baseImage.value = cleared.value.image
    strokes.value = cleared.value.strokes
    grid.value = cleared.value.grid
    cleared.value = null
  }
  redraw()
  publish()
}

function clear() {
  if (controlsLocked.value) return
  cleared.value = hasDrawing.value ? { image: baseImage.value, strokes: strokes.value, grid: grid.value } : null
  baseImage.value = null
  strokes.value = []
  redraw()
  publish()
}

function toggleGrid() {
  grid.value = !grid.value
  redraw()
  publish()
}

watch(() => props.modelValue, (value) => {
  if (value !== published) void restore(value)
})
onMounted(() => { void restore(props.modelValue) })
onBeforeUnmount(() => {
  restoreVersion++
  if (drawing.value) emit('busy', false)
})
</script>

<template>
  <div class="drawing-pad">
    <div class="drawing-pad__toolbar" role="group" aria-label="画板工具">
      <button type="button" class="quiz-tool" aria-label="撤销" title="撤销"
        :disabled="controlsLocked || (!strokes.length && !cleared)" @click="undo">
        <Undo2 :size="17" aria-hidden="true" />
      </button>
      <button type="button" class="quiz-tool" aria-label="清空" title="清空"
        :disabled="controlsLocked || (!hasDrawing && !error)" @click="clear">
        <Trash2 :size="17" aria-hidden="true" />
      </button>
      <button v-if="!baseImage" type="button" class="quiz-tool" aria-label="坐标网格" title="坐标网格"
        :aria-pressed="grid" :disabled="controlsLocked" @click="toggleGrid">
        <Grid3X3 :size="17" aria-hidden="true" />
      </button>
    </div>
    <div class="drawing-pad__board">
      <canvas
        ref="canvas"
        :width="WIDTH"
        :height="HEIGHT"
        aria-label="作图画板"
        role="img"
        @pointerdown="startStroke"
        @pointermove="extendStroke"
        @pointerup="finishStroke"
        @pointercancel="finishStroke"
        @lostpointercapture="finishStroke"
      />
    </div>
    <p v-if="loading" class="muted small" role="status">正在恢复画图…</p>
    <p v-if="error" class="error-line" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.drawing-pad {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.drawing-pad__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.drawing-pad__board {
  overflow: hidden;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: #fff;
}

.drawing-pad canvas {
  display: block;
  width: 100%;
  height: auto;
  touch-action: none;
  cursor: crosshair;
}

.drawing-pad p {
  margin: 0;
}
</style>
