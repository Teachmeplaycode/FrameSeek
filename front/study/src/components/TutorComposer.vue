<script setup lang="ts">
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { requestStudyLogin } from '../frameSeekBridge'
import { nextTick, ref, useId, watch } from 'vue'
import { ArrowUp, Check, ChevronDown, FileSearch, Globe, ImageIcon, NotebookText, Sparkles, Square, X } from 'lucide-vue-next'
import type { SearchMode } from '../services/assist/questionTutor'

const props = defineProps<{
  busy: boolean
  imageCount: number
  prompts: string[]
  preview: boolean
  sourceAction: string
}>()
const draft = defineModel<string>({ required: true })
const search = defineModel<SearchMode>('search', { required: true })
const emit = defineEmits<{ ask: [prompt?: string]; stop: [] }>()
const modes = { local: '仅当前资料', auto: '自动联网', verify: '主动查证' } as const
const panels = { stem: '题干与题图', prompts: '快捷提问', search: '查证方式' }
type Panel = keyof typeof panels
const current = ref<Panel | null>(props.preview ? 'stem' : null)
const tools = ref<HTMLElement>()
const popup = ref<HTMLElement>()
const id = useId()

async function toggle(panel: Panel) {
  current.value = current.value === panel ? null : panel
  await nextTick()
  if (current.value !== panel || !popup.value) return
  const item = popup.value.querySelector<HTMLElement>('[aria-pressed="true"]') ??
    popup.value.querySelector<HTMLElement>('.tool-option')
  const target = item ?? popup.value
  target.focus({ preventScroll: true })
  item?.scrollIntoView?.({ block: 'nearest' })
}

function close() {
  const trigger = tools.value?.querySelector<HTMLElement>('[aria-expanded="true"]')
  current.value = null
  trigger?.focus({ preventScroll: true })
}

function escape(event: KeyboardEvent) {
  if (!current.value || event.isComposing) return
  event.stopPropagation()
  close()
}

function ask(prompt?: string) {
  current.value = null
  emit('ask', prompt)
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    ask()
  }
}

watch(current, (panel, _, cleanup) => {
  if (!panel) return
  function outside(event: Event) {
    const node = event.target as Node
    // The floating panel takes focus itself on mount and after a viewport change.
    if (event.type === 'focusin' && node === tools.value?.closest('.question-tutor')) return
    if (!popup.value?.contains(node) && !tools.value?.contains(node)) current.value = null
  }
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside, true)
  cleanup(() => {
    document.removeEventListener('pointerdown', outside, true)
    document.removeEventListener('focusin', outside, true)
  })
}, { immediate: true })
</script>

