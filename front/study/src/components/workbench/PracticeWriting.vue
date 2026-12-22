<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref } from 'vue'
import { ImagePlus, Loader2, Maximize2, SquareTerminal, Trash2, X } from 'lucide-vue-next'
import { readMathPhoto } from '../../services/questions/mathPhoto'
import { insertCalculation } from '../../services/editor/calculate'
const CodeCalculator = defineAsyncComponent(() => import('../CodeCalculator.vue'))
const calculatorOpen = ref<boolean>()

const props = defineProps<{ label: string; placeholder: string; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]]; busy: [busy: boolean] }>()
const picker = ref<HTMLInputElement>()
const field = ref<HTMLTextAreaElement>()
const photo = computed(() => props.cells[1] || '')
const dialog = ref<HTMLDialogElement>()
const uploading = ref(false)
const error = ref('')
const dropping = ref(false)
let mounted = true

function write(text: string, image = photo.value) {
  if (props.locked && !uploading.value) return
  emit('change', image ? [text, image] : text ? [text] : [])
}

function addCalculation(value: string, block: boolean) {
  const input = field.value
  if (!input || props.locked || uploading.value) return
  const next = insertCalculation({ text: input.value, start: input.selectionStart, end: input.selectionEnd }, value, block)
  if (next.text.length > input.maxLength) {
    error.value = '插入后会超过 12,000 字符，请精简内容。'
    return
  }
  error.value = ''
  write(next.text)
  void nextTick(() => {
    input.focus({ preventScroll: true })
    input.setSelectionRange(next.start, next.end)
    input.scrollIntoView?.({ block: 'nearest' })
  })
}

async function attach(files: File[]) {
  if (props.locked || uploading.value || !files.length) return
  if (files.length !== 1) {
    error.value = '每个作答区可放一张图片，请一次选择一张。'
    return
  }
  uploading.value = true
  emit('busy', true)
  error.value = ''
  try {
    const image = await readMathPhoto(files[0]!)
    if (mounted) {
      write(props.cells[0] ?? '', image)
      field.value?.blur()
    }
  } catch (cause) {
    if (mounted) error.value = cause instanceof Error ? cause.message : '图片处理失败，请重试。'
  } finally {
    uploading.value = false
    if (mounted) emit('busy', false)
  }
}
function choose() {
  if (!picker.value) return
  const files = Array.from(picker.value.files ?? [])
  picker.value.value = ''
  void attach(files)
}
function paste(event: ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files ?? [])
  if (!files.length) return
  event.preventDefault()
  void attach(files)
}
function drop(event: DragEvent) {
  dropping.value = false
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (!files.length) return
  event.preventDefault()
  void attach(files)
}
onBeforeUnmount(() => {
  mounted = false
  if (uploading.value) emit('busy', false)
})
</script>

<template>
  <div class="writing" :class="{ dropping }" @paste="paste" @dragover.prevent="dropping = true"
    @dragleave="dropping = false" @drop="drop">
    <textarea ref="field" :aria-label="label" :rows="photo ? 2 : 4" :disabled="locked || uploading"
      maxlength="12000" :placeholder="photo ? '补充文字说明（可选）' : placeholder"
      :value="cells[0] ?? ''" @input="write(($event.target as HTMLTextAreaElement).value)" />
    <div v-if="photo" class="photo">
      <button type="button" :aria-label="'放大' + label + '图片'" @click="dialog?.showModal()">
        <img :alt="label + '的作答图片'" :src="photo" /><Maximize2 :size="16" />
      </button>
    </div>
    <div class="tools">
      <input ref="picker" type="file" accept="image/jpeg,image/png,image/webp" hidden
        :aria-label="label + '选择作答图片'" :disabled="locked || uploading" @change="choose" />
      <button type="button" class="tool" :disabled="locked || uploading" @click="picker?.click()">
        <Loader2 v-if="uploading" class="spin" :size="15" /><ImagePlus v-else :size="15" />
        {{ uploading ? '正在处理' : photo ? '更换图片' : '上传答案图片' }}
      </button>
      <button v-if="photo" type="button" class="tool" :disabled="locked || uploading"
        @click="write(cells[0] ?? '', ''); error = ''"><Trash2 :size="14" />移除图片</button>
      <button type="button" class="tool" :disabled="locked || uploading" :aria-expanded="!!calculatorOpen"
        @click="calculatorOpen = !calculatorOpen"><SquareTerminal :size="15" />代码计算</button>
      <span v-if="!photo" class="hint">可粘贴或拖入手写照片</span>
    </div>
    <CodeCalculator v-if="calculatorOpen !== undefined" v-show="calculatorOpen" :answer="cells[0]" :disabled="locked || uploading || !calculatorOpen"
      @close="calculatorOpen = false" @insert="addCalculation" />
    <p v-if="error" role="alert">{{ error }}</p>
    <dialog ref="dialog" :aria-label="label + '图片预览'" @click.self="dialog?.close()" @keydown.stop>
      <button type="button" class="tool" aria-label="关闭图片预览" @click="dialog?.close()"><X :size="18" />关闭</button>
      <img v-if="photo" :src="photo" :alt="label + '原图'" />
    </dialog>
  </div>
</template>

<style scoped>
.writing { padding: 0 17px 12px; min-width: 0; }
textarea { display: block; width: 100%; resize: vertical; padding: 12px; border: 1px solid var(--line); border-radius: 9px; background: var(--soft); color: var(--ink); font: 14px/1.75 var(--sans); }
textarea:focus, .dropping textarea { outline: 2px solid var(--blue); outline-offset: 0; }
.tools, .tool { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.tools { margin: 8px -6px 0; gap: 3px 7px; }
.tool { font-size: 13px; min-height: 32px; padding: 4px 7px; border-radius: 7px; background: transparent; border: none; color: var(--ink-soft); }
.tool:hover { background: var(--blue-wash); color: var(--blue); }
.tool[aria-expanded=true] { background: var(--blue-wash); color: var(--blue); }
.writing :deep(.calc) { margin-inline: 0; }
.hint { color: var(--faint); font-size: 12px; margin-left: auto; padding-right: 6px; }
.photo button { display: flex; justify-content: center; align-items: center; padding: 5px; width: 100%; position: relative; cursor: zoom-in; background: white; border: 1px solid var(--line); border-radius: 8px; margin-top: 10px; }
.photo svg { position: absolute; right: 6px; top: 6px; color: #35383c; background: white; padding: 4px; box-sizing: content-box; border-radius: 5px; }
.photo img { max-height: 190px; max-width: 100%; object-fit: contain; }
dialog { max-width: 95vw; max-height: 92dvh; padding: 10px; border: none; border-radius: 14px; background: var(--panel-solid); }
dialog::backdrop { background: #0008; }
dialog button { margin-left: auto; }
dialog img { display: block; max-height: 78dvh; max-width: 100%; object-fit: contain; }
p[role="alert"] { color: var(--alert); font-size: 13px; margin: 4px 0; }
@media(max-width:500px) { .hint { margin: 0; padding: 0 6px; } }
</style>
