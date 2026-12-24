<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { FilePenLine, NotebookPen } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'
import { hasScratchContent } from '../services/quiz/scratchContent'
import type { AnswerWorkspace } from '../types'
import AnswerScratchpad from './AnswerScratchpad.vue'
import LiquidPill from './LiquidPill.vue'

const props = defineProps<{
  questionId: string
  defaultTool?: AnswerWorkspace['scratchTool']
  disabled: boolean
  canTransferScratch?: boolean
  canTransferImage?: boolean
  /** No room for two tabs above every answer: the pad is a button below it until there is something on it. */
  tucked?: boolean
}>()
const emit = defineEmits<{
  busy: [value: boolean]
  transferScratch: [text: string, image?: string]
}>()
const scratch = defineModel<boolean>({ required: true })
const id = useId()
const store = useReviewStore()
const filled = computed(() => hasScratchContent(store.answerWorkspaces[props.questionId]))
const visited = ref(scratch.value)
const away = computed(() => Boolean(props.tucked && !scratch.value && !filled.value))
const answerTab = ref<HTMLButtonElement>()
const scratchTab = ref<HTMLButtonElement>()
const bar = ref<HTMLElement>()

function select(showScratch: boolean) {
  if (props.disabled || showScratch === scratch.value) return
  if (showScratch) visited.value = true
  // In a single scrolling column, bring the new tools just below the sticky tabs.
  const header = bar.value
  const stage = header?.closest('.quiz-stage')
  if (stage && stage.scrollTop > 0 && header?.parentElement) {
    const hidden = header.getBoundingClientRect().top - header.parentElement.getBoundingClientRect().top
    if (hidden > 0) stage.scrollTop -= hidden
  }
  scratch.value = showScratch
}

function navigate(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const toScratch = event.key === 'End' || (event.key !== 'Home' && !scratch.value)
  select(toScratch)
  const tab = toScratch ? scratchTab : answerTab
  tab.value?.focus({ preventScroll: true })
}
</script>

<template>
  <div class="answer-tabs" :class="{ 'answer-tabs--visited': visited }">
    <div v-if="!away" ref="bar" class="answer-tabs__bar">
      <div class="answer-tabs__list" role="tablist" aria-label="作答区" @keydown="navigate">
        <LiquidPill :watch="scratch" />
        <button :id="id + '-answer'" ref="answerTab" type="button" role="tab"
          :aria-controls="id + '-paper'" :aria-selected="!scratch" :tabindex="scratch ? -1 : 0"
          :disabled="disabled" @click="select(false)">
          <FilePenLine :size="16" aria-hidden="true" />正式答案
        </button>
        <button :id="id + '-scratch'" ref="scratchTab" type="button" role="tab"
          :aria-controls="id + '-pad'" :aria-selected="scratch" :tabindex="scratch ? 0 : -1"
          :aria-description="filled ? '已有草稿，不交卷、不评分' : '不交卷、不评分'"
          :disabled="disabled" @click="select(true)">
          <NotebookPen :size="16" aria-hidden="true" />草稿
          <span v-if="filled" class="answer-tabs__dot" aria-hidden="true" title="已有草稿"></span>
        </button>
      </div>
      <span v-if="scratch" class="answer-tabs__notice">不交卷、不评分</span>
      <slot v-else name="status" />
    </div>
    <div v-show="!scratch" :id="id + '-paper'" class="answer-tabs__paper" :role="away ? undefined : 'tabpanel'" :aria-labelledby="away ? undefined : id + '-answer'">
      <slot />
      <button v-if="away" type="button" class="answer-tabs__pad" :disabled="disabled" @click="select(true)"><NotebookPen :size="15" aria-hidden="true" />打草稿</button>
    </div>
    <div v-show="scratch" :id="id + '-pad'" role="tabpanel" :aria-labelledby="id + '-scratch'">
      <slot name="context" />
      <AnswerScratchpad v-if="visited || scratch" :question-id="questionId" :default-tool="defaultTool"
        :can-transfer="canTransferScratch" :can-transfer-image="canTransferImage" @busy="emit('busy', $event)"
        @transfer="(text, image) => emit('transferScratch', text, image)" />
    </div>
  </div>
</template>

<style scoped>
.answer-tabs { min-width: 0; min-height: 0; grid-template-rows: auto minmax(0, 1fr); }
.answer-tabs__bar, [role=tablist], [role=tab] { display: flex; align-items: center; }
.answer-tabs__bar { position: sticky; z-index: 3; top: 0; flex-wrap: wrap; justify-content: space-between; gap: 0 20px; border-bottom: 1px solid var(--line); background: var(--paper); }
.answer-tabs__list { position: relative; gap: 24px; margin-bottom: -1px; }
[role=tab] { position: relative; gap: 8px; min-height: 42px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; white-space: nowrap; }
[role=tab] > svg { display: none; }
[role=tab]:not(:disabled):hover { color: var(--ink); }
[role=tab][aria-selected=true] { color: var(--ink); font-weight: 600; }
[role=tab]:focus-visible { outline-offset: -3px; }
.answer-tabs__dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.answer-tabs__notice { color: var(--faint); font-size: 13px; }
.answer-tabs__pad { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; margin-top: 8px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; }
/* The panel scrolls, so the focus ring needs three pixels of its own. */
[role=tabpanel] { min-width: 0; margin-left: -3px; padding: 14px 3px 3px; overflow: auto; }
</style>
