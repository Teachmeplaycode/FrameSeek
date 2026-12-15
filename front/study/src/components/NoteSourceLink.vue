<script setup lang="ts">
import { NotebookText } from 'lucide-vue-next'
import { getStudyScope } from '../services/studyIdentity'
import type { ParsedQuestion } from '../types'

const props = defineProps<{ source?: ParsedQuestion['noteSource'] }>()
const embedded = window.parent !== window && getStudyScope() === ''

function open() {
  if (!props.source || !embedded || getStudyScope() !== '') return
  const { rootId, documentId, revision, ranges } = props.source
  // Vue proxies cannot be structured-cloned. Only pass source identifiers.
  if (!Array.isArray(ranges) || !Array.isArray(ranges[0])) return
  const noteRef = { rootId, documentId, revision, ranges: [[ranges[0][0], ranges[0][1]]] }
  window.parent.postMessage({ channel: 'frameseek-study', type: 'open-note', noteRef }, window.location.origin)
}
</script>

<template>
  <button v-if="embedded && source" class="btn-outline btn-sm" type="button" @click="open">
    <NotebookText :size="14" /> 回到笔记
  </button>
</template>
