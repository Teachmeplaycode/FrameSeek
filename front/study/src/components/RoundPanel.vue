<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { isChoiceQuestion, visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import type { GradedQuestion, QuizQuestion } from '../types'

/** 答题卡: the round as a contact sheet, one frame to a question. A frame shows what was answered,
    the lit one is where you are; once questions are marked one by one it shows how each went.
    It is no taller than the round needs: the question is what is read here. */
const props = defineProps<{
  title: string
  questions: QuizQuestion[]
  active: number
  answers: Record<string, string | string[]>
  checks: Record<string, GradedQuestion | undefined>
  done: (index: number) => boolean
  locked: boolean
  submitting: boolean
}>()
const emit = defineEmits<{ jump: [index: number]; submit: [] }>()

const pad = (n: number) => String(n).padStart(2, '0')
const TONE = { correct: 'right', wrong: 'wrong', partial: 'part', review: 'done' } as const
const VERDICT = { correct: '回答正确', wrong: '回答有误', partial: '部分正确', review: '待核对' } as const

function mark(question: QuizQuestion) {
  if (question.type === 'code') return '{}'
  if (isChoiceQuestion(question) || question.type === 'true_false') return [props.answers[question.id]].flat().join('').slice(0, 3)
  return '≡'
}
const frames = computed(() => props.questions.map((question, index) => {
  const check = props.checks[question.id]
  const answered = props.done(index)
  const type = visualQuestionTypeLabel(question)
  return {
    index, type,
    mark: answered ? mark(question) : '',
    tone: check ? TONE[check.status] : answered ? 'done' : 'open',
    label: `第 ${index + 1} 题，${type}，${check ? VERDICT[check.status] : answered ? '已作答' : '未答'}`,
    stem: (question.stem.trim() || question.passage?.trim() || '图片题').slice(0, 90),
  }
}))
const answered = computed(() => frames.value.filter(frame => frame.tone !== 'open').length)
const tally = computed(() => {
  const count = (tone: string) => frames.value.filter(frame => frame.tone === tone).length
  return { right: count('right'), part: count('part'), wrong: count('wrong') }
})
const checked = computed(() => tally.value.right + tally.value.part + tally.value.wrong > 0)

// What comes next: the following question, then the first one left out, then handing in.
const next = computed(() => {
  if (props.active < props.questions.length - 1) return { label: '下一题', index: props.active + 1 }
  const open = frames.value.findIndex(frame => frame.tone === 'open')
  return open >= 0 && open !== props.active ? { label: '补答', index: open } : undefined
})
const keys = computed(() => {
  const question = props.questions[props.active]
  if (!question) return []
  const answer = isChoiceQuestion(question) && question.options.length ? [`A–${question.options.at(-1)?.label ?? 'D'}`, '作答']
    : question.type === 'true_false' ? ['1 2', '对 错'] : undefined
  return [...(answer ? [answer] : []), ['↑↓←→', '换题']]
})

const sheet = ref<HTMLElement>()
watch(() => props.active, () => {
  void nextTick(() => sheet.value?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest' }))
}, { immediate: true, flush: 'post' })
</script>

<template>
  <aside class="round-panel ink pixel" aria-label="答题卡">
    <header><strong>答题卡</strong><span :title="title">{{ title }}</span></header>
    <div class="round-panel__now">
      <b aria-hidden="true">{{ pad(active + 1) }}</b>
      <p>
        <span>/ {{ pad(questions.length) }}</span>
        <span>{{ frames[active]?.type }}</span>
        <span v-if="checked">对 {{ tally.right }}<template v-if="tally.part"> · 半对 {{ tally.part }}</template> · 错 {{ tally.wrong }}</span>
        <span v-else>已答 {{ answered }} · 未答 {{ questions.length - answered }}</span>
      </p>
    </div>
    <div ref="sheet" class="round-panel__sheet">
      <button v-for="frame in frames" :key="frame.index" type="button" :data-tone="frame.tone" :disabled="locked"
        :aria-current="frame.index === active ? 'step' : undefined" :aria-label="frame.label" :title="frame.stem"
        @click="emit('jump', frame.index)">
        <small>{{ pad(frame.index + 1) }}</small><i v-if="frame.mark">{{ frame.mark }}</i>
      </button>
    </div>
    <footer>
      <span v-for="[key, does] in keys" :key="key"><kbd>{{ key }}</kbd> {{ does }}</span>
      <button v-if="next" type="button" class="btn-dark" :disabled="locked" @click="emit('jump', next.index)">{{ next.label }} {{ pad(next.index + 1) }}<span aria-hidden="true">→</span></button>
      <button v-else type="button" class="btn-dark" :disabled="locked" @click="emit('submit')">{{ submitting ? '判分中…' : '交卷判分' }}<span aria-hidden="true">↵</span></button>
    </footer>
  </aside>
</template>

<style scoped>
.round-panel { --side: 18px; display: none; min-width: 0; min-height: 0; overflow: hidden; }
header { display: flex; flex: none; align-items: center; justify-content: space-between; gap: 16px; height: 38px; padding: 0 var(--side); border-bottom: 1px solid var(--line); color: var(--muted); line-height: 1; white-space: nowrap; }
header strong { display: inline-flex; flex: none; align-items: center; gap: 10px; color: var(--ink); }
header strong::before { content: ''; width: 7px; height: 7px; background: var(--signal); }
header span { overflow: hidden; line-height: 2; text-overflow: ellipsis; }
.round-panel__now { display: flex; flex: none; align-items: center; gap: 12px; padding: 20px var(--side) 18px; }
.round-panel__now b { margin-left: -5px; font-size: 55px; font-weight: 400; line-height: 44px; }
.round-panel__now p { display: grid; color: var(--muted); line-height: 20px; }
.round-panel__now p > :nth-child(2) { display: none; }
.round-panel__now p > :first-child { color: var(--ink); }
.round-panel__sheet { display: grid; flex: 0 1 auto; grid-template-columns: repeat(5, minmax(0, 1fr)); grid-auto-rows: 38px; gap: 6px; min-height: 0; margin: 0 var(--side) 18px; overflow: auto; scrollbar-width: none; }
.round-panel__sheet button { display: flex; align-items: center; justify-content: center; gap: 7px; min-width: 0; padding: 0; border: 0; border-radius: var(--radius-xs); background: none; box-shadow: inset 0 0 0 1px var(--line-strong); color: var(--muted); line-height: 1; opacity: 1; }
.round-panel__sheet small { font-size: 13.75px; }
.round-panel__sheet i { overflow: hidden; color: var(--ink); font-style: normal; }
.round-panel__sheet button:not([data-tone='open']) { background: var(--wash); box-shadow: none; }
.round-panel__sheet [data-tone='right'] :is(small, i) { color: var(--signal-lit); }
.round-panel__sheet [data-tone='part'] :is(small, i) { color: var(--amber); }
.round-panel__sheet [data-tone='wrong'] :is(small, i) { color: var(--alert); }
.round-panel__sheet button:not(:disabled):hover { box-shadow: inset 0 0 0 1px var(--muted); color: var(--ink); }
.round-panel__sheet button:focus-visible { outline-offset: -2px; }
.round-panel__sheet button[aria-current] { background: var(--signal); box-shadow: none; }
.round-panel__sheet button[aria-current] :is(small, i) { color: var(--signal-on); }
footer { display: flex; flex: none; align-items: center; gap: 14px; height: 56px; padding: 0 9px 0 var(--side); border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; white-space: nowrap; }
footer kbd { color: var(--ink); font: inherit; }
footer .btn-dark { gap: 10px; height: 38px; margin-left: auto; }
@media (min-width: 1080px) {
  .round-panel { display: flex; flex-direction: column; grid-area: 2 / 2; align-self: start; width: 340px; max-height: calc(100% - 24px); margin: 12px 12px 12px 0; }
}
</style>
