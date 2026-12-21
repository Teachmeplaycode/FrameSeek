<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { getActivePinia } from 'pinia'
import { Check, MoreHorizontal, PencilLine, RotateCcw, Sparkles, X } from 'lucide-vue-next'
import type { ParsedQuestion } from '../types'
import { useReviewStore } from '../stores/review'
import { publicStudyMode } from '../services/studyIdentity'

const props = withDefaults(defineProps<{
  question: ParsedQuestion
  allowRewrite?: boolean
  allowVariant?: boolean
  compact?: boolean
}>(), {
  allowRewrite: false,
  allowVariant: false,
  compact: false,
})

const emit = defineEmits<{
  corrected: [question: ParsedQuestion]
  variant: [question: ParsedQuestion]
}>()

const store = getActivePinia() ? useReviewStore() : null
const menuOpen = ref(false)
const editing = ref(false)
const saving = ref(false)
const draftAnswer = ref('')
const draftExplanation = ref('')
const feedback = ref('')
const errorText = ref('')

const canCorrect = computed(() => Boolean(store?.currentSet && !props.question.archived))
const canRewrite = computed(() => Boolean(props.allowRewrite && !publicStudyMode() && !props.question.archived && store?.currentSet))
const canVariant = computed(() => Boolean(props.allowVariant && !props.question.archived && store?.currentSet))

watch(() => props.question.id, () => {
  menuOpen.value = false
  editing.value = false
  feedback.value = ''
  errorText.value = ''
})

function toggleMenu() {
  menuOpen.value = !menuOpen.value
  if (!menuOpen.value) {
    editing.value = false
    errorText.value = ''
  }
}

function startCorrect() {
  draftAnswer.value = props.question.answer || ''
  draftExplanation.value = props.question.explanation || ''
  errorText.value = ''
  feedback.value = ''
  editing.value = true
}

async function saveCorrection() {
  if (saving.value || !store) return
  if (!draftAnswer.value.trim()) {
    errorText.value = '参考答案不能为空'
    return
  }
  saving.value = true
  errorText.value = ''
  try {
    const updated = await store.correctQuestionAnswer(
      props.question.id,
      draftAnswer.value.trim(),
      draftExplanation.value,
    )
    editing.value = false
    menuOpen.value = false
    feedback.value = '已更正参考答案，已按「成绩只升不降」重判'
    emit('corrected', updated)
  } catch (cause) {
    errorText.value = cause instanceof Error ? cause.message : '更正失败，请重试'
  } finally {
    saving.value = false
  }
}

function requestRewrite() {
  const set = store?.currentSet
  if (!set || publicStudyMode()) return
  const idx = set.questions.findIndex((q) => q.id === props.question.id)
  const label = idx >= 0 ? `第 ${idx + 1} 题` : '这道题'
  const instruction = `请只重写${label}（保留其余题目），修正题干或答案中的问题并给出清晰解析。`
  if (window.parent !== window) {
    window.parent.postMessage({
      channel: 'frameseek-study',
      type: 'request-practice',
      instruction,
      setId: set.id,
      questionCount: set.questions.length,
      autoSubmit: false,
    }, window.location.origin)
  }
  menuOpen.value = false
}

function triggerVariant() {
  menuOpen.value = false
  emit('variant', props.question)
}
</script>

<template>
  <div class="question-action-menu" :class="{ 'question-action-menu--compact': compact }">
    <button
      type="button"
      class="question-action-trigger"
      :aria-expanded="menuOpen"
      aria-haspopup="menu"
      aria-label="题目操作"
      title="纠错或重出"
      @click.stop="toggleMenu"
    >
      <MoreHorizontal :size="15" aria-hidden="true" />
    </button>

    <span v-if="feedback" class="question-action-feedback" role="status">{{ feedback }}</span>

    <div v-if="menuOpen" class="question-action-popover card" role="menu" @click.stop>
      <template v-if="!editing">
        <button v-if="canCorrect" type="button" role="menuitem" class="question-action-item" @click="startCorrect">
          <PencilLine :size="14" aria-hidden="true" /> 更正参考答案
        </button>
        <button v-if="canRewrite" type="button" role="menuitem" class="question-action-item" @click="requestRewrite">
          <Sparkles :size="14" aria-hidden="true" /> 请求 AI 重写此题
        </button>
        <button v-if="canVariant" type="button" role="menuitem" class="question-action-item" @click="triggerVariant">
          <RotateCcw :size="14" aria-hidden="true" /> 练一道变式题
        </button>
        <button type="button" class="question-action-item muted" @click="menuOpen = false">
          <X :size="14" aria-hidden="true" /> 关闭
        </button>
      </template>

      <form v-else class="question-action-form" @submit.prevent="saveCorrection">
        <label class="question-action-field">
          <span>更正参考答案</span>
          <input
            v-model="draftAnswer"
            type="text"
            aria-label="更正参考答案"
            placeholder="输入新的参考答案"
            :disabled="saving"
          />
        </label>
        <label class="question-action-field">
          <span>补充解析（可选）</span>
          <textarea
            v-model="draftExplanation"
            rows="2"
            aria-label="补充解析"
            placeholder="简述更正依据或思路"
            :disabled="saving"
          />
        </label>
        <p v-if="errorText" class="question-action-error" role="alert">{{ errorText }}</p>
        <div class="question-action-form__actions">
          <button type="button" class="btn-ghost btn-sm" :disabled="saving" @click="editing = false">取消</button>
          <button type="submit" class="btn-dark btn-sm" :disabled="saving">
            <Check :size="13" aria-hidden="true" /> {{ saving ? '保存中…' : '保存并重判' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
.question-action-menu {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.question-action-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.question-action-trigger:hover {
  background: var(--soft, rgba(24, 24, 27, 0.05));
}

.question-action-feedback {
  font-size: 12px;
  color: var(--muted);
}

.question-action-popover {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 30;
  min-width: 220px;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.14);
}

.question-action-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.question-action-item:hover {
  background: var(--soft, rgba(24, 24, 27, 0.06));
}

.question-action-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 6px;
  min-width: 240px;
}

.question-action-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}

.question-action-field input,
.question-action-field textarea {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  font: inherit;
  background: var(--surface, #fff);
  color: inherit;
}

.question-action-error {
  margin: 0;
  font-size: 12px;
  color: var(--danger, #c62828);
}

.question-action-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}
</style>
