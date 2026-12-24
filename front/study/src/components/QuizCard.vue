<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { AlertTriangle, Check, Columns2, Pin, PinOff, Rows2, ShieldCheck, X } from 'lucide-vue-next'
import type { GradedQuestion, QuizQuestion } from '../types'
import { exactKey } from '../services/grading/grader'
import { languageAnswerGroups } from '../services/grading/language'
import { isChoiceQuestion, isVisualOnlyQuestion, visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import { trustBadgeMeta } from '../services/questions/verificationState'
import { inspectBlankAnswer } from '../services/questions/blankAnswers'
import { orderedChoice } from '../services/questions/orderedChoice'
import { normalizeRichQuestionText } from '../services/questions/richTextBlocks'
import { isMathQuestionType } from '../services/questions/mathResponse'
import WorkspaceDivider from './WorkspaceDivider.vue'
import QuestionVisualImage from './QuestionVisualImage.vue'
import QuestionFigures from './QuestionFigures.vue'
import ReadingPassage from './ReadingPassage.vue'
import MathText from './MathText.vue'
import MathAnswerFields from './MathAnswerFields.vue'
import AnswerAssist from './AnswerAssist.vue'
import AnswerTextEditor from './AnswerTextEditor.vue'
import EssayPaper from './EssayPaper.vue'
import AnswerTabs from './AnswerTabs.vue'
import AnswerGrid from './AnswerGrid.vue'
import { answerPlan, editorValue, hasShortDrawing, withTable } from '../services/quiz/answerLayout'
import { answerTooLong, REVIEW_LIMIT } from '../services/quiz/answerLimits'
import { useNarrow } from '../services/narrow'
import { useReviewStore } from '../stores/review'

const props = defineProps<{
  question: QuizQuestion
  index: number
  total: number
  value: string | string[] | undefined
  assetUrl?: string
  figureUrls?: Record<string, string>
  locked?: boolean
  shortcutHint?: string
  revealKnowledge?: boolean
  /** How this question was marked, once it has been. */
  check?: GradedQuestion
}>()

const emit = defineEmits<{
  answer: [questionId: string, value: string | string[]]
  busy: [value: boolean]
  submit: []
}>()

const scratchOpen = defineModel<boolean>('scratchOpen', { default: false })
const ratio = defineModel<number>('ratio', { default: 44 })
const store = useReviewStore()
const narrow = useNarrow()
const workspace = computed(() => store.answerWorkspaces[props.question.id] ?? {})
const blank = computed(() => inspectBlankAnswer(props.question))
const displayStem = computed(() => {
  if (blank.value) return blank.value.stem
  if (props.question.type === 'code') return props.question.stem
  return normalizeRichQuestionText(props.question.stem)
})
// A new hint arriving during input must never replace a live editor.
const buildPlan = () => answerPlan({ ...props.question, stem: displayStem.value }, props.figureUrls)
const plan = shallowRef(buildPlan())
watch([() => props.question.id, () => props.question.type, () => props.question.stem], () => {
  plan.value = buildPlan()
})
const conditions = computed(() => workspace.value.conditions ?? plan.value.placement)
const pinLabel = computed(() => conditions.value === 'flow' ? '固定题面' : '取消固定')
const layoutLabel = computed(() => conditions.value === 'top' ? '左右排列' : '上下排列')
const table = computed(() => plan.value.table ? workspace.value.table : undefined)
const editable = computed(() => editorValue(props.question, props.value, table.value))
const photo = computed(() => Array.isArray(editable.value) ? editable.value[2] ?? '' : '')
// DrawingPad stores a PNG. A JPEG inserted in a short answer must not swap
// the active editor for the drawing board and lose its caret/undo history.
const drawAnswer = computed(() => plan.value.drawing || (hasShortDrawing(props.question, props.value)
  && photo.value.startsWith('data:image/png;base64,')))
const oversized = computed(() => answerTooLong(props.question, props.value))

function write(value: string | string[]) {
  const textOnly = props.question.type === 'short' && !visualOnly.value && Array.isArray(value) && !value[2]
  emit('answer', props.question.id, withTable(textOnly ? value[1] : value, table.value))
}
function writeText(text: string, image = photo.value) {
  write(props.question.type === 'short' && image ? ['', text, image] : text)
}
function editGrid(rows: string[][]) {
  const answer = withTable(editable.value, rows)
  store.updateWorkspace(props.question.id, { table: rows })
  emit('answer', props.question.id, answer)
}

const assist = ref<InstanceType<typeof AnswerAssist> | null>(null)
const knowledgeTitles = computed(() => store.knowledgePoints.filter((point) => props.question.knowledgeIds?.includes(point.id)).map((point) => point.title))
const trustBadge = computed(() => trustBadgeMeta(props.question))

function insertSuggestion(text: string) {
  const draft = selectedText.value
  const separateWords = props.question.type === 'writing' && /[\p{Script=Latin}\d.,!?;:]$/u.test(draft)
    && /^[\p{Script=Latin}\d]/u.test(text)
  writeText(`${draft}${separateWords ? ' ' : ''}${text}`)
}

function onEssayKey(event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Tab' && !event.shiftKey && assist.value?.hasSuggestion()) {
    event.preventDefault()
    assist.value.accept()
  } else if (event.key === 'Escape') {
    assist.value?.dismiss()
  }
}

