<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Check, Combine, EyeOff, Loader2, Pencil, Plus, RefreshCw, RotateCcw, Scissors, Sparkles, Trash2 } from 'lucide-vue-next'
import type { ParsedQuestion, QuestionOption } from '../types'
import { isChoiceQuestion, isVisualOnlyQuestion, visualQuestionTypeLabel } from '../services/questions/visualQuestion'
import { inspectBlankAnswer } from '../services/questions/blankAnswers'
import { canConfirmQuestionAnswer, canConfirmSuggestedAnswer } from '../services/questions/questionTypes'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { hasPendingWordMath } from '../services/questions/formulaValidation'
import { hasRichMarkdownBlocks } from '../services/questions/richTextBlocks'
import { hasStudyMath } from '../services/questions/mathText'
import { materialText, supportsWorkbench } from '../services/workbench/spec'
import MathText from './MathText.vue'
import QuestionVisualImage from './QuestionVisualImage.vue'
import QuestionFigures from './QuestionFigures.vue'
import QuestionReferenceLink from './QuestionReferenceLink.vue'
import { isCodeReferenceOnly } from '../services/questions/codeStatement'
import CodeStatementRepair from './CodeStatementRepair.vue'
import CodeTestEditor from './CodeTestEditor.vue'
import StudyFilter from './StudyFilter.vue'
import { answerLanguageOptions, imageQuestionTypeOptions, questionTypeOptions } from './studyOptions'

const props = defineProps<{
  question: ParsedQuestion
  index: number
  canMergeNext: boolean
  selected?: boolean
  assetUrl?: string
  figureUrls?: Record<string, string>
  passageMissing?: boolean
  ocrBlock?: string
  aiExplaining?: boolean
  hideRegenerate?: boolean
  /** On a phone: long options wrap, and the button that lets a scanned question in is the solid one. */
  phone?: boolean
}>()

const emit = defineEmits<{
  patch: [id: string, patch: Partial<ParsedQuestion>]
  confirmOcr: [id: string]
  confirmAnswer: [id: string, useSuggestion?: boolean]
  option: [id: string, optionIndex: number, patch: Partial<QuestionOption>]
  addOption: [id: string]
  removeOption: [id: string, optionIndex: number]
  split: [id: string]
  mergeNext: [id: string]
  ignore: [id: string, ignored: boolean]
  aiExplain: []
  aiRegenerate: [autoSubmit?: boolean]
}>()

const referenceOnly = computed(() => isCodeReferenceOnly(props.question))
// What the line above the button for a scanned question says anyway is not said twice.
const notes = computed(() => props.question.ocrReviewState === 'needs_review'
  ? props.question.warnings.filter(item => !/^请对照原页核对识别/.test(item)) : props.question.warnings)
const optionRows = (text: string) => Math.max(1, Math.ceil([...text].reduce((sum, char) => sum + (char > '\u2e7f' ? 2 : 1), 0) / 28))
// A partial edit to an existing statement must not unmount the focused editor.
const showRecovery = ref(referenceOnly.value)
watch(() => props.question, q => { showRecovery.value = isCodeReferenceOnly(q) })
const pendingWordMath = computed(() => hasPendingWordMath(props.question))
const verificationStatus = computed(() => props.question.verification?.status)
const originKind = computed(() => props.question.originKind || (props.question.sourceTag && !['手动补录题面', '本地原文'].includes(props.question.sourceTag) ? 'authoritative' : undefined))
const sourceOriginLabel = computed(() => {
  if (props.question.sourceTag) return props.question.sourceTag
  if (props.question.originKind === 'authoritative') return '权威题源'
  if (props.question.originKind === 'source_variant') return '真题变式'
  if (props.question.originKind === 'ai_generated') return 'AI 生成'
  return ''
})
const verificationBadgeLabel = computed(() => {
  if (verificationStatus.value === 'verified') return '已验证'
  if (verificationStatus.value === 'auto_fixed') return '已自动修正'
  if (verificationStatus.value === 'needs_review') return '待确认'
  return ''
})
const verificationTooltip = computed(() => {
  const v = props.question.verification
  if (!v) return ''
  const parts: string[] = []
  if (v.blindSolved) parts.push(v.blindMatch === false ? '盲解存在分歧' : '独立盲解通过')
  if (v.mathChecked) parts.push(v.mathOk ? 'SymPy 公式验算通过' : 'SymPy 验算异常')
  if (v.codeChecked) parts.push(v.codeOk ? '沙箱用例全部通过' : '沙箱用例未通过')
  if (v.groundingChecked) parts.push(v.groundingOk ? '素材溯源一致' : '素材溯源异常')
  if (v.repaired && v.initialIssues?.length) parts.push(`已自动修正：${v.initialIssues.join('；')}`)
  return parts.join(' · ')
})

