<script setup lang="ts">
import { hasShortDrawing } from '../services/quiz/answerLayout'
import { materialText, validWorkbench } from '../services/workbench/spec'
import { computed, ref } from 'vue'
import { AlertTriangle, CheckCircle2, Eye, MessageCircleQuestion, PencilLine, RotateCcw, ShieldCheck, Sparkles, XCircle } from 'lucide-vue-next'
import type { GradeStatus, GradedQuestion } from '../types'
import { isReadingWritingQuestionType } from '../services/questions/questionTypes'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../services/questions/visualQuestion'
import { isAnswerUnverified, trustBadgeMeta } from '../services/questions/verificationState'
import { orderedChoice, orderedAnswerText } from '../services/questions/orderedChoice'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { canSelfAssessResult, isScoreIncluded, isUnansweredResult, usesRuleBasedScore } from '../services/grading/grader'
import { canRequestLanguageReview } from '../services/judge/languageReview'
import QuestionVisualImage from './QuestionVisualImage.vue'
import QuestionFigures from './QuestionFigures.vue'
import ReadingPassage from './ReadingPassage.vue'
import ExplanationText from './ExplanationText.vue'
import { canGenerateQuestionExplanation } from '../services/importers/questionExplanation'
import MathText from './MathText.vue'
import MathAnswerView from './MathAnswerView.vue'
import PracticeAnswerView from './workbench/PracticeAnswerView.vue'
import NoteSourceLink from './NoteSourceLink.vue'
import ReviewLearning from './ReviewLearning.vue'
import { buildLearningAttempt } from '../services/learning/trace'
import { localStudy } from '../services/learning/recommendations'
import QuestionReferenceLink from './QuestionReferenceLink.vue'
import CodeRunPanel from './CodeRunPanel.vue'
import CodeReviewPanel from './CodeReviewPanel.vue'
import QuestionTutor from './QuestionTutor.vue'
import QuestionActionMenu from './QuestionActionMenu.vue'
import type { TutorMessage } from '../services/assist/questionTutor'

const props = defineProps<{
  result: GradedQuestion
  index: number
  showAnswer: boolean
  assessmentPending?: boolean
  aiReviewBusy?: boolean
  assetUrl?: string
  figureUrls?: Record<string, string>
  knowledgeTags?: { id: string; title: string }[]
}>()

const emit = defineEmits<{
  selfAssess: [questionId: string, status: 'correct' | 'review' | 'wrong']
  requestAiReview: [questionId: string]
  openKnowledge: [knowledgeId: string]
}>()

const needsBankExplanation = computed(() => ruleBasedScore.value && canGenerateQuestionExplanation(props.result.question))
const canRequestAi = computed(() => {
  if (ruleBasedScore.value) return needsBankExplanation.value
  return canRequestLanguageReview(props.result)
})
const tutorOpen = ref(false)
const learning = computed(() => props.showAnswer && localStudy() && !props.assessmentPending
  ? buildLearningAttempt(props.result) : null)
const tutorMessages = ref<TutorMessage[]>([])
const mergedAssetUrls = computed(() => {
  const visualId = props.result.question.visual?.assetId
  if (visualId && props.assetUrl) {
    return { ...(props.figureUrls ?? {}), [visualId]: props.assetUrl }
  }
  return props.figureUrls
})

const canSelfAssess = computed(() => canSelfAssessResult(props.result))
const unanswered = computed(() => isUnansweredResult(props.result))
const unverifiedAnswer = computed(() => isAnswerUnverified(props.result.question))
const trustBadge = computed(() => trustBadgeMeta(props.result.question))
const type = computed(() => props.result.question.type)
const practiceMaterials = computed(() => {
  const sheet = props.result.question.workbench
  return validWorkbench(sheet) ? materialText(sheet) : ''
})
const sourceOriginLabel = computed(() => {
  const q = props.result.question
  if (q.sourceTag) return q.sourceTag
  if (q.originKind === 'authoritative') return '权威题源'
  if (q.originKind === 'source_variant') return '真题变式'
  if (q.originKind === 'ai_generated') return 'AI 生成'
  return ''
})
const mathType = computed(() => isMathQuestionType(type.value) ? type.value : null)
const visualOnly = computed(() => isVisualOnlyQuestion(props.result.question))
const languageReview = computed(() => props.result.languageReview)
const gradePending = computed(() => props.assessmentPending && props.result.status === 'review' && !languageReview.value)
const ruleBasedScore = computed(() => usesRuleBasedScore(props.result))
const modelReference = computed(() => languageReview.value?.referenceAnswer.trim() ?? '')
const expectedAnswer = computed(() => props.result.expectedAnswer.trim() ? props.result.expectedAnswer : modelReference.value)
const ordered = computed(() => orderedChoice(props.result.question))
const usesModelReference = computed(() => Boolean(modelReference.value && modelReference.value === expectedAnswer.value.trim()
  && !props.result.question.answer.trim() && !props.result.question.blankAnswers?.length))
