<script setup lang="ts">
import { warmImporters } from '../services/importers/intake'
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { useNarrow } from '../services/narrow'
import { computed, ref } from 'vue'
import { Upload } from 'lucide-vue-next'

const props = defineProps<{
  busy: boolean
  /** What it is busy with, if not with a file. */
  why?: string
  mode?: 'questions' | 'material' | 'knowledge'
}>()

const emit = defineEmits<{
  files: [files: File[]]
}>()

const dragging = ref(false)
// Nobody drags a file across a phone: there it is a button, and one line that says what it takes.
const narrow = useNarrow()
const takes = computed(() => !publicStudyMode() ? 'Word、PPT、PDF、照片、TXT，可一次选多份'
  : publicStudySignedIn() ? 'Word、PDF、照片、TXT，可一次选多份' : 'Word、TXT 直接导入，PDF 和照片要先登录')

function onInput(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.length && !props.busy) emit('files', Array.from(input.files))
  input.value = ''
}

// Moving over the words inside the label leaves one element for the next: only the border counts.
function onLeave(event: DragEvent) {
  if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) dragging.value = false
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
    class="file-drop ink"
    :class="{ dragging, busy }"
    @pointerenter.once="warmImporters()"
    @focusin.once="warmImporters()"
    @dragenter.prevent="dragging = true"
    @dragover.prevent
    @dragleave.prevent="onLeave"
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
    <span v-if="!narrow" class="file-drop__icon" aria-hidden="true"><Upload :size="26" :stroke-width="2" /></span>
    <strong v-if="busy">{{ why ?? '正在处理文件…' }}</strong>
    <template v-else-if="narrow" />
    <strong v-else-if="dragging">松开鼠标，开始上传</strong>
    <strong v-else-if="mode === 'material'"><span class="file-drop__touch">上传讲义、笔记或教材章节</span><span class="file-drop__mouse">把讲义、笔记或教材章节拖到这里</span></strong>
    <strong v-else><span class="file-drop__touch">上传题库文件</span><span class="file-drop__mouse">把题库文件拖到这里</span></strong>
    <span v-if="!busy" class="file-drop__pick" aria-hidden="true"><Upload v-if="narrow" :size="20" />选择文件</span>
    <small v-if="!busy && narrow">{{ takes }}</small>
    <small v-else-if="!busy && publicStudyMode()">Word、Markdown、TXT 最大 25 MB，可一次选多个<br />PDF 和图片登录后可上传，每份最多 20 MB、60 页</small>
    <small v-else-if="!busy">Word、PPT、PDF、Markdown、TXT、图片，单个最大 25 MB<br />可一次选多个，每个文件独立建库</small>
  </label>
</template>
