<script setup lang="ts">
import { computed, ref } from 'vue'
import { Check, Circle, PenLine } from 'lucide-vue-next'
import type { QuizQuestion } from '../types'
import { languageAnswerGroups } from '../services/grading/language'
import { isChoiceQuestion, isVisualOnlyQuestion, visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import { inspectBlankAnswer } from '../services/questions/blankAnswers'
import { normalizeRichQuestionText } from '../services/questions/richTextBlocks'
import { isMathQuestionType } from '../services/questions/mathResponse'
import QuestionVisualImage from './QuestionVisualImage.vue'
import QuestionFigures from './QuestionFigures.vue'
import ReadingPassage from './ReadingPassage.vue'
import MathText from './MathText.vue'
import MathAnswerFields from './MathAnswerFields.vue'
import AnswerAssist from './AnswerAssist.vue'
import { useReviewStore } from '../stores/review'

const props = defineProps<{
  question: QuizQuestion
  index: number
  total: number
  value: string | string[] | undefined
  assetUrl?: string
  figureUrls?: Record<string, string>
}>()

const emit = defineEmits<{
  answer: [questionId: string, value: string | string[]]
  busy: [value: boolean]
}>()

const store = useReviewStore()
const assist = ref<InstanceType<typeof AnswerAssist> | null>(null)
const knowledgeTitles = computed(() => store.knowledgePoints.filter((point) => props.question.knowledgeIds?.includes(point.id)).map((point) => point.title))

function insertSuggestion(text: string) {
  const draft = selectedText.value
  const separateWords = props.question.type === 'writing' && /[\p{Script=Latin}\d.,!?;:]$/u.test(draft)
    && /^[\p{Script=Latin}\d]/u.test(text)
  emit('answer', props.question.id, `${draft}${separateWords ? ' ' : ''}${text}`)
}

function onEssayKey(event: KeyboardEvent) {
  if (event.key === 'Tab' && !event.shiftKey && assist.value?.hasSuggestion()) {
    event.preventDefault()
    assist.value.accept()
  } else if (event.key === 'Escape') {
    assist.value?.dismiss()
  }
}

const selectedText = computed(() => (Array.isArray(props.value) ? props.value.join(' ') : props.value ?? ''))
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
const multiple = computed(() => choice.value && /^[A-H]{2,}$/.test(props.question.answer))
const writingLanguage = computed(() => props.question.type === 'writing' ? props.question.answerLanguage : undefined)
const essayLabel = computed(() => {
  if (props.question.type === 'translation') return '输入你的译文'
  if (props.question.type !== 'writing') return '输入你的答案'
  if (writingLanguage.value === 'en') return '用英文写作'
  if (writingLanguage.value === 'zh') return '用中文写作'
  return '输入你的作文'
})

function select(value: string) {
  if (multiple.value) {
    const selected = Array.isArray(props.value) ? [...props.value] : []
    emit('answer', props.question.id, selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value])
    return
  }
  emit('answer', props.question.id, value)
}

function isSelected(value: string) {
  return multiple.value && Array.isArray(props.value) ? props.value.includes(value) : selectedText.value === value
}

function setText(event: Event) {
  emit('answer', props.question.id, (event.target as HTMLTextAreaElement).value)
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
  <article class="quiz-card" :class="{ 'visual-only': visualOnly }" data-allow-scroll="true">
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
    </header>

    <ReadingPassage v-if="question.type === 'reading' && question.passage?.trim()" :passage="question.passage" />
    <div class="question-stem-block">
      <h2 v-if="!inlinePassage" :class="{ 'reading-stem': question.type === 'reading' }">
        <template v-if="question.type === 'code'">{{ question.stem }}</template>
        <MathText v-else :text="displayStem" :infer="Boolean(mathType)" />
      </h2>
      <div v-else class="cloze-answer cloze-passage">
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
      <QuestionFigures :asset-ids="question.figureAssetIds" :asset-urls="figureUrls" />
    </div>

    <QuestionVisualImage
      v-if="question.visual && assetUrl"
      :visual="question.visual"
      :asset-url="assetUrl"
    />
    <p v-if="visualOnly && !assetUrl" class="error-line" role="status">题目截图暂未加载。</p>

    <MathAnswerFields
      v-if="mathType || visualOnly"
      :type="mathType ?? undefined"
      :model-value="value"
      :disabled="store.submitting"
      @update:model-value="emit('answer', question.id, $event)"
      @busy="emit('busy', $event)"
    />

    <template v-else>
      <p v-if="multiple" class="setup-hint">本题为多选题，请选择所有符合的选项。</p>
      <div v-if="choice" class="choice-grid">
        <button
          v-for="option in question.options"
          :key="option.label"
          type="button"
          :class="{ selected: isSelected(option.label) }"
          :aria-pressed="isSelected(option.label)"
          @click="select(option.label)"
        >
          <span>{{ option.label }}</span>
          <MathText :text="option.text" :infer="false" />
        </button>
      </div>

      <div v-else-if="question.type === 'true_false'" class="choice-grid compact">
        <button type="button" :class="{ selected: selectedText === '√' }" @click="select('√')">
          <Check :size="18" /> 正确
        </button>
        <button type="button" :class="{ selected: selectedText === '×' }" @click="select('×')">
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

      <label v-else class="essay-box">
        <span><PenLine :size="16" /> {{ essayLabel }}</span>
        <textarea :value="selectedText" :lang="writingLanguage" :rows="question.type === 'translation' ? 5 : 8" @input="setText" @keydown="onEssayKey" />
      </label>

      <AnswerAssist v-if="assistEligible" ref="assist" :question="question" :value="value" @insert="insertSuggestion" />
    </template>
  </article>
</template>

<style scoped>
.cloze-passage p {
  white-space: pre-wrap;
}

.reading-stem {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