<template>
  <div class="tutor-body" @keydown.esc="escape">
    <slot />
    <section v-if="current" :id="id" :key="current" ref="popup" class="tutor-popup"
      :aria-label="panels[current]" tabindex="-1">
      <header>
        <strong>{{ panels[current] }}</strong>
        <button type="button" class="tool" :title="'收起' + panels[current]" :aria-label="'收起' + panels[current]" @click="close"><X :size="15" /></button>
      </header>
      <template v-if="current === 'stem'">
        <small class="question-tutor__ctx-badge">已带题干<template v-if="imageCount"> · 含 {{ imageCount }} 张图</template></small>
        <slot name="stem" />
      </template>
      <div v-else-if="current === 'prompts'" class="question-tutor__chips">
        <button v-for="prompt in prompts" :key="prompt" class="tool-option" type="button"
          :disabled="busy" @click="ask(prompt)">{{ prompt }}</button>
      </div>
      <template v-else>
        <div class="search-options">
          <button v-for="(label, mode) in modes" :key="mode" class="tool-option" type="button"
            :aria-pressed="search === mode" :disabled="busy" @click="search = mode; close()">
            {{ label }} <Check v-if="search === mode" :size="15" />
          </button>
        </div>
        <p class="search-note">在设置中开启联网查证，仅检索公开概念。</p>
      </template>
    </section>

    <div v-if="publicStudyMode() && !publicStudySignedIn()" class="question-tutor__composer">
      <button class="mini-command" type="button" @click="requestStudyLogin">登录后使用 AI 答疑</button>
    </div>
    <form v-else class="question-tutor__composer" @submit.prevent="ask()">
      <button v-if="sourceAction" type="button" class="mini-command" :disabled="busy"
        @click="ask(sourceAction)">{{ sourceAction }}</button>
      <textarea v-model="draft" rows="2" aria-label="向 AI 提问" placeholder="哪一步没看懂？"
        title="Enter 发送，Shift + Enter 换行" @keydown="onKeydown" @focus="current = null" />
      <div ref="tools" class="tutor-tools">
        <button type="button" class="tool" aria-label="查看题干与题图" :aria-expanded="current === 'stem'"
          :aria-controls="current === 'stem' ? id : undefined" title="查看题干与题图" @click="toggle('stem')">
          <ImageIcon v-if="imageCount" :size="16" /><NotebookText v-else :size="16" />
          <span v-if="imageCount" class="image-count">{{ imageCount }}</span>
        </button>
        <button type="button" class="tool" aria-label="快捷提问" :aria-expanded="current === 'prompts'"
          :aria-controls="current === 'prompts' ? id : undefined" title="快捷提问" :disabled="busy" @click="toggle('prompts')">
          <Sparkles :size="16" />
        </button>
        <button type="button" class="tool" aria-label="核查原文" title="核查原文（仅在本机）"
          :disabled="busy" @click="ask('核查原文是否缺图或缺项')">
          <FileSearch :size="16" />
        </button>
        <button v-if="!publicStudyMode()" type="button" class="tool search-mode" aria-label="查证方式" :aria-description="modes[search]" :aria-expanded="current === 'search'"
          :aria-controls="current === 'search' ? id : undefined" :title="modes[search]" :disabled="busy" @click="toggle('search')">
          <Globe :size="16" /><span class="mode-label">{{ search === 'local' ? '当前资料' : modes[search] }}</span><ChevronDown :size="12" />
        </button>
        <button v-if="busy" type="button" class="tool send" aria-label="停止" title="停止" @click="emit('stop')">
          <Square :size="13" fill="currentColor" />
        </button>
        <button v-else type="submit" class="tool send" aria-label="发送" title="发送 (Enter)" :disabled="!draft.trim()">
          <ArrowUp :size="18" :stroke-width="2.3" />
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
/* The available height of the column decides how the parts lie, not the window. */
.tutor-body { display: grid; flex: 1; grid-template: minmax(0, 1fr) auto / minmax(0, 1fr); gap: 10px; min-height: 0; container: tutor / size; }
.tutor-popup { z-index: 1; grid-area: 1 / 1; align-self: end; max-height: 100%; min-height: 0; padding: 0 18px 10px; overflow: auto; overflow-wrap: anywhere; overscroll-behavior: contain; scroll-padding-top: 44px; border-radius: var(--radius); background: var(--float); box-shadow: var(--shadow-float); }
.tutor-popup header, .tutor-tools, .tool, .tool-option { display: flex; align-items: center; }
.tutor-popup header { position: sticky; z-index: 1; top: 0; justify-content: space-between; margin-right: -8px; padding-top: 6px; background: inherit; font-size: 15px; }
.tutor-popup header strong { font-weight: 600; }
.tool, .tool-option { border: 0; background: none; color: var(--ink); }
.tool { position: relative; flex: none; justify-content: center; gap: 5px; width: var(--quiz-tool-size); height: var(--quiz-tool-size); padding: 0; border-radius: 50%; color: var(--muted); font-size: 13px; white-space: nowrap; }
.tool-option { justify-content: space-between; width: 100%; min-height: 40px; padding: 8px 0; border-top: 1px solid var(--line); font-size: 14px; line-height: 1.6; text-align: left; }
.tool-option:first-child { border-top: 0; }
.tool:not(.send, .search-mode):not(:disabled):hover { background: var(--wash); }
:is(.tool:not(.send), .tool-option):is(:hover:not(:disabled), [aria-expanded=true]) { color: var(--ink); }
.tool-option:hover:not(:disabled) { text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 5px; }
.tool-option[aria-pressed=true] { font-weight: 600; }
:is(.tool, .tool-option):focus-visible { outline-offset: -2px; }
.question-tutor__ctx-badge, .search-note { display: block; margin: 4px 0 8px; color: var(--faint); font-size: 13px; line-height: 1.6; }
.question-tutor__composer { display: grid; grid-area: 2 / 1; justify-items: start; gap: 4px; padding-top: 8px; border-top: 1px solid var(--line-strong); }
.question-tutor__composer:focus-within { border-top-color: var(--ink); }
.question-tutor__composer textarea { height: 56px; min-height: 0; padding: 4px 0; border: 0; box-shadow: none; line-height: 24px; resize: none; overscroll-behavior: contain; }
.tutor-tools { gap: 2px; width: calc(100% + 8px); margin-left: -8px; padding-right: 0; }
.tool.send { margin-left: auto; background: var(--ink); color: var(--on-ink); }
.tool.send:not(:disabled):hover { background: var(--ink-hover); }
.tool.send:focus-visible { outline-offset: 2px; }
.tool.search-mode { width: auto; min-width: var(--quiz-tool-size); padding: 0 8px; }
.image-count { position: absolute; right: 2px; bottom: 1px; font-size: 11px; font-weight: 600; color: var(--ink); }
@container tutor (width < 300px) {
  .mode-label, .search-mode svg:last-child { display: none; }
}
@container tutor (height < 310px) {
  .question-tutor__composer { gap: 0; padding-top: 4px; }
  .question-tutor__composer textarea { height: 32px; }
  .search-options { display: flex; gap: 16px; }
  .search-options .tool-option { justify-content: center; min-height: 32px; padding: 0; border: 0; font-size: 13px; }
  .tutor-popup .search-options .tool-option[aria-pressed=true] { box-shadow: 0 2px 0 var(--ink); }
  .search-options svg { display: none; }
  .search-note { font-size: 12px; line-height: 1.3; }
}
@container tutor (height < 180px) {
  .tutor-popup { padding-block: 0 2px; }
  .tutor-popup header { padding-top: 0; }
  .search-note { margin-block: 1px; }
}
</style>
