<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useReviewStore } from '../stores/review'
import { noteVariant } from '../services/learning/noteVariant'
import { NotebookText, Shuffle } from 'lucide-vue-next'
import { getStudyScope, publicStudySignedIn } from '../services/studyIdentity'
import type { ParsedQuestion } from '../types'

const props = defineProps<{ source?: ParsedQuestion['noteSource']; questionId?: string }>()
const initialScope = getStudyScope()

function canOpen() {
  if (window.parent === window || initialScope === undefined || getStudyScope() !== initialScope) return false
  if (!initialScope) return props.source?.studyScope === undefined
  return publicStudySignedIn() && props.source?.studyScope === initialScope
}

function open(index: number) {
  if (!props.source || !canOpen()) return
  const { rootId, documentId, revision, ranges } = props.source
  // Vue proxies cannot be structured-cloned. Only pass source identifiers.
  if (!Array.isArray(ranges) || !Array.isArray(ranges[index])) return
  const [start, end] = ranges[index]
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end) return
  const noteRef = { rootId, documentId, revision, ranges: [[start, end]] }
  window.parent.postMessage({
    channel: 'frameseek-study', type: 'open-note', noteRef, ...(initialScope && { study_scope: initialScope }),
  }, window.location.origin)
}

const creating = ref(false)
const status = ref('')
const controller = new AbortController()
onBeforeUnmount(() => controller.abort())

async function createVariant() {
  if (!props.questionId || !canOpen() || creating.value) return
  const store = useReviewStore()
  const set = store.currentSet
  const question = set?.questions.find(row => row.id === props.questionId)
  if (!set || !question?.noteSource || question.noteSource.revision !== props.source?.revision ||
      question.noteSource.documentId !== props.source?.documentId || question.noteSource.rootId !== props.source?.rootId) {
    status.value = '原题已变化，请重新打开。'
    return
  }
  if (!window.confirm('将把已保存的原题题干、选项和题图发送给 AI。新题单独存入题库，沿用原笔记版本，保留原作答。继续吗？')) return
  creating.value = true
  status.value = ''
  try {
    const exercise = await noteVariant(set.id, question, controller.signal)
    if (!canOpen()) return
    const saved = await store.persistImportedFile(exercise)
    status.value = '变式已存入题库。'
    if (!canOpen() || controller.signal.aborted) return
    window.parent.postMessage({
      channel: 'frameseek-study', type: 'note-variant-ready', setId: saved.id,
      ...(initialScope && { study_scope: initialScope }),
    }, window.location.origin)
  } catch (error) {
    status.value = error instanceof Error ? error.message : '未能生成变式。'
  } finally {
    creating.value = false
  }
}

function choose(event: Event) {
  const select = event.target as HTMLSelectElement
  const index = select.selectedIndex - 1
  select.selectedIndex = 0
  if (index >= 0) open(index)
}
</script>

<template>
  <template v-if="canOpen() && source && Array.isArray(source.ranges)">
    <button v-if="source.ranges.length === 1" class="btn-outline btn-sm" type="button" @click="open(0)">
      <NotebookText :size="14" /> 回到笔记
    </button>
    <select v-else-if="source.ranges.length > 1" class="btn-outline btn-sm" aria-label="选择笔记原文" @change="choose">
      <option disabled selected>回到笔记（{{ source.ranges.length }} 段）</option>
      <option v-for="(_, index) in source.ranges" :key="index">原文第 {{ index + 1 }} 段</option>
    </select>
    <button v-if="questionId && source.ranges.length" class="btn-outline btn-sm" type="button" :disabled="creating" @click="createVariant">
      <Shuffle :size="14" /> {{ creating ? '正在出题…' : '出变式' }}
    </button>
    <span v-if="status" role="status">{{ status }}</span>
  </template>
</template>