const selectedText = computed(() => {
  if (!Array.isArray(editable.value)) return editable.value
  return hasShortDrawing(props.question, props.value) ? editable.value[1] ?? '' : editable.value.join(' ')
})
const mathType = computed(() => isMathQuestionType(props.question.type) ? props.question.type : null)
const visualOnly = computed(() => isVisualOnlyQuestion(props.question))
const typeLabel = computed(() => visualQuestionTypeLabel(props.question))
const sourceOriginLabel = computed(() => {
  if (props.question.sourceTag) return props.question.sourceTag
  if (props.question.originKind === 'authoritative') return '权威题源'
  if (props.question.originKind === 'source_variant') return '真题变式'
  if (props.question.originKind === 'ai_generated') return 'AI 生成'
  return ''
})
const choice = computed(() => isChoiceQuestion(props.question))
const ordered = computed(() => orderedChoice(props.question))
const assistEligible = computed(() => store.assist.enabled && !visualOnly.value && !choice.value
  && ['blank', 'short', 'cloze', 'translation', 'writing', 'reading'].includes(props.question.type))
const passageParts = computed(() => props.question.type === 'passage_cloze' && !choice.value ? props.question.stem.split(/(_{2,})/) : [])
const passageBlankCount = computed(() => Math.floor(passageParts.value.length / 2))
const blankCount = computed(() => {
  if (props.question.type === 'vocabulary' || props.question.type === 'passage_cloze') {
    return Math.max(1, passageBlankCount.value, languageAnswerGroups(props.question).length)
  }
  if (props.question.type === 'cloze') return props.question.cloze?.blanks.length ?? 0
  return blank.value?.inputCount ?? 1
})
const inlinePassage = computed(() => !visualOnly.value && passageBlankCount.value > 0 && passageBlankCount.value === blankCount.value)
const multiple = computed(() => choice.value && !ordered.value && /^[A-H]{2,}$/.test(props.question.answer))
function select(value: string, index = 0) {
  if (ordered.value) {
    const next = ordered.value.markers.map((_, i) => i === index ? value : blankValue(i))
    emit('answer', props.question.id, next)
    return
  }
  if (multiple.value) {
    const selected = Array.isArray(props.value) ? [...props.value] : []
    emit('answer', props.question.id, selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value])
    return
  }
  emit('answer', props.question.id, value)
}

function isSelected(value: string, index: number) {
  if (ordered.value) return blankValue(index) === value
  return multiple.value && Array.isArray(props.value) ? props.value.includes(value) : selectedText.value === value
}

/** Once the question is marked, the right option is lit and a chosen one that is not turns red. */
const key = computed(() => props.check && props.check.status !== 'review' ? exactKey(props.question) : undefined)
function verdict(value: string, index = 0) {
  if (!key.value) return
  if (ordered.value ? key.value[index] === value : key.value.includes(value)) return 'right'
  return isSelected(value, index) ? 'wrong' : undefined
}
const VERDICT = { right: '正确答案', wrong: '选错了' } as const
function optionState(value: string, index = 0) {
  const state = verdict(value, index)
  return { class: [{ selected: isSelected(value, index) }, state && `is-${state}`], 'aria-pressed': isSelected(value, index), 'aria-description': state && VERDICT[state] }
}

const usesUnifiedTextEditor = computed(() => !choice.value && !inlinePassage.value
  && !['true_false', 'cloze', 'blank', 'vocabulary', 'passage_cloze'].includes(props.question.type))
const canTransferScratch = computed(() => usesUnifiedTextEditor.value || Boolean(mathType.value || visualOnly.value || drawAnswer.value))

const canTransferImage = computed(() => !drawAnswer.value && !photo.value &&
  (props.question.type === 'short' || !!mathType.value || visualOnly.value))

