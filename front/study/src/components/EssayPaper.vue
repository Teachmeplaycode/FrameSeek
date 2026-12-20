<script setup lang="ts">
import { computed } from 'vue'
import { PenLine } from 'lucide-vue-next'
import AnswerTextEditor from './AnswerTextEditor.vue'

const props = withDefaults(defineProps<{
  modelValue: string
  language?: 'zh' | 'en'
  stem: string
  disabled?: boolean
  shortcutHint?: string
}>(), {
  disabled: false,
  shortcutHint: '',
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  submit: []
}>()

const LIMIT = 12000
const LANGUAGE_HINTS = { zh: '用中文写作', en: '用英文写作' } as const
const REQUIREMENT_PATTERNS = [
  /(?:不超过|不多于|最多|不少于|不低于|至少|最少|不得少于|不能少于)\s*\d+\s*(?:字|词)/gu,
  /\d+\s*(?:字|词)\s*(?:左右|以上|以内|以下)/gu,
  /\d+\s*[-~～—–至到]\s*\d+\s*(?:字|词)/gu,
  /\d+\s*(?:字|词)/gu,
  /(?:at least|at most|no (?:fewer|less|more) than|not less than|(?:minimum|maximum)(?: of)?)\s+\d+\s+words?/giu,
  /\d+\s*(?:[-–—~]|to)\s+\d+\s+words?/giu,
  /(?:about|around|approximately|roughly)\s+\d+\s+words?/giu,
  /\d+\s+words?\s+(?:or (?:more|less|fewer)|minimum|maximum)/giu,
  /\b(?:write|compose|produce)\b[^.\n]{0,40}?\d+\s+words?/giu,
  /\bessay\b[^.\n]{0,40}?\d+\s+words?/giu,
]

const language = computed(() => props.language)
const paperLanguage = computed<'zh' | 'en'>(() => props.language ?? 'zh')
const writingHint = computed(() => language.value ? LANGUAGE_HINTS[language.value] : '输入你的作文')
const text = computed(() => props.modelValue ?? '')
const charCount = computed(() => Array.from(text.value).length)
const chineseCount = computed(() => Array.from(text.value).filter((char) => /[\p{L}\p{N}]/u.test(char)).length)
const wordCount = computed(() => text.value.match(/[\p{Script=Latin}\p{N}]+(?:['’\-][\p{Script=Latin}\p{N}]+)*/gu)?.length ?? 0)
const countText = computed(() => paperLanguage.value === 'en'
  ? `英文单词 ${wordCount.value} 词`
  : `中文有效字数 ${chineseCount.value} 字`)
const requirement = computed(() => findRequirement(props.stem))
const overLimit = computed(() => charCount.value > LIMIT)

function findRequirement(stem: string): string {
  let best: { index: number; text: string } | undefined
  for (const pattern of REQUIREMENT_PATTERNS) {
    for (const match of stem.matchAll(pattern)) {
      const index = match.index ?? 0
      const value = match[0].replace(/\s+/g, ' ').trim()
      if (!best || index < best.index || (index === best.index && value.length > best.text.length)) {
        best = { index, text: value }
      }
    }
  }
  return best?.text ?? ''
}
</script>

<template>
  <label class="essay-box" :class="`essay-box--${paperLanguage}`">
    <span class="essay-box__title">
      <PenLine :size="16" aria-hidden="true" />
      {{ writingHint }}
    </span>
    <span class="essay-box__meta">
      <span class="essay-box__count">{{ countText }}</span>
      <span v-if="requirement" class="essay-box__requirement">题干要求：{{ requirement }}</span>
    </span>
    <AnswerTextEditor
      :model-value="text"
      :aria-label="writingHint"
      :lang="language"
      :disabled="disabled"
      :rows="8"
      :placeholder="paperLanguage === 'en' ? 'Start writing your response…' : '在这里开始写作…'"
      count-mode="none"
      :shortcut-hint="shortcutHint"
      ruled
      show-tools
      show-expand
      hide-title
      @update:model-value="emit('update:modelValue', $event)"
      @submit="emit('submit')"
    />
    <span v-if="overLimit" class="essay-box__limit" role="alert">
      当前 {{ charCount }} 字符，超过 12000 字符送评上限，请精简后再交卷。草稿会完整保留。
    </span>
  </label>
</template>

<style scoped>
.essay-box {
  display: grid;
  gap: 8px;
  width: 100%;
  min-width: 0;
  color: var(--ink);
}

.essay-box__title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--faint);
  font-size: 12px;
  font-weight: 700;
}

.essay-box__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 14px;
  min-height: 1.4em;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}

.essay-box__count {
  font-variant-numeric: tabular-nums;
}

.essay-box__requirement {
  color: var(--ink-soft);
}

.essay-box__limit {
  padding: 7px 10px;
  border-radius: var(--radius-sm, 7px);
  background: color-mix(in srgb, var(--alert, #e5482a) 12%, transparent);
  color: var(--alert, #e5482a);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.45;
}
</style>