const visualOnly = computed(() => isVisualOnlyQuestion(props.question))
const hasQuestionCrop = computed(() => props.question.visual && !props.question.visual.structured && props.question.visual.source !== 'synthetic_text')
const allowsOptions = computed(() => ['choice', 'reading', 'passage_cloze'].includes(props.question.type))
const allowsAliases = computed(() => ['vocabulary', 'passage_cloze', 'translation'].includes(props.question.type) && !isChoiceQuestion(props.question))
const blankCountBadge = computed(() => {
  const blank = inspectBlankAnswer(props.question)
  return blank ? `${blank.inputCount} 空` : ''
})
const aliases = computed(() => props.question.blankAnswers?.map((group) => group.join(' | ')).join('\n') ?? '')
const explanationLabel = computed(() => isMathQuestionType(props.question.type) ? '解析与评分要点' : '解析')
const isMathQuestion = computed(() => isMathQuestionType(props.question.type))
function needsPreview(text: string | undefined, mathOnly = false): boolean {
  return Boolean(text && (hasRichMarkdownBlocks(text) || hasStudyMath(text, mathOnly, isMathQuestion.value)))
}

const showStemPreview = computed(() => needsPreview(props.question.stem))
const showAnswerPreview = computed(() => needsPreview(props.question.answer, props.question.type === 'calculation'))
const showExplanationPreview = computed(() => needsPreview(props.question.explanation))

const editing = ref(false)
const hasPreview = computed(() =>
  showStemPreview.value
  || showAnswerPreview.value
  || showExplanationPreview.value
  || props.question.options.some((option) => needsPreview(option.text)),
)
const renderedMode = computed(() => hasPreview.value && !editing.value)

function patchText(field: 'stem' | 'passage' | 'answer' | 'explanation', event: Event) {
  const value = (event.target as HTMLTextAreaElement).value
  const patch: Partial<ParsedQuestion> = { [field]: value }
  if (field === 'answer' && allowsAliases.value) patch.blankAnswers = props.question.blankAnswers
  if (field === 'explanation') patch.explanationSource = undefined
  emit('patch', props.question.id, patch)
}

function patchEnabled(event: Event) {
  emit('patch', props.question.id, { enabled: (event.target as HTMLInputElement).checked })
}

function patchAliases(event: Event) {
  const value = (event.target as HTMLTextAreaElement).value
  const rows = props.question.type === 'passage_cloze' ? value.split('\n') : [value.replaceAll('\n', '|')]
  const blankAnswers = value.trim() ? rows.map((line) => line.split('|').map((answer) => answer.trim()).filter(Boolean)) : undefined
  emit('patch', props.question.id, { blankAnswers })
}

function patchOption(optionIndex: number, field: keyof QuestionOption, event: Event) {
  emit('option', props.question.id, optionIndex, { [field]: (event.target as HTMLInputElement).value })
}
</script>