function transferFromScratch(text: string, image?: string) {
  if (!text.trim() || !canTransferScratch.value) return
  if (mathType.value || visualOnly.value || drawAnswer.value) {
    const current = Array.isArray(editable.value) ? [...editable.value] : ['', String(editable.value ?? ''), '']
    const existing = (current[1] ?? '').trimEnd()
    current[1] = existing ? `${existing}\n${text}` : text
    if (image && canTransferImage.value) current[2] = image
    write(current)
  } else {
    const existing = selectedText.value.trimEnd()
    writeText(existing ? `${existing}\n${text}` : text, image || photo.value)
  }
  scratchOpen.value = false
}

function setBlank(index: number, event: Event) {
  const next = Array.isArray(props.value) ? [...props.value] : Array.from({ length: blankCount.value }, () => '')
  next[index] = (event.target as HTMLInputElement).value
  emit('answer', props.question.id, next)
}

function blankValue(index: number): string {
  return Array.isArray(props.value) ? props.value[index] ?? '' : ''
}

function clozeParts(): string[] {
  return props.question.cloze?.text.split(/(\[\[blank:\d+\]\])/g) ?? []
}

function blankIndex(part: string): number {
  const match = part.match(/\[\[blank:(\d+)\]\]/)
  return Number(match?.[1] ?? 0)
}
</script>

