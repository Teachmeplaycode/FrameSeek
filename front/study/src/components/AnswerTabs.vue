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
    <div ref="bar" class="answer-tabs__bar">
      <div class="answer-tabs__list" role="tablist" aria-label="作答区" @keydown="navigate">
        <LiquidPill :watch="scratch" radius="999px" :blur="4" />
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
    <div v-show="!scratch" :id="id + '-paper'" role="tabpanel" :aria-labelledby="id + '-answer'">
      <slot />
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
.answer-tabs__bar {
  position: sticky;
  top: 0;
  z-index: 3;
  justify-content: space-between;
  gap: .5rem;
  flex-wrap: wrap;
  padding-block: 6px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-solid);
}
.answer-tabs__list {
  position: relative;
  gap: 2px;
  padding: 3px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--ink) 6%, transparent);
}
.answer-tabs__list > :deep(.study-liquid) {
  --study-liquid-bg: var(--ink);
  --study-liquid-radius: 999px;
}
[role=tab] {
  position: relative;
  z-index: 1;
  padding: 0 .8rem;
  min-height: 34px;
  gap: .4rem;
  border-radius: 999px;
  background: transparent;
  color: var(--muted);
  border: none;
  font-size: .875rem;
  font-weight: 600;
  white-space: nowrap;
  transition: color 160ms var(--study-ease), transform 150ms cubic-bezier(0.22, 1.2, 0.36, 1);
}
[role=tab]:not(:disabled):active { transform: scale(0.96); }
[role=tab]:hover:not([aria-selected=true]) { color: var(--ink); }
[role=tab][aria-selected=true] {
  background: var(--ink);
  color: var(--paper);
}
.answer-tabs__list:has(> .study-liquid) [role=tab][aria-selected=true] {
  background: transparent;
}
.answer-tabs--visited > [role=tabpanel] { animation: fade 160ms var(--study-ease); }
[role=tab]:focus-visible { outline-offset: -2px; }
.answer-tabs__dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .85; }
.answer-tabs__notice { color: var(--muted); padding-block: .3rem; font-size: .78rem; }
[role=tabpanel] { min-width: 0; padding: .9rem 3px 3px; margin-inline: -3px; overflow: auto; }
</style>
