<script setup lang="ts">
import { computed, ref } from 'vue'
import { aiRequest } from '../services/importers/aiImporter'
import { Loader2 } from 'lucide-vue-next'
import type { StudySetAiOrganization } from '../types'

const props = defineProps<{ organization: StudySetAiOrganization; inspectedDocument?: boolean }>()
const emit = defineEmits<{ retry: [] }>()

const pending = computed(() => props.organization.status === 'queued' || props.organization.status === 'processing')
const cancelling = ref(false)
const cancelError = ref('')
async function cancel() {
  if (cancelling.value || !props.organization.jobId) return
  cancelling.value = true
  cancelError.value = ''
  try {
    await aiRequest(`/imports/${encodeURIComponent(props.organization.jobId)}/cancel`, { method: 'POST' })
  } catch {
    cancelError.value = '未能取消，请检查服务后重试'
  } finally {
    cancelling.value = false
  }
}
const failed = computed(() => props.organization.status === 'failed')
const message = computed(() => {
  if (pending.value) return props.inspectedDocument ? '原文件已保存，AI 正在检查文档' : '题库已保存，AI 正在后台整理'
  if (failed.value) return props.inspectedDocument ? '文档检查未完成，原文件已保留' : 'AI 整理未完成，题库已保留'
  if (props.organization.incompleteBatches?.length) return '部分题目已可练，仍有未完整整理的批次'
  const count = props.organization.suggestedCount
  return count ? `AI 整理完成，已给出 ${count} 条建议` : 'AI 整理完成'
})
const detail = computed(() => {
  if (failed.value) return props.organization.error
  if (pending.value) return props.organization.stage
  return props.organization.warning
})
const batchProgress = computed(() => {
  const { completedBatches = 0, totalBatches } = props.organization
  return pending.value && totalBatches ? `${completedBatches} / ${totalBatches} 批` : ''
})
</script>

<template>
  <div class="banner organization-status" :class="{ 'banner--error': failed }" :role="failed ? 'alert' : 'status'">
    <Loader2 v-if="pending" :size="15" class="spin" aria-hidden="true" />
    <span>{{ message }}</span>
    <small v-if="detail">{{ detail }}</small>
    <small v-if="batchProgress">{{ batchProgress }}</small>
    <button v-if="pending && organization.jobId" type="button" class="btn-outline btn-sm" :disabled="cancelling" @click="cancel">取消整理</button>
    <small v-if="pending && cancelError" role="alert">{{ cancelError }}</small>
    <button v-if="failed || (!pending && organization.resumeFromFile)" type="button" class="btn-outline btn-sm" @click="emit('retry')">{{ organization.resumeFromFile ? '继续未完成的批次' : '重试 AI 整理' }}</button>
  </div>
</template>

<style scoped>
.organization-status small { min-width: 0; font-size: 13px; overflow-wrap: anywhere; }
</style>