<template>
  <article class="quiz-card" :class="{ 'visual-only': visualOnly, 'quiz-card--pinned': plan.conditions && conditions !== 'flow' }" data-allow-scroll="true" :style="{ '--prompt-width': ratio + '%' }">
    <div class="answer-layout" :class="plan.conditions && `answer-layout--${conditions}`">
      <div class="answer-layout__prompt">
        <header>
          <span class="type-pill">{{ typeLabel }}</span>
          <span
            v-if="sourceOriginLabel"
            class="source-origin-pill"
            :class="question.originKind ? `source-origin-pill--${question.originKind}` : ''"
            :title="question.sourceLicense ? `许可协议：${question.sourceLicense}` : sourceOriginLabel"
          >{{ sourceOriginLabel }}</span>
          <span
            v-if="trustBadge"
            class="trust-badge"
            :class="`trust-badge--${trustBadge.kind}`"
            :title="trustBadge.title"
          >
            <ShieldCheck v-if="trustBadge.kind === 'verified'" :size="13" aria-hidden="true" />
            <AlertTriangle v-else :size="13" aria-hidden="true" />
            {{ trustBadge.label }}
          </span>
          <span v-if="revealKnowledge && knowledgeTitles.length" class="quiz-card__tags">
            <span v-for="title in knowledgeTitles" :key="title" class="chip chip--static">{{ title }}</span>
          </span>
          <div v-if="plan.conditions" class="condition-controls" role="group" aria-label="题面布局">
            <button type="button" class="quiz-tool" :aria-pressed="conditions !== 'flow'" :aria-label="pinLabel" :title="pinLabel"
              @click="store.updateWorkspace(question.id, { conditions: conditions === 'flow' ? 'side' : 'flow' })">
              <Pin v-if="conditions === 'flow'" :size="17" aria-hidden="true" />
              <PinOff v-else :size="17" aria-hidden="true" />
            </button>
            <button v-if="conditions !== 'flow'" type="button" class="quiz-tool condition-switch"
              :aria-label="layoutLabel" :title="layoutLabel"
              @click="store.updateWorkspace(question.id, { conditions: conditions === 'top' ? 'side' : 'top' })">
              <Columns2 v-if="conditions === 'top'" :size="17" aria-hidden="true" />
              <Rows2 v-else :size="17" aria-hidden="true" />
            </button>
          </div>
          <slot name="grading" />
        </header>
        <ReadingPassage v-if="question.type === 'reading' && question.passage?.trim()" :passage="question.passage" />
        <div class="question-stem-block" :class="{ 'has-table': plan.source }">
          <h2 v-if="!inlinePassage" :class="{ 'reading-stem': question.type === 'reading' }">
            <template v-if="question.type === 'code'">{{ question.stem }}</template>
            <MathText v-else :text="displayStem" :infer="Boolean(mathType)" />
          </h2>
          <QuestionFigures :asset-ids="question.figureAssetIds" :asset-urls="figureUrls" />
        </div>

        <QuestionVisualImage
          v-if="question.visual && assetUrl"
          :visual="question.visual"
          :asset-url="assetUrl"
        />
        <p v-if="visualOnly && !assetUrl" class="error-line" role="status">题目截图暂未加载。</p>
      </div>
      <WorkspaceDivider v-if="plan.conditions && conditions === 'side'" v-model="ratio" />
      <AnswerTabs v-model="scratchOpen" class="answer-layout__response" :question-id="question.id"
        :default-tool="plan.scratch" :tucked="narrow" :disabled="Boolean(locked || store.submitting)"
        :can-transfer-scratch="canTransferScratch" :can-transfer-image="canTransferImage"
        @busy="emit('busy', $event)" @transfer-scratch="transferFromScratch">
        <template v-if="inlinePassage" #context>
          <p class="cloze-context">{{ question.stem }}</p>
        </template>
        <AnswerGrid v-if="plan.table" label="作答表格 · 随卷提交" :model-value="table" :source="plan.source"
          :disabled="store.submitting" @update:model-value="editGrid" />
        <MathAnswerFields
          v-if="mathType || visualOnly || drawAnswer"
          :type="mathType ?? undefined"
          :allow-drawing="drawAnswer"
          :model-value="editable"
          :disabled="store.submitting"
          :shortcut-hint="shortcutHint"
          @update:model-value="write"
          @busy="emit('busy', $event)"
          @submit="emit('submit')"
        />

        <template v-else>
          <p v-if="multiple" class="setup-hint">本题为多选题，请选择所有符合的选项。</p>
          <div v-if="inlinePassage" class="cloze-answer cloze-passage">
            <p>
              <template v-for="(part, index) in passageParts" :key="index">
                <input
                  v-if="index % 2"
                  :value="blankValue(Math.floor(index / 2))"
                  :aria-label="`第 ${Math.floor(index / 2) + 1} 空`"
                  autocomplete="off"
                  spellcheck="false"
                  @input="setBlank(Math.floor(index / 2), $event)"
                />
                <MathText v-else :text="part" :infer="false" />
              </template>
            </p>
          </div>
          <template v-else-if="choice">
            <template v-for="(marker, position) in ordered?.markers ?? ['']" :key="position">
              <p v-if="marker" class="slot-label">{{ marker }} 每空选一项</p>
              <div class="choice-grid" role="group" :aria-label="marker ? '第 ' + (position + 1) + ' 空' : '选项'">
                <button
                  v-for="option in question.options"
                  :key="option.label"
                  type="button"
                  v-bind="optionState(option.label, position)"
                  @click="select(option.label, position)"
                >
                  <span>{{ option.label }}</span>
                  <MathText :text="option.text" :infer="false" />
                  <component :is="verdict(option.label, position) === 'right' ? Check : X" v-if="verdict(option.label, position)" class="choice-grid__verdict" :size="18" aria-hidden="true" />
                </button>
              </div>
            </template>
          </template>

          <div v-else-if="question.type === 'true_false'" class="choice-grid compact">
            <button type="button" v-bind="optionState('√')" @click="select('√')">
              <Check :size="18" /> 正确
            </button>
            <button type="button" v-bind="optionState('×')" @click="select('×')">
              <X :size="18" /> 错误
            </button>
          </div>

          <div v-else-if="question.type === 'cloze'" class="cloze-answer">
            <p>
              <template v-for="(part, partIndex) in clozeParts()" :key="`${question.id}-${partIndex}`">
                <input
                  v-if="part.startsWith('[[blank:')"
                  :value="blankValue(blankIndex(part))"
                  :aria-label="`第 ${blankIndex(part) + 1} 个空`"
                  @input="setBlank(blankIndex(part), $event)"
                />
                <MathText v-else :text="part" :infer="false" />
              </template>
            </p>
          </div>

          <div v-else-if="question.type === 'blank'" class="blank-list">
            <input
              v-for="blank in blankCount"
              :key="blank"
              :value="blankValue(blank - 1)"
              :placeholder="`第 ${blank} 空`"
              @input="setBlank(blank - 1, $event)"
            />
          </div>

          <template v-else-if="question.type === 'vocabulary' || question.type === 'passage_cloze'">
            <div v-if="!inlinePassage" class="blank-list">
              <input
                v-for="blank in blankCount"
                :key="blank"
                :value="blankValue(blank - 1)"
                :aria-label="question.type === 'vocabulary' && blankCount === 1 ? '填写词汇或释义' : `第 ${blank} 空`"
                :placeholder="question.type === 'vocabulary' && blankCount === 1 ? '填写词汇或释义' : `第 ${blank} 空`"
                autocomplete="off"
                spellcheck="false"
                @input="setBlank(blank - 1, $event)"
              />
            </div>
          </template>

          <EssayPaper v-else-if="question.type === 'writing'" :model-value="selectedText"
            :language="question.answerLanguage" :stem="question.stem" :disabled="store.submitting"
            :shortcut-hint="shortcutHint" @update:model-value="write" @keydown="onEssayKey" @submit="emit('submit')" />
          <AnswerTextEditor
            v-else
            :model-value="selectedText"
            :label="question.type === 'translation' ? '输入你的译文' : '输入你的答案'"
            :placeholder="question.type === 'translation' ? '在此输入流畅准确的译文…' : '分点写出你的分析、关键步骤或结论…'"
            :rows="question.type === 'translation' ? 5 : 7"
            :disabled="store.submitting"
            :limit="REVIEW_LIMIT"
            :shortcut-hint="shortcutHint"
            show-tools
            :show-calculator="question.type !== 'translation'"
            :image="question.type === 'short' ? photo : undefined"
            @busy="emit('busy', $event)"
            :show-symbols="question.type !== 'translation'"
            :show-preview="question.type !== 'translation'"
            show-expand
            @update:model-value="writeText"
            @keydown="onEssayKey"
            @submit="emit('submit')"
          />

          <AnswerAssist v-if="assistEligible" ref="assist" :question="question" :value="hasShortDrawing(question, value) ? selectedText : value" @insert="insertSuggestion" />
        </template>
        <p v-if="oversized && !usesUnifiedTextEditor && !(mathType || visualOnly || drawAnswer)" class="error-line" role="alert">
          作答超过 {{ REVIEW_LIMIT }} 字符送评上限。请精简后再交卷，当前内容已保留。
        </p>
        <slot />
      </AnswerTabs>
    </div>
  </article>