<template>
  <article class="question-editor" :class="{ disabled: !question.enabled, selected, ignored: question.ignored, 'visual-only': visualOnly }">
    <header>
      <label v-if="!visualOnly" class="switch">
        <input type="checkbox" :checked="question.enabled" @change="patchEnabled" />
        <span>{{ index + 1 }}</span>
      </label>
      <span v-else class="mono visual-index">{{ index + 1 }}</span>

      <div class="editor-meta">
        <span v-if="question.sourceSection && question.sourceSection !== visualQuestionTypeLabel(question)" class="muted">原文：{{ question.sourceSection }}</span>
        <span v-if="blankCountBadge" class="muted" aria-label="填空数量">已识别 {{ blankCountBadge }}</span>
        <span v-if="question.visual" class="page-meta">第 {{ question.visual.pageNumber }} 页</span>
        <span v-if="question.visual?.engine" class="engine-meta">{{ question.visual.engine }}</span>
        <span v-if="referenceOnly" class="verification-badge verification-badge--needs_review">题面待补齐</span>
        <span v-else-if="pendingWordMath" class="verification-badge verification-badge--needs_review">公式待核对</span>
        <span v-else class="confidence">{{ Math.round(question.confidence * 100) }}%</span>
        <span
          v-if="sourceOriginLabel && !referenceOnly"
          class="source-origin-badge"
          :class="originKind ? `source-origin-badge--${originKind}` : ''"
          :title="question.sourceLicense ? `许可协议：${question.sourceLicense}` : sourceOriginLabel"
        >{{ sourceOriginLabel }}</span>
        <span
          v-if="verificationBadgeLabel && !pendingWordMath && !referenceOnly"
          class="verification-badge"
          :class="`verification-badge--${verificationStatus}`"
          :title="verificationTooltip"
        >{{ verificationBadgeLabel }}</span>
        <span v-if="question.ocrReviewState === 'needs_review'" class="warning">需确认</span>
        <span v-if="question.ignored" class="warning">已忽略</span>
        <span v-if="question.warnings.length && visualOnly && !verificationStatus && !referenceOnly" class="warning">{{ question.warnings[0] }}</span>
      </div>

      <StudyFilter compact label="题型" :model-value="visualOnly ? 'short' : question.type"
        :options="hasQuestionCrop ? imageQuestionTypeOptions : questionTypeOptions" @update:model-value="type => emit('patch', question.id, { type })" />
    </header>

    <div v-if="notes.length && !visualOnly && !referenceOnly" class="verification-callout" role="note" aria-label="题目校验提示">
      <div class="verification-callout__body">
        <strong>{{ verificationStatus === 'needs_review' && !hideRegenerate ? '自动复核发现以下疑点，建议确认或重出：' : '校验提示：' }}</strong>
        <ul class="verification-callout__list">
          <li v-for="(item, warnIdx) in notes" :key="`${question.id}-warn-${warnIdx}`">{{ item }}</li>
        </ul>
      </div>
      <button v-if="!hideRegenerate" type="button" class="mini-command verification-callout__action" @click="emit('aiRegenerate', true)">
        <RefreshCw :size="13" /> 一键重出此题
      </button>
    </div>
    <div v-else-if="!referenceOnly && verificationStatus === 'auto_fixed' && question.verification?.initialIssues?.length && !visualOnly" class="verification-autofix-note">
      <span>初检发现并已自动修正：{{ question.verification.initialIssues.join('；') }}</span>
    </div>

    <div v-if="question.suggestedType" class="type-review-note">
      <small class="warning">AI 复核建议：{{ visualQuestionTypeLabel({ type: question.suggestedType }) }}</small>
      <button type="button" class="mini-command" @click="emit('patch', question.id, { suggestedType: undefined })">保留当前题型</button>
    </div>

    <QuestionVisualImage
      v-if="question.visual && assetUrl"
      :visual="question.visual"
      :asset-url="assetUrl"
    />
    <div v-if="question.ocrReviewState === 'needs_review' && !question.ignored" class="type-review-note">
      <small class="warning">{{ ocrBlock || '请核对题框内的条件和配图，并确保没有露出答案。确认前不加入练习。' }}</small>
      <button type="button" :class="phone ? 'btn-dark' : 'mini-command'" :disabled="!assetUrl || Boolean(ocrBlock)" @click="emit('confirmOcr', question.id)">确认题框</button>
    </div>
    <QuestionFigures v-if="visualOnly" :asset-ids="question.figureAssetIds" :asset-urls="figureUrls" />
    <p v-if="visualOnly" class="visual-editor-note">
      可按题图作答，也可以选择计算题、作图题或证明题。
    </p>
    <QuestionFigures v-if="visualOnly" :asset-ids="question.explanationFigureAssetIds" :asset-urls="figureUrls" label="解析图" />

    <CodeStatementRepair v-else-if="referenceOnly && showRecovery" :question="question" />
    <template v-else>
      <p v-if="passageMissing" class="warning">阅读原文缺失或过短，暂不进入练习。补全英文原文或改正题型后即可练习。</p>
      <label v-if="question.type === 'reading'" class="field">
        <span>阅读原文</span>
        <textarea :value="question.passage || ''" :rows="question.passage ? 6 : 3" lang="en" @input="patchText('passage', $event)" />
      </label>
      <div class="question-stem-block">
        <div v-if="renderedMode" class="field">
          <span>题干</span>
          <div class="math-field-rendered" aria-label="题干公式视图">
            <MathText :text="question.stem" :infer="isMathQuestion" />
          </div>
        </div>
        <template v-else>
          <label class="field">
            <span>题干</span>
            <textarea :value="question.stem" rows="2" @input="patchText('stem', $event)" />
          </label>
          <div v-if="showStemPreview" class="math-field-preview" aria-label="题干公式预览">
            <MathText :text="question.stem" :infer="isMathQuestion" />
          </div>
        </template>
        <details v-if="question.workbench && supportsWorkbench(question)" class="question-materials">
          <summary>随题材料 · {{ question.workbench.title }}</summary>
          <pre>{{ materialText(question.workbench) }}</pre>
        </details>
        <QuestionFigures :asset-ids="question.figureAssetIds" :asset-urls="figureUrls" />
      </div>
      <div v-if="question.type === 'writing'" class="field">
        <span>作答语言</span>
        <StudyFilter label="作答语言" :model-value="question.answerLanguage || ''" :options="answerLanguageOptions"
          @update:model-value="value => emit('patch', question.id, { answerLanguage: value || undefined })" />
      </div>

      <div v-if="allowsOptions || (question.suggestedType && question.options.length)" class="option-list">
        <template v-if="renderedMode">
          <div v-for="(option, optionIndex) in question.options" :key="`${question.id}-${optionIndex}`" class="math-option-rendered">
            <strong>{{ option.label || optionIndex + 1 }}.</strong>
            <MathText :text="option.text" :infer="isMathQuestion" />
          </div>
        </template>
        <template v-else>
          <div v-for="(option, optionIndex) in question.options" :key="`${question.id}-${optionIndex}`" class="option-item">
            <label>
              <input
                class="option-label"
                :aria-label="`选项 ${optionIndex + 1} 标号`"
                :value="option.label"
                maxlength="2"
                @input="patchOption(optionIndex, 'label', $event)"
              />
              <textarea v-if="phone" class="option-text" :aria-label="`选项 ${optionIndex + 1} 内容`" :rows="optionRows(option.text)" :value="option.text" @input="patchOption(optionIndex, 'text', $event)" @keydown.enter.prevent />
              <input v-else :aria-label="`选项 ${optionIndex + 1} 内容`" :value="option.text" @input="patchOption(optionIndex, 'text', $event)" />
              <button type="button" title="删除选项" @click="emit('removeOption', question.id, optionIndex)">
                <Trash2 :size="15" />
              </button>
            </label>
            <div v-if="needsPreview(option.text)" class="math-field-preview math-field-preview--option" :aria-label="`选项 ${option.label || optionIndex + 1} 公式预览`">
              <MathText :text="option.text" :infer="isMathQuestion" />
            </div>
          </div>
          <button v-if="allowsOptions" type="button" class="mini-command" @click="emit('addOption', question.id)">
            <Plus :size="14" /> 添加选项
          </button>
        </template>
      </div>

      <div class="field">
        <label :for="`standard-answer-${question.id}`">标准答案</label>
        <div v-if="renderedMode" class="math-field-rendered" aria-label="标准答案公式视图">
          <MathText :text="question.answer || '（暂无）'" :infer="isMathQuestion" :math-only="question.type === 'calculation'" />
        </div>
        <template v-else>
          <textarea :id="`standard-answer-${question.id}`" :value="question.answer" rows="3" @input="patchText('answer', $event)" />
          <div v-if="showAnswerPreview" class="math-field-preview" aria-label="标准答案公式预览">
            <MathText :text="question.answer" :infer="isMathQuestion" :math-only="question.type === 'calculation'" />
          </div>
        </template>
      </div>
      <template v-if="question.answerNeedsReview || question.optionNeedsReview">
        <div v-if="question.suggestedOptions?.length">
          <strong>AI 建议选项</strong>
          <ul aria-label="AI 建议选项">
            <li v-for="option in question.suggestedOptions" :key="option.label">{{ option.label }}. <MathText :text="option.text" :infer="isMathQuestion" /></li>
          </ul>
        </div>
        <div v-if="question.suggestedAnswer || question.answerRepairNote" class="type-review-note">
          <strong v-if="question.suggestedAnswer">AI 建议答案：<MathText :text="question.suggestedAnswer" :infer="isMathQuestion" :math-only="question.type === 'calculation'" /></strong>
          <div v-if="question.answerRepairNote"><span class="muted">AI 解析</span><p class="pending-answer-explanation"><MathText :text="question.answerRepairNote" :infer="isMathQuestion" /></p></div>
          <button v-if="question.suggestedAnswer && (!question.answer.trim() || question.type === 'blank')" type="button" class="mini-command" :disabled="!canConfirmSuggestedAnswer(question)" @click="emit('confirmAnswer', question.id, true)">确认 AI 建议</button>
        </div>
        <div class="type-review-note">
          <small class="warning">{{ question.optionNeedsReview
            ? '核对选项和答案后确认，这道题才能进入练习。'
            : '填写或确认答案后，这道题才能进入练习。' }}</small>
          <button type="button" class="mini-command" :disabled="!canConfirmQuestionAnswer(question)" @click="emit('confirmAnswer', question.id)">确认答案</button>
        </div>
      </template>
      <label v-if="allowsAliases" class="field">
        <span>可接受答案</span>
        <textarea :value="aliases" rows="2" @change="patchAliases" />
        <small class="muted">{{ question.type === 'passage_cloze' ? '每行对应一个空，备选答案用 | 分隔。' : '多个等价答案用 | 分隔。' }}</small>
      </label>
      <div class="question-explanation-block">
        <div class="field">
          <label :for="`explanation-${question.id}`">
            <span>{{ explanationLabel }}</span>
            <small v-if="question.explanationSource === 'ai'"> · AI 生成</small>
            <small v-else-if="question.explanationEdited && question.explanation?.trim()"> · 手动编辑</small>
            <small v-else-if="question.explanation?.trim() && question.answerSource === 'source'"> · 原文</small>
            <small v-else-if="question.answerSource === 'ai'"> · AI 生成答案</small>
            <small v-if="question.explanationTask?.status !== 'complete' && question.explanationTask?.reason"> · {{ question.explanationTask.reason }}</small>
          </label>
          <details v-if="question.originalExplanation">
            <summary>查看原有解析</summary>
            <MathText :text="question.originalExplanation" :infer="isMathQuestion" />
          </details>
          <div v-if="renderedMode" class="math-field-rendered" aria-label="解析公式视图">
            <MathText :text="question.explanation || '（暂无）'" :infer="isMathQuestion" />
          </div>
          <template v-else>
            <textarea :id="`explanation-${question.id}`" :aria-label="explanationLabel" :value="question.explanation || ''" :rows="Math.min(8, Math.max(2, question.explanation?.split('\n').length || 0))" @input="patchText('explanation', $event)" />
            <div v-if="showExplanationPreview" class="math-field-preview" aria-label="解析公式预览">
              <MathText :text="question.explanation || ''" :infer="isMathQuestion" />
            </div>
          </template>
        </div>
        <QuestionFigures :asset-ids="question.explanationFigureAssetIds" :asset-urls="figureUrls" label="解析图" />
      </div>
      <QuestionReferenceLink v-if="question.reference" :source="question.reference" />
      <CodeTestEditor v-if="question.type === 'code'" :question="question" @update="emit('patch', question.id, { programming: $event })" />
    </template>

    <footer>
      <template v-if="!visualOnly && !referenceOnly">
        <button type="button" class="mini-command" :disabled="aiExplaining" @click="emit('aiExplain')">
          <Loader2 v-if="aiExplaining" :size="14" class="spin" />
          <Sparkles v-else :size="14" />
          {{ aiExplaining ? '生成解析中…' : 'AI 补解析' }}
        </button>
        <button v-if="!hideRegenerate" type="button" class="mini-command" @click="emit('aiRegenerate', false)">
          <RefreshCw :size="14" /> 让 AI 重出
        </button>
        <button type="button" class="mini-command" @click="emit('split', question.id)">
          <Scissors :size="14" /> 按空行拆分答案
        </button>
        <button type="button" class="mini-command" :disabled="!canMergeNext" @click="emit('mergeNext', question.id)">
          <Combine :size="14" /> 合并下一题
        </button>
      </template>
      <button type="button" class="mini-command" @click="emit('ignore', question.id, !question.ignored)">
        <RotateCcw v-if="question.ignored" :size="14" />
        <EyeOff v-else :size="14" />
        {{ question.ignored ? '恢复题目' : '忽略题目' }}
      </button>
      <button v-if="!visualOnly && hasPreview" type="button" class="mini-command editor-toggle-btn" @click="editing = !editing">
        <Check v-if="editing" :size="14" />
        <Pencil v-else :size="14" />
        {{ editing ? '完成编辑' : '编辑' }}
      </button>
    </footer>
  </article>
