<script setup lang="ts">
import { NotebookText } from 'lucide-vue-next'
import { getStudyScope, publicStudySignedIn } from '../services/studyIdentity'
import type { ParsedQuestion } from '../types'

const props = defineProps<{ source?: ParsedQuestion['noteSource'] }>()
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
  </template>
</template>