</template>

<style scoped>
.answer-layout { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; gap: 22px; }
.answer-layout__response, .answer-layout__prompt { min-width: 0; }
/* A table and a single figure each need the full prompt width, even in an unpinned card. */
.quiz-card .question-stem-block.has-table:has(> h2) { display: block; }
.quiz-card .question-stem-block.has-table:has(> h2) :deep(.question-figures) { justify-content: flex-start; margin-block: 12px 16px; }
.cloze-context { white-space: pre-wrap; overflow-wrap: anywhere; }
.slot-label { margin: 18px 0 4px; font-weight: 600; }
.condition-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-inline-start: auto; }
.condition-controls .condition-switch { display: none; }
.cloze-passage p, .reading-stem { overflow-wrap: anywhere; white-space: pre-wrap; }

/* Pinned: the question stays in view above the answer, or beside it when there is room. */
@container quiz-stage (height >= 340px) {
  .quiz-card--pinned { height: 100%; }
  .quiz-card--pinned .answer-layout { grid-template-rows: auto minmax(0, 1fr); align-items: stretch; gap: 6px; height: 100%; }
  .quiz-card--pinned .answer-layout__prompt { max-height: min(40cqh, 25rem); padding-bottom: 12px; overflow: auto; border-bottom: 1px solid var(--line); }
  .quiz-card--pinned .answer-layout__response { display: grid; }
}
@container quiz-stage (width > 48rem) {
  .quiz-card--pinned .answer-layout--side { grid-template: minmax(0, 1fr) / var(--prompt-width) 16px minmax(0, 1fr); align-items: stretch; gap: 0; height: 100%; min-height: 0; }
  .quiz-card--pinned .answer-layout--side :is(.answer-layout__prompt, .answer-layout__response) { position: static; min-height: 0; max-height: none; padding: 22px var(--gutter); overflow: auto; overflow-wrap: anywhere; overscroll-behavior: contain; border: 0; }
  .quiz-card--pinned .answer-layout--side .answer-layout__prompt { padding-right: 20px; }
  .quiz-card--pinned .answer-layout--side .answer-layout__response { padding-top: 8px; padding-left: 20px; }
  .answer-layout--side .question-stem-block:has(.question-figure:only-child) { display: block; }
  .answer-layout--side h2 { font-size: 18px; font-weight: 500; line-height: 1.85; text-wrap: wrap; }
  .answer-layout--side .answer-layout__response { display: grid; }
  .answer-layout--side :deep(.math-entry__surface .ProseMirror) { min-height: clamp(150px, 34dvh, 560px); }
  .answer-layout--side :deep(.answer-editor__input) { min-height: clamp(200px, 44dvh, 580px); }
  .condition-controls .condition-switch { display: inline-grid; }
}
</style>