</template>

<style scoped>
.question-materials { min-width: 0; margin-block: 14px; font-size: 14px; }
.question-materials summary { overflow-wrap: anywhere; }
.question-materials pre { padding: 12px 0; border-block: 1px solid var(--line); white-space: pre-wrap; overflow-wrap: anywhere; }
.pending-answer-explanation { margin-top: 4px; white-space: pre-wrap; }
.option-item { display: grid; }
.option-text.option-text { min-height: 0; padding: 9px 0; field-sizing: content; line-height: 24px; resize: none; }
.type-review-note > .btn-dark { flex: 1 0 100%; margin-top: 6px; }
.math-field-rendered { padding: 8px 0; font-size: 16px; line-height: 1.75; }
.math-option-rendered { display: flex; align-items: baseline; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--line); }
.math-option-rendered strong { font-weight: 600; }
.math-field-preview { margin-top: 6px; padding-left: 14px; border-left: 1px solid var(--line-strong); line-height: 1.7; }
.math-field-preview--option { margin: 6px 0 8px 40px; }
.math-field-preview__tag { color: var(--faint); font-size: 12px; }
.verification-badge--verified, .verification-badge--auto_fixed { color: var(--muted); }
.verification-badge--needs_review { color: var(--amber); }
.source-origin-badge--authoritative { color: var(--ink); }
.question-editor > header :deep(.study-filter--compact) {
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--paper);
  color: var(--ink);
  font-size: 13px;
}
.question-editor > header :deep(.study-filter--compact):not(:disabled):hover { border-color: var(--ink); background: var(--wash); }
.verification-callout {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 18px;
  margin: 12px 0;
  padding: 10px 14px;
  border: 1px solid color-mix(in srgb, var(--amber) 32%, var(--line));
  border-left: 3px solid var(--amber);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--amber) 7%, var(--paper));
  font-size: 13.5px;
}
.verification-callout__body { flex: 1 1 240px; min-width: 0; }
.verification-callout__body strong { font-weight: 600; color: var(--ink); }
.verification-callout__list { margin: 4px 0 0; padding-left: 18px; color: var(--muted); }
.verification-callout__action {
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--float);
  color: var(--ink);
  font-size: 12.5px;
  text-decoration: none;
}
.verification-callout__action:not(:disabled):hover { border-color: var(--ink); background: var(--wash); }
.verification-autofix-note { margin: 10px 0; color: var(--muted); font-size: 13px; }
</style>