const alternateReference = computed(() =>
  modelReference.value === expectedAnswer.value.trim() || (ruleBasedScore.value && props.result.question.answer.trim()) ? '' : modelReference.value,
)
const readingEvidence = computed(() => {
  const evidence = props.result.question.readingEvidence?.trim()
  if (type.value === 'reading' && evidence !== props.result.question.explanation?.trim()) return evidence
})
const readingWritingType = computed(() => isReadingWritingQuestionType(type.value))
const referenceLabel = computed(() => {
  const label = type.value === 'translation' ? '译文' : type.value === 'writing' ? '范文' : '答案'
  if (usesModelReference.value) return `AI 参考${label}`
  return label === '答案' ? '标准答案' : `参考${label}`
})
const alternateLabel = computed(() => type.value === 'translation' ? 'AI 建议译文' : type.value === 'writing' ? 'AI 建议范文' : 'AI 建议答案')
const selfAssessmentText = computed(() => {
  if (props.result.question.workbench) return '对照题目材料核对作答并标记掌握情况。AI 静态评阅不会运行代码。'
  if (visualOnly.value) return '可以对照题图和作答，标记实际掌握情况。'
  if (type.value === 'translation') return expectedAnswer.value
    ? '对照参考译文，核对原意、措辞和语法后标记掌握情况。'
    : '对照题干，核对自己的译文是否准确、通顺，再标记掌握情况。'
  if (type.value === 'writing') return '对照范文和评分要点，从内容、结构和语言表达自评。'
  if (type.value === 'reading') return '核对参考答案和文章依据后标记掌握情况。'
  if (type.value === 'calculation') return '核对计算过程、结果和单位后标记掌握情况。'
  if (type.value === 'drawing') return '核对图形、比例和标注后标记掌握情况。'
  if (type.value === 'proof') return '核对论证依据和每一步推理后标记掌握情况。'
  if (readingWritingType.value) return '核对参考答案后标记掌握情况。'
  return '请对照参考答案标记掌握情况。简答题的文本估分可在此修正。'
})
const codeParts = computed(() => {
  const text = props.result.expectedAnswer
  const parts: { code: boolean; text: string }[] = []
  let cursor = 0
  for (const match of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    if (match.index > cursor) parts.push({ code: false, text: text.slice(cursor, match.index).trim() })
    parts.push({ code: true, text: match[1].trimEnd() })
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) parts.push({ code: parts.length === 0, text: text.slice(cursor).trim() })
  return parts.filter((part) => part.text)
})

function answerText(value: string | string[]): string {
  return Array.isArray(value) ? value.join(' / ') : value
}

function statusLabel(status: GradeStatus): string {
  if (unanswered.value) return '未答'
  if (status === 'review' && gradePending.value) return '待判题'
  if (canSelfAssess.value && (mathType.value || readingWritingType.value || visualOnly.value || type.value === 'code' || !props.result.question.answer.trim())) {
    const visualLabels = {
      correct: '已掌握',
      partial: '部分掌握',
      review: '待自评',
      wrong: '未掌握',
    }
    return visualLabels[status]
  }

  const labels = {
    correct: '正确',
    partial: '部分正确',
    review: '待评分',
    wrong: '错误',
  }
  return labels[status]
}

