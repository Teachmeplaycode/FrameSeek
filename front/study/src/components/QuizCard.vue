<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { Check, Circle, Columns2, PenLine, Pin, PinOff, Rows2 } from 'lucide-vue-next'
import type { QuizQuestion } from '../types'
import { languageAnswerGroups } from '../services/grading/language'
import { isChoiceQuestion, isVisualOnlyQuestion, visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import { normalizeAnswer } from '../services/grading/normalize'
import { normalizeJudgment } from '../services/grading/grader'
import { inspectBlankAnswer } from '../services/questions/blankAnswers'
import { isMultipleChoice, orderedChoice } from '../services/questions/orderedChoice'
import { normalizeRichQuestionText } from '../services/questions/richTextBlocks'
import { isMathQuestionType } from '../services/questions/mathResponse'
import WorkspaceDivider from './WorkspaceDivider.vue'
import QuestionVisualImage from './QuestionVisualImage.vue'
import QuestionFigures from './QuestionFigures.vue'
import ReadingPassage from './ReadingPassage.vue'
import MathText from './MathText.vue'
import MathAnswerFields from './MathAnswerFields.vue'
import AnswerAssist from './AnswerAssist.vue'
import EssayPaper from './EssayPaper.vue'
import AnswerTabs from './AnswerTabs.vue'
import AnswerGrid from './AnswerGrid.vue'
import { answerPlan, editorValue, hasShortDrawing, withTable } from '../services/quiz/answerLayout'
import { answerTooLong, REVIEW_LIMIT } from '../services/quiz/answerLimits'
import { useReviewStore } from '../stores/review'

const props = defineProps<{
  question: QuizQuestion
  index: number
  total: number
  value: string | string[] | undefined
  assetUrl?: string
  figureUrls?: Record<string, string>
  locked?: boolean
}>()

const emit = defineEmits<{
  answer: [questionId: string, value: string | string[]]
  busy: [value: boolean]
}>()

const scratchOpen = defineModel<boolean>('scratchOpen', { default: false })
const ratio = defineModel<number>('ratio', { default: 44 })
const store = useReviewStore()
const workspace = computed(() => store.answerWorkspaces[props.question.id] ?? {})
// A new hint arriving during input must never replace a live editor.
const plan = shallowRef(answerPlan(props.question, props.figureUrls))
watch([() => props.question.id, () => props.question.type, () => props.question.stem], () => {
  plan.value = answerPlan(props.question, props.figureUrls)
})
const conditions = computed(() => workspace.value.conditions ?? plan.value.placement)
const pinLabel = computed(() => conditions.value === 'flow' ? '固定题面' : '取消固定')
const layoutLabel = computed(() => conditions.value === 'top' ? '左右排列' : '上下排列')
const showTable = computed(() => plan.value.table || workspace.value.useTable || Boolean(workspace.value.table))
const table = computed(() => showTable.value ? workspace.value.table : undefined)
const offerTools = computed(() => !visualOnly.value && (props.question.type === 'short' || props.question.type === 'calculation' || props.question.type === 'proof'))
const editable = computed(() => editorValue(props.question, props.value, table.value))
const drawAnswer = computed(() => plan.value.drawing || workspace.value.useDrawing || hasShortDrawing(props.question, props.value))
const oversized = computed(() => answerTooLong(props.question, props.value))

function write(value: string | string[]) {
  const textOnly = props.question.type === 'short' && !visualOnly.value && Array.isArray(value) && !value[2]
  emit('answer', props.question.id, withTable(textOnly ? value[1] : value, table.value))
}
function editGrid(rows: string[][]) {
  const answer = withTable(editable.value, rows)
  store.updateWorkspace(props.question.id, { table: rows })
  emit('answer', props.question.id, answer)
}

const priorReview = computed(() => store.revisions[props.question.id])
const assist = ref<InstanceType<typeof AnswerAssist> | null>(null)
const checked = computed(() => store.gradingMode === 'instant' ? store.instantChecks[props.question.id] : undefined)
const knowledgeTitles = computed(() => !checked.value ? [] : store.knowledgePoints.filter((point) => props.question.knowledgeIds?.includes(point.id)).map((point) => point.title))

function insertSuggestion(text: string) {
  const draft = selectedText.value
  const separateWords = props.question.type === 'writing' && /[\p{Script=Latin}\d.,!?;:]$/u.test(draft)
    && /^[\p{Script=Latin}\d]/u.test(text)
  write(`${draft}${separateWords ? ' ' : ''}${text}`)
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

const selectedText = computed(() => Array.isArray(editable.value) ? editable.value.join(' ') : editable.value)
const mathType = computed(() => isMathQuestionType(props.question.type) ? props.question.type : null)
const visualOnly = computed(() => isVisualOnlyQuestion(props.question))
const typeLabel = computed(() => props.question.sourceSection && props.question.type !== 'cloze'
  ? props.question.sourceSection : visualQuestionTypeLabel(props.question))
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
const blank = computed(() => inspectBlankAnswer(props.question))
const displayStem = computed(() => {
  if (blank.value) return blank.value.stem
  if (props.question.type === 'code') return props.question.stem
  return normalizeRichQuestionText(props.question.stem)
})
const blankCount = computed(() => {
  if (props.question.type === 'vocabulary' || props.question.type === 'passage_cloze') {
    return Math.max(1, passageBlankCount.value, languageAnswerGroups(props.question).length)
  }
  if (props.question.type === 'cloze') return props.question.cloze?.blanks.length ?? 0
  return blank.value?.inputCount ?? 1
})
const inlinePassage = computed(() => !visualOnly.value && passageBlankCount.value > 0 && passageBlankCount.value === blankCount.value)
const inlineParts = computed(() => {
  const text = displayStem.value
  if (props.question.type !== 'blank' || visualOnly.value || plan.value.conditions || /[|$]|\\[\[(]|\x60/.test(text)) return []
  const parts = text.split(/_{2,}/)
  if (parts.length !== blankCount.value + 1) return []
  // Keep punctuation with the input when a long answer wraps on small screens.
  return parts.map((text, i) => ({
    text: i ? text.replace(/^[，。；：！？、,.!?;:]+/, '') : text,
    suffix: parts[i + 1]?.match(/^[，。；：！？、,.!?;:]+/)?.[0] ?? '',
  }))
})
const slots = computed(() => blank.value?.gradable ? blank.value.groups.map((aliases, i) => ({
  correct: Boolean(blankValue(i).trim()) && aliases.some(key => normalizeAnswer(key) === normalizeAnswer(blankValue(i))),
  expected: aliases.join(' / '),
})) : [])
const filledSlots = computed(() => Array.from({ length: blankCount.value }, (_, i) => blankValue(i).trim()).filter(Boolean).length)
const retained = computed(() => store.round.retainedSlots?.[props.question.id] ?? [])
function slotAttrs(i: number) {
  const kept = retained.value.includes(i)
  const label = '第 ' + (i + 1) + ' 空'
  return {
    'aria-label': kept ? label + '，上轮已答对' : label, placeholder: label,
    readonly: kept, tabindex: kept ? -1 : undefined,
    class: kept || (checked.value && slots.value[i]?.correct) ? 'answer-good' : checked.value && slots.value[i] ? 'answer-bad' : '',
  }
}

function nextBlank(event: KeyboardEvent) {
  if (event.isComposing || event.key !== 'Enter') return
  const input = event.target as HTMLInputElement
  const fields = Array.from(input.closest('.quiz-card')?.querySelectorAll<HTMLInputElement>('[data-blank]:not([readonly])') ?? [])
  if (input.readOnly) return
  const next = fields[fields.indexOf(input) + (event.shiftKey ? -1 : 1)]
  if (next) { event.preventDefault(); next.focus() }
}

function optionClass(label: string, position: number) {
  const selected = isSelected(label, position)
  if (!checked.value || checked.value.status === 'review' || !checked.value.expectedAnswer) return { selected }
  const expected = props.question.type === 'true_false' ? normalizeJudgment(props.question.answer) === label
    : ordered.value ? ordered.value.labels?.[position] === label : normalizeAnswer(props.question.answer).toUpperCase().includes(label)
  return { selected, 'answer-good': expected, 'answer-bad': selected && !expected }
}

const multiple = computed(() => isMultipleChoice(props.question))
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

function setText(event: Event) {
  write((event.target as HTMLTextAreaElement).value)
}

function setBlank(index: number, event: Event) {
  const next = Array.isArray(props.value) ? [...props.value] : Array.from({ length: blankCount.value }, () => '')
  next[index] = (event.target as HTMLInputElement).value
  emit('answer', props.question.id, next)
}

function blankWidth(index: number) {
  const text = blankValue(index)
  const width = [...text].reduce((size, char) => size + (char.codePointAt(0)! < 128 ? .52 : 1), 0)
  return Math.min(24, Math.max(7, width + 1.3)) + 'em'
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
  <article class="quiz-card" :inert="store.pausing || store.submitting" :class="{ 'visual-only': visualOnly, 'quiz-card--pinned': plan.conditions && conditions !== 'flow' }" data-allow-scroll="true" :style="{ '--prompt-width': ratio + '%' }">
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
          <span v-if="knowledgeTitles.length" class="quiz-card__tags">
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
        <div class="question-stem-block">
          <h2 v-if="!inlinePassage && !inlineParts.length" :class="{ 'reading-stem': question.type === 'reading' }">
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
        :default-tool="plan.scratch" :disabled="Boolean(locked || store.submitting)" @busy="emit('busy', $event)">
        <template v-if="inlinePassage || inlineParts.length" #context>
          <p class="cloze-context">{{ inlineParts.length ? displayStem : question.stem }}</p>
        </template>
        <details v-if="priorReview" class="previous-review">
          <summary>上次批改 · {{ priorReview.score }} 分 · 查看修改建议</summary>
          <p>{{ priorReview.summary }}</p>
          <ol><li v-for="(issue, i) in priorReview.issues" :key="i">{{ issue.original }} → {{ issue.suggestion }} <small>{{ issue.reason }}</small></li></ol>
        </details>
        <div v-if="offerTools && (!showTable || !drawAnswer)" class="response-tools">
          <button v-if="!showTable" type="button" class="btn-ghost btn-sm" :disabled="locked" @click="store.updateWorkspace(question.id, { useTable: true })">＋ 作答表格</button>
          <button v-if="!drawAnswer" type="button" class="btn-ghost btn-sm" :disabled="locked" @click="store.updateWorkspace(question.id, { useDrawing: true })">＋ 手写 / 作图</button>
        </div>
        <AnswerGrid v-if="showTable" label="作答表格 · 随卷提交" :model-value="table" :source="plan.source"
          :disabled="store.submitting" @update:model-value="editGrid" />
        <MathAnswerFields
          v-if="mathType || visualOnly || drawAnswer"
          :type="mathType ?? undefined"
          :allow-drawing="drawAnswer"
          :model-value="editable"
          :disabled="store.submitting"
          @update:model-value="write"
          @busy="emit('busy', $event)"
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
                  :class="optionClass(option.label, position)"
                  :aria-pressed="isSelected(option.label, position)"
                  @click="select(option.label, position)"
                >
                  <span>{{ option.label }}</span>
                  <MathText :text="option.text" :infer="false" />
                </button>
              </div>
            </template>
          </template>

          <div v-else-if="question.type === 'true_false'" class="choice-grid compact">
            <button type="button" :class="optionClass('√', 0)" @click="select('√')">
              <Check :size="18" /> 正确
            </button>
            <button type="button" :class="optionClass('×', 0)" @click="select('×')">
              <Circle :size="18" /> 错误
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

          <template v-else-if="question.type === 'blank'">
            <p v-if="inlineParts.length" class="inline-stem">
              <template v-for="(part, i) in inlineParts" :key="i">{{ part.text }}<span v-if="i < blankCount" class="blank-slot"><input
                data-blank :value="blankValue(i)" v-bind="slotAttrs(i)"
                autocomplete="off" spellcheck="false" :disabled="locked"
                :style="{ width: blankWidth(i) }"
                @input="setBlank(i, $event)" @keydown="nextBlank" />{{ part.suffix }}</span></template>
            </p>
            <div v-else class="blank-list">
              <input v-for="n in blankCount" :key="n" data-blank :value="blankValue(n - 1)" :disabled="locked"
                v-bind="slotAttrs(n - 1)" @input="setBlank(n - 1, $event)" @keydown="nextBlank" />
            </div>
            <p v-if="blankCount > 1" class="small muted blank-count"><template v-if="retained.length">保留答对的 {{ retained.length }} 空 · </template>已填 {{ filledSlots }} / {{ blankCount }} 空 · Tab 或 Enter 换空</p>
            <ul v-if="checked && slots.length" class="slot-results" aria-label="逐空核对">
              <li v-for="(item, i) in slots" :key="i" :class="item.correct ? 'right' : 'miss'">
                第 {{ i + 1 }} 空 · {{ item.correct ? '正确' : (blankValue(i).trim() ? '答错' : '未填') + '，参考答案 ' + item.expected }}
              </li>
            </ul>
          </template>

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
            @update:model-value="write" @keydown="onEssayKey" />
          <label v-else class="essay-box">
            <span><PenLine :size="16" /> {{ question.type === 'translation' ? '输入你的译文' : '输入你的答案' }}</span>
            <textarea :value="selectedText" :disabled="store.submitting" :rows="question.type === 'translation' ? 5 : 8" @input="setText" @keydown="onEssayKey" />
          </label>

          <AnswerAssist v-if="assistEligible" ref="assist" :question="question" :value="value" @insert="insertSuggestion" />
        </template>
        <p v-if="oversized && question.type !== 'writing'" class="error-line" role="alert">
          作答超过 {{ REVIEW_LIMIT }} 字符送评上限。请精简后再交卷，当前内容已保留。
        </p>
        <slot />
      </AnswerTabs>
    </div>
  </article>
</template>

<style scoped>
.previous-review { margin-block: 12px; border-radius: 10px; background: var(--soft); padding: 12px; font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
.previous-review summary { cursor: pointer; }
.previous-review small { display: block; color: var(--muted); }
.response-tools { display: flex; gap: 4px; flex-wrap: wrap; margin: .5rem 0; }
.inline-stem { font-size: clamp(16px, 1.55vw, 19px); line-height: 2.55; margin: 12px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.blank-slot { display: inline-flex; max-width: 100%; align-items: baseline; white-space: nowrap; }
.inline-stem input { min-width: 0; margin: 3px; border: 1px solid var(--line-strong); border-radius: 6px; background: var(--soft); color: var(--ink); text-align: center; padding: 5px; line-height: 1.4; font-size: 16px; }
.inline-stem input:focus { outline: 2px solid var(--ink-soft); outline-offset: 1px; background: var(--panel-solid); }
.blank-count { margin: 10px 0; }
.slot-results { list-style: none; padding: 0; font-size: 14px; line-height: 1.8; overflow-wrap: anywhere; }
.slot-results .right { color: color-mix(in srgb, #20805d 76%, var(--ink)); }
.slot-results .miss { color: color-mix(in srgb, #cb543c 76%, var(--ink)); }
.quiz-card .choice-grid button.answer-good, [data-blank].answer-good { --mark: #298665; }
.quiz-card .choice-grid button.answer-bad, [data-blank].answer-bad { --mark: #ce553e; }
.quiz-card .choice-grid button:is(.answer-good,.answer-bad), .quiz-card [data-blank]:is(.answer-good,.answer-bad) {
  background: color-mix(in srgb, var(--mark) 10%, var(--panel-solid)); border-color: var(--mark); color: var(--ink); box-shadow: none;
}
.quiz-card .choice-grid button:is(.answer-good,.answer-bad) > span:first-child { background: var(--mark); border-color: var(--mark); color: white; }
.quiz-card .choice-grid button:is(.answer-good,.answer-bad) { position: relative; padding-right: 32px; }
.quiz-card .choice-grid button:is(.answer-good,.answer-bad)::after { position: absolute; right: 12px; color: var(--mark); font-size: 17px; font-weight: 700; }
.quiz-card .choice-grid button.answer-good::after { content: '✓'; }
.quiz-card .choice-grid button.answer-bad::after { content: '×'; }

.answer-layout { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; gap: .9rem; }
.answer-layout__response, .answer-layout__prompt { min-width: 0; }
.answer-layout__prompt :deep(.question-stem-block) { margin-bottom: 0; }
.cloze-context { white-space: pre-wrap; overflow-wrap: anywhere; }
.slot-label { margin: .9rem 0 .4rem; font-weight: 600; }
.condition-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-inline-start: auto;
}
.condition-controls .condition-switch { display: none; }

/* Keep the prompt and the tabs visible while each panel scrolls independently.
   With a very short stage (e.g. the keyboard open) use one continuous column. */
@container quiz-stage (height >= 340px) {
  .quiz-card--pinned { height: 100%; }
  .quiz-card--pinned .answer-layout {
    height: 100%;
    grid-template-rows: auto minmax(0, 1fr);
    align-items: stretch;
    gap: .35rem;
  }
  .quiz-card--pinned .answer-layout__prompt {
    max-height: min(40cqh, 25rem);
    overflow: auto;
    border-bottom: 1px solid var(--line);
    padding-bottom: .55rem;
  }
  .quiz-card--pinned .answer-layout__response { display: grid; }
}

@container quiz-stage (width > 48rem) {
  .quiz-card--pinned .answer-layout--side {
    grid-template-columns: var(--prompt-width) 16px minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    gap: 0;
    align-items: stretch;
    height: 100%;
    min-height: 0;
  }
  .quiz-card--pinned .answer-layout--side :is(.answer-layout__prompt, .answer-layout__response) {
    padding: clamp(16px, 1.8vw, 28px);
    min-height: 0;
    position: static;
    max-height: none;
    border: none;
    overflow: auto;
    overscroll-behavior: contain;
    overflow-wrap: anywhere;
    background: var(--panel-solid);
  }
  .answer-layout--side .question-stem-block:has(.question-figure:only-child) { display: block; }
  .answer-layout--side h2 { font-size: 1.06rem; font-weight: 500; line-height: 1.9; text-wrap: wrap; }
  .answer-layout--side .answer-layout__response { display: grid; }
  .answer-layout--side :deep(.math-entry__surface .ProseMirror) { min-height: clamp(150px, 34dvh, 560px); }
  .answer-layout--side .essay-box textarea { min-height: clamp(200px, 48dvh, 660px); }
  .answer-layout--side .choice-grid { grid-template-columns: minmax(0, 1fr); }
  .condition-controls .condition-switch { display: inline-flex; }
}

.cloze-passage p {
  white-space: pre-wrap;
}

.reading-stem {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
