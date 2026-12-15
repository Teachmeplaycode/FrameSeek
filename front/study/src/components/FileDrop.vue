<script setup lang="ts">
import { publicStudyMode } from '../services/studyIdentity'
import { ref } from 'vue'
import { FileUp } from 'lucide-vue-next'

const props = defineProps<{
  busy: boolean
  mode?: 'questions' | 'material' | 'knowledge'
}>()

const emit = defineEmits<{
  files: [files: File[]]
}>()

const dragging = ref(false)

function onInput(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.length && !props.busy) emit('files', Array.from(input.files))
  input.value = ''
}

function onDrop(event: DragEvent) {
  dragging.value = false
  if (props.busy) return
  const files = event.dataTransfer?.files
  if (files?.length) emit('files', Array.from(files))
}
</script>

<template>
  <label
    class="file-drop"
    :class="{ dragging, busy }"
    @dragenter.prevent="dragging = true"
    @dragover.prevent
    @dragleave.prevent="dragging = false"
    @drop.prevent="onDrop"
  >
    <input
      type="file"
      aria-label="选择题库文件"
      accept=".docx,.doc,.pptx,.ppt,.md,.markdown,.txt,.pdf,.json,.png,.jpg,.jpeg,.webp,.gif,.bmp,.tif,.tiff"
      multiple
      :disabled="busy"
      @change="onInput"
    />
    <span class="file-drop__icon"><FileUp :size="22" :stroke-width="1.6" aria-hidden="true" /></span>
    <strong>{{ busy ? '正在处理文件…' : mode === 'material' ? '拖入讲义、笔记或教材章节' : '拖入题库文件' }}</strong>
    <small v-if="!busy && publicStudyMode()">或 <u>点击选择文件</u> · 支持多选<br />DOC、DOCX、Markdown、TXT 最大 25 MB · 登录后可上传 PDF 或图片（8 MB，最多 20 页）</small>
    <small v-else-if="!busy">或 <u>点击选择文件</u> · 可多选，单个文件最大 25MB<br />Word、PPT、PDF、Markdown、TXT、图片 · 每个文件独立建库</small>
  </label>
</template>
