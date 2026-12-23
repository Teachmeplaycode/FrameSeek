<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Pause, Play } from 'lucide-vue-next'
import type { Draft } from '../../services/workbench/api'
import { reel, sceneOf } from '../../services/workbench/reel'
import { isReference, type Block, type Work } from '../../services/workbench/spec'
import MathText from '../MathText.vue'
import PracticeBlock from './PracticeBlock.vue'

// The answer area before there is one. At rest it plays the starter exercises, over a chosen one it
// shows that, and while the model writes it puts up each part as soon as it is complete.
const props = defineProps<{ draft?: Draft; example?: string }>()

const still = !globalThis.matchMedia || matchMedia('(prefers-reduced-motion: reduce)').matches
const paused = ref(still)
const turn = ref(0)
const at = ref(still ? reel[0]!.frames.length - 1 : -1)
const scene = computed(() => (props.example && sceneOf(props.example)) || reel[turn.value % reel.length]!)
let timer = 0
function step() {
  window.clearTimeout(timer)
  if (props.draft || paused.value) return
  const { frames } = scene.value
  const last = at.value >= frames.length - 1
  // A look at the empty sheet, then every frame, then a pause before the next exercise.
  const hold = at.value < 0 ? 1300 : last ? 2600 : frames[at.value]!.hold
  timer = window.setTimeout(() => {
    if (document.hidden) return step()
    if (!last) at.value++
    else if (!props.example) { turn.value++; at.value = -1 }
    else return
    step()
  }, hold)
}
watch(() => props.example, () => { at.value = still ? scene.value.frames.length - 1 : -1; step() })
watch([paused, () => !props.draft], step)
onMounted(step)
onBeforeUnmount(() => window.clearTimeout(timer))

const sheet = computed(() => props.draft ?? scene.value.sheet)
const work = computed<Work>(() => props.draft || at.value < 0 ? [] : scene.value.frames[at.value]?.work ?? [])
const names: Record<Block['kind'], string> = {
  files: '代码文件', terminal: '模拟终端', tree: '二叉树', table: '表格', order: '排序', select: '单选', text: '文字作答',
  nodes: '节点图', keys: '键盘', params: '参数面板', curve: '曲线', match: '配对',
}
const steps = computed(() => {
  const { title, task, blocks, again, done } = props.draft!
  const ready = [title && '题名', task && '题干', ...blocks.map(b => (isReference(b) ? '材料 · ' : '') + names[b.kind]), done && '检查通过']
  return {
    ready: ready.filter(Boolean),
    now: done ? '' : again && !title ? '有一处不合规则，正在重写' : !title ? '正在想题目' : !task ? '正在写题干' : '正在准备工具',
  }
})
</script>

<template>
  <div class="preview" :data-writing="!!draft || undefined">
    <div class="preview-head pixel">
      <span>{{ draft ? '正在出题' : '例题演示' }}</span>
      <span v-if="!draft" class="label">{{ scene.label }}</span>
      <button v-if="!draft && !still" type="button" class="icon-btn" :aria-label="paused ? '播放演示' : '暂停演示'" @click="paused = !paused"><Play v-if="paused" :size="14" /><Pause v-else :size="14" /></button>
    </div>
    <ol v-if="draft" class="steps pixel" role="status">
      <li v-for="(name, i) in steps.ready" :key="i" data-done>{{ name }}</li>
      <li v-if="steps.now" key="now">{{ steps.now }}</li>
    </ol>
    <Transition name="sheet" mode="out-in">
      <div :key="draft ? 'draft' : scene.id" class="page" inert>
        <h2 v-if="sheet.title" class="arrive">{{ sheet.title }}</h2>
        <div v-if="sheet.task && sheet.task.trim() !== sheet.title?.trim()" class="task arrive"><MathText :text="sheet.task" :infer="false" /></div>
        <PracticeBlock v-for="(block, i) in sheet.blocks" :key="i" class="arrive" :block="block" :cells="work[i] ?? []" locked />
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/* At 80 % the pixel type stands on its own grid again: 13.75px becomes 11px. */
.preview { min-width: 0; }
.preview-head { display: flex; align-items: center; gap: 16px; height: 40px; border-bottom: 1px solid var(--ink); background: linear-gradient(var(--signal-mark), var(--signal-mark)) 0 100% / 40px 3px no-repeat; }
.preview-head .label { margin-left: auto; color: var(--faint); }
.preview-head .icon-btn { margin-right: -10px; }
.page { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; padding-top: 20px; zoom: 0.8; user-select: none; }
h2 { font-size: 22px; }
.task { color: var(--muted); font-size: 16px; line-height: 1.75; white-space: pre-wrap; }
[data-writing] .arrive { animation: arrive 0.42s var(--ease) backwards; }
@keyframes arrive { from { clip-path: inset(0 0 100% 0); translate: 0 -8px; } to { clip-path: inset(0); } }
.sheet-enter-active, .sheet-leave-active { transition: opacity 0.22s; }
.sheet-enter-from, .sheet-leave-to { opacity: 0; }
.steps { display: flex; flex-wrap: wrap; gap: 0 22px; margin: 12px 0 0; padding: 0; color: var(--muted); list-style: none; }
.steps li::before { content: '[>] '; content: '[>] ' / ''; color: var(--signal-text); animation: blink 1.1s steps(1) infinite; }
.steps li[data-done]::before { content: '[x] '; content: '[x] ' / ''; animation: none; }
@keyframes blink { 50% { opacity: 0; } }
</style>
