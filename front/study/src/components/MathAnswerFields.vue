<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref } from 'vue'
import { ImagePlus, X } from 'lucide-vue-next'
import type { MathQuestionType, MathResponse } from '../types'
import { readMathPhoto } from '../services/questions/mathPhoto'
import { isMathImage, mathResponse } from '../services/questions/mathResponse'
import DrawingPad from './DrawingPad.vue'

const MathEntry = defineAsyncComponent(() => import('./MathEntry.vue'))

const props = defineProps<{
  type?: MathQuestionType
  allowDrawing?: boolean
  modelValue?: string | string[]
  disabled?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: MathResponse]
  busy: [value: boolean]
}>()

const input = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const padBusy = ref(false)
const error = ref('')
let mounted = true
const response = computed(() => mathResponse(props.modelValue, props.type ?? 'proof'))
const isDrawing = computed(() => props.type === 'drawing')
const showBoard = computed(() => isDrawing.value || props.allowDrawing)
const image = computed(() => isMathImage(response.value[2]) ? response.value[2] : '')
// The pad exports PNG. Photos are normalized to JPEG so reopening a draft can restore the right editor.
const boardImage = computed(() => showBoard.value && image.value.startsWith('data:image/png;base64,') ? image.value : '')
const photo = computed(() => boardImage.value ? '' : image.value)
const mediaLocked = computed(() => props.disabled || uploading.value || padBusy.value)
const notesLabel = computed(() => props.type === 'calculation' ? '计算过程' : props.type === 'proof' ? '证明过程' : '输入你的答案')
const uploadLabel = computed(() => {
  if (photo.value) return '更换图片'
  if (boardImage.value) return '用图片替换画图'
  return showBoard.value ? '上传作图图片' : '上传手写图片'
})

function update(slot: 1 | 2, value: string) {
  if (props.disabled) return
  const next: MathResponse = [...response.value]
  next[slot] = value
  emit('update:modelValue', next)
}

function setPadBusy(value: boolean) {
  padBusy.value = value
  emit('busy', value || uploading.value)
}

async function choosePhoto(event: Event) {
  const picker = event.target as HTMLInputElement
  const file = picker.files?.[0]
  picker.value = ''
  if (!file || mediaLocked.value) return
  uploading.value = true
  emit('busy', true)
  error.value = ''
  try {
    const image = await readMathPhoto(file)
    if (mounted) update(2, image)
  } catch (cause) {
    if (mounted) error.value = cause instanceof Error ? cause.message : '图片处理失败，请重试。'
  } finally {
    uploading.value = false
    if (mounted) emit('busy', padBusy.value)
  }
}

onBeforeUnmount(() => {
  mounted = false
  if (uploading.value || padBusy.value) emit('busy', false)
})
</script>

<template>
  <div class="math-answer-fields">
    <MathEntry v-if="type === 'calculation' || type === 'proof'" :label="notesLabel"
      :model-value="response[1]" :disabled="disabled" :maxlength="12000" @update:model-value="update(1, $event)" />
    <label v-else-if="!isDrawing" class="field">
      <span>{{ notesLabel }}</span>
      <textarea :value="response[1]" rows="5" maxlength="12000" :disabled="disabled" spellcheck="false"
        @input="update(1, ($event.target as HTMLTextAreaElement).value)" />
    </label>

    <DrawingPad
      v-if="showBoard && !photo"
      :model-value="boardImage"
      :disabled="disabled || uploading"
      @update:model-value="update(2, $event)"
      @busy="setPadBusy"
    />
    <figure v-if="photo" class="math-photo">
      <img :src="photo" :alt="isDrawing ? '已上传的作图图片' : '已上传的手写过程'" />
    </figure>
    <div class="math-media-toolbar">
      <input ref="input" type="file" accept="image/jpeg,image/png,image/webp" aria-label="选择作答图片" :disabled="mediaLocked" hidden @change="choosePhoto" />
      <button type="button" class="btn-outline btn-sm" :disabled="mediaLocked" @click="input?.click()"><ImagePlus :size="16" aria-hidden="true" />{{ uploading ? '正在准备图片…' : uploadLabel }}</button>
      <button v-if="photo" type="button" class="btn-ghost btn-sm" :disabled="mediaLocked" @click="update(2, '')"><X :size="15" aria-hidden="true" />移除图片</button>
    </div>
    <p v-if="error" class="error-line" role="alert">{{ error }}</p>

    <label v-if="isDrawing" class="field">
      <span>作图说明（可选）</span>
      <textarea :value="response[1]" rows="3" :disabled="disabled" maxlength="12000" spellcheck="false" @input="update(1, ($event.target as HTMLTextAreaElement).value)" />
    </label>
  </div>
</template>

<style scoped>
.math-answer-fields {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.math-answer-fields .field {
  min-width: 0;
}

.math-photo {
  display: grid;
  place-items: center;
  max-width: 100%;
  margin: 0;
  padding: 8px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: #fff;
}

.math-photo img {
  display: block;
  max-width: 100%;
  max-height: 500px;
  object-fit: contain;
}

.math-media-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.math-answer-fields > p {
  margin: 0;
}
</style>