function answerLabels(value: string | string[]): string[] {
  const answer = answerText(value).trim().toUpperCase()
  if (/^[A-H]+$/.test(answer)) return [...answer]
  return answer
    .split(/[、,，/;\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function isUserOption(label: string): boolean {
  if (ordered.value) return false
  return answerLabels(props.result.userAnswer).includes(label.toUpperCase())
}

function isExpectedOption(label: string): boolean {
  if (ordered.value) return false
  return answerLabels(props.result.expectedAnswer).includes(label.toUpperCase())
}
</script>

<template>
  <article class="result-review" :class="[props.result.status, { 'result-review--unanswered': unanswered, 'result-review--practice': practiceMaterials }]">
    <header>
      <span class="mono">{{ props.index + 1 }}</span>
      <strong>{{ statusLabel(props.result.status) }}</strong>
      <span v-if="gradePending" role="status">AI 判题中…</span>
      <span v-else-if="unanswered">{{ isScoreIncluded(props.result) ? '未作答 · 0 分' : '未作答' }}</span>
      <span v-else-if="languageReview">{{ ruleBasedScore ? '规则计分 · AI 点评' : 'AI 评分' }} · {{ Math.round(props.result.score * 100) }} 分</span>
      <span v-else-if="canSelfAssess && !isScoreIncluded(props.result)">自评</span>
      <span v-else>{{ Math.round(props.result.score * 100) }} 分</span>
      <span
        v-if="sourceOriginLabel"
        class="source-origin-pill"
        :class="props.result.question.originKind ? `source-origin-pill--${props.result.question.originKind}` : ''"
        :title="props.result.question.sourceLicense ? `许可协议：${props.result.question.sourceLicense}` : sourceOriginLabel"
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
      <span v-if="unverifiedAnswer" class="trust-reference-note">仅供参考 · 不计入错题本</span>
      <span v-if="props.result.correction" class="trust-badge trust-badge--verified" :title="`原答案：${props.result.correction.previousAnswer || '空'} → 已更正为：${props.result.correction.correctedAnswer}`">
        {{ props.result.correction.scoreProtected ? '答案已更正 · 成绩不扣分' : '答案已更正' }}
      </span>
    </header>

    <ReadingPassage v-if="type === 'reading' && props.result.question.passage?.trim()" :passage="props.result.question.passage" />
    <div class="question-stem-block">
      <h3 :class="{ 'reading-stem': type === 'reading' }">
        <template v-if="props.result.question.dynamicAdapted && props.result.question.workbench">{{ props.result.question.workbench.title }} · {{ props.result.question.workbench.task }}</template>
        <template v-else-if="type === 'code' || props.result.question.workbench">{{ props.result.question.stem }}</template>
        <MathText v-else :text="props.result.question.stem" :infer="Boolean(mathType)" />
      </h3>
      <details v-if="props.result.question.dynamicAdapted" class="dynamic-origin">
        <summary>查看题库原题</summary>
        <p>{{ props.result.question.stem }}</p>
      </details>
      <QuestionFigures :asset-ids="result.question.figureAssetIds" :asset-urls="figureUrls" />
      <details v-if="practiceMaterials">
        <summary>查看原题材料与模板</summary>
        <pre class="code-answer">{{ practiceMaterials }}</pre>
      </details>
    </div>

    <QuestionVisualImage
      v-if="props.result.question.visual && props.assetUrl"
      :visual="props.result.question.visual"
      :asset-url="props.assetUrl"
    />
    <div v-if="canSelfAssess && !gradePending" class="self-assess-panel">
      <p>{{ selfAssessmentText }}</p>
      <div class="self-assess-actions">
        <button type="button" :class="{ active: props.result.status === 'correct' }" :disabled="props.assessmentPending" @click="emit('selfAssess', props.result.question.id, 'correct')">
          <CheckCircle2 :size="15" /> 掌握
        </button>
        <button type="button" :class="{ active: props.result.status === 'review' }" :disabled="props.assessmentPending" @click="emit('selfAssess', props.result.question.id, 'review')">
          <RotateCcw :size="15" /> 待复习
        </button>
        <button type="button" :class="{ active: props.result.status === 'wrong' }" :disabled="props.assessmentPending" @click="emit('selfAssess', props.result.question.id, 'wrong')">
          <XCircle :size="15" /> 未掌握
        </button>
      </div>
    </div>

    <CodeRunPanel v-if="result.codeResult" :result="result.codeResult" />
    <CodeReviewPanel v-if="result.codeReview" :review="result.codeReview" compact />

    <div v-if="!visualOnly && props.showAnswer && props.result.question.options.length && (!readingWritingType || isChoiceQuestion(props.result.question))" class="result-options">
      <span class="result-options__label">选项</span>
      <div class="result-options__grid">
        <div
          v-for="option in props.result.question.options"
          :key="option.label"
          class="result-option"
          :class="{ user: isUserOption(option.label), expected: isExpectedOption(option.label) }"
        >
          <strong>{{ option.label }}</strong>
          <p><MathText :text="option.text" :infer="false" /></p>
          <em v-if="isExpectedOption(option.label)">标准答案</em>
          <em v-else-if="isUserOption(option.label)">你的选项</em>
        </div>
      </div>
    </div>

    <div class="compare-grid">
      <section>
        <span><PencilLine :size="14" /> 你的答案</span>
        <PracticeAnswerView v-if="props.result.question.workbench" :sheet="props.result.question.workbench" :value="props.result.userAnswer" />
        <MathAnswerView v-else-if="mathType || visualOnly || hasShortDrawing(props.result.question, props.result.userAnswer)" :type="mathType ?? undefined" :value="props.result.userAnswer" />
        <pre v-else-if="props.result.question.type === 'code'" class="code-answer ink pixel">{{ answerText(props.result.userAnswer) || '未作答' }}</pre>
        <p v-else-if="ordered">{{ orderedAnswerText(ordered.markers, result.userAnswer) }}</p>
        <p v-else><MathText :text="answerText(props.result.userAnswer) || '未作答'" :infer="false" /></p>
      </section>
      <section>
        <span><Eye :size="14" /> {{ referenceLabel }}</span>
        <template v-if="props.showAnswer && (props.result.question.type === 'code' || props.result.question.workbench) && !visualOnly && codeParts.length">
          <template v-for="(part, partIndex) in codeParts" :key="partIndex"><pre v-if="part.code" class="code-answer ink pixel">{{ part.text }}</pre><p v-else>{{ part.text }}</p></template>
        </template>
        <p v-else-if="props.showAnswer"><MathText :text="expectedAnswer || '未确定参考答案，请自行复核'" :infer="Boolean(mathType)" :math-only="type === 'calculation'" /></p>
        <p v-else class="answer-hidden">答案已隐藏，点击上方「显示答案」后查看。</p>
      </section>
    </div>
    <section v-if="showAnswer && (result.question.explanation || result.question.explanationFigureAssetIds?.length)" class="answer-explanation">
      <strong>{{ result.question.explanationSource === 'ai' ? 'AI 解析' : '解析' }}</strong>
      <ExplanationText :question="result.question" :infer="Boolean(mathType)" />
      <QuestionFigures :asset-ids="result.question.explanationFigureAssetIds" :asset-urls="figureUrls" label="解析图" />
    </section>
    <section v-if="props.showAnswer && readingEvidence" class="answer-explanation"><strong>原文依据</strong><p lang="en">{{ readingEvidence }}</p></section>
    <section v-if="languageReview && (props.showAnswer || mathType)" class="answer-explanation language-review" aria-label="AI 点评">
      <div class="language-review__heading">
        <strong>AI 点评</strong>
        <span v-if="languageReview.model" class="muted small">{{ languageReview.model }}</span>
      </div>
      <p><MathText :text="languageReview.summary" :infer="Boolean(mathType)" /></p>
      <div v-if="props.showAnswer && alternateReference" class="language-review__alternate">
        <strong>{{ alternateLabel }}</strong>
        <p><MathText :text="alternateReference" :infer="Boolean(mathType)" /></p>
      </div>
      <ol v-if="languageReview.issues.length" class="language-review__issues" aria-label="逐处修改建议">
        <li v-for="(issue, issueIndex) in languageReview.issues" :key="issueIndex">
          <dl v-if="issue.original || issue.suggestion">
            <template v-if="issue.original">
              <dt>{{ type === 'translation' ? '原译' : '原答' }}</dt>
              <dd><MathText :text="issue.original" :infer="Boolean(mathType)" /></dd>
            </template>
            <template v-if="issue.suggestion">
              <dt>建议</dt>
              <dd><MathText :text="issue.suggestion" :infer="Boolean(mathType)" /></dd>
            </template>
          </dl>
          <p v-if="issue.reason" class="muted"><MathText :text="issue.reason" :infer="Boolean(mathType)" /></p>
        </li>
      </ol>
    </section>
    <NoteSourceLink v-if="props.showAnswer" :source="props.result.question.noteSource" :question-id="props.result.question.id" />
    <div v-if="props.showAnswer && props.knowledgeTags?.length" class="result-review__knowledge" aria-label="关联知识点">
      <button
        v-for="tag in props.knowledgeTags"
        :key="tag.id"
        type="button"
        class="chip"
        @click="emit('openKnowledge', tag.id)"
      >{{ tag.title }}</button>
    </div>
    <ReviewLearning v-if="learning" :key="JSON.stringify(learning)" :question="result.question" :attempt="learning" />
    <QuestionReferenceLink v-if="props.showAnswer && props.result.question.reference" :source="props.result.question.reference" />
    <p v-if="props.showAnswer && props.result.question.answerSource === 'ai' && !usesModelReference" class="setup-hint">参考答案由 AI 生成</p>
    <footer class="result-review__foot">
      <span v-if="unanswered">未作答（不计入错题本）</span>
      <span v-else-if="!languageReview && !gradePending">{{ props.result.detail }}</span>
      <span v-else />
      <div class="result-review__foot-actions">
        <button
          type="button"
          class="btn-outline btn-sm"
          :class="{ active: tutorOpen }"
          @click="tutorOpen = !tutorOpen"
        >
          <MessageCircleQuestion :size="14" /> {{ tutorOpen ? '收起答疑' : '问 AI 答疑' }}
        </button>
        <button
          v-if="!languageReview && !gradePending && canRequestAi"
          type="button"
          class="btn-ghost btn-sm"
          :disabled="props.assessmentPending || props.aiReviewBusy"
          @click="emit('requestAiReview', props.result.question.id)"
        >
          <Sparkles :size="14" /> {{ props.aiReviewBusy ? (needsBankExplanation ? '生成解析中…' : 'AI 点评中…') : (needsBankExplanation ? '生成解析' : 'AI 点评') }}
        </button>
        <QuestionActionMenu :question="props.result.question" allow-rewrite compact />
      </div>
    </footer>
    <QuestionTutor
      variant="drawer"
      :show-stem-preview="true"
      :question="props.result.question"
      :asset-urls="mergedAssetUrls"
      :user-answer="props.result.userAnswer"
      :expected-answer="expectedAnswer"
      :explanation="props.result.question.explanation"
      :status="props.result.status"
      :reveal-answer="props.showAnswer"
      :open="tutorOpen"
      :messages="tutorMessages"
      @update:open="tutorOpen = $event"
      @update:messages="tutorMessages = $event"
    />
  </article>
</template>

<style scoped>
.result-review--practice .code-answer { white-space: pre-wrap; overflow-wrap: anywhere; }
.language-review { overflow-wrap: anywhere; }
.language-review__heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 14px; margin-bottom: 4px; }
.language-review :is(.language-review__heading, .language-review__alternate) strong { font-size: 14px; font-weight: 600; }
.language-review__alternate { margin-top: 12px; }
.language-review__issues { margin: 14px 0 0; padding: 0; border-top: 1px solid var(--line); list-style: none; }
.language-review__issues li { padding: 12px 0; border-bottom: 1px solid var(--line); }
.language-review__issues dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 18px; margin: 0; }
.language-review__issues dt { color: var(--faint); font-size: 14px; line-height: 1.8; }
.language-review__issues dd { margin: 0; line-height: 1.7; white-space: pre-wrap; }
.language-review__issues p { font-size: 14px; }
.result-review__foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0 28px; margin-top: 14px; color: var(--muted); font-size: 14px; }
.result-review__foot-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0 22px; }
.result-review__foot-actions > button > svg { display: none; }
</style>
