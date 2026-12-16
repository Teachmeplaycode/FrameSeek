<script setup lang="ts">
import { CloudUpload } from 'lucide-vue-next'
import { ref } from 'vue'
import type { StudySet } from '../types'
import { getStudyScope } from '../services/studyIdentity'
import { backupBank, canSync } from '../services/db/bankSync'

const props = defineProps<{ set: StudySet; disabled?: boolean; mistakeIds?: string[] }>()
const emit = defineEmits<{ error: [message: string] }>()
const scope = getStudyScope()
const available = window.parent !== window && canSync(scope)
const preparing = ref(false)

async function backup() {
  if (preparing.value || props.disabled) return
  preparing.value = true
  emit('error', '')
  try {
    await backupBank(props.set, scope, props.mistakeIds)
  } catch (cause) {
    emit('error', cause instanceof Error ? cause.message : '无法生成题库包。')
  } finally {
    preparing.value = false
  }
}
</script>

<template>
  <button v-if="available" type="button" :class="mistakeIds ? 'btn-outline' : 'icon-btn icon-btn--flat'"
    :disabled="disabled || preparing || mistakeIds?.length === 0 || (set.inspectedDocument && set.aiOrganization?.status !== 'complete')"
    :title="mistakeIds ? '只备份可练的题目、参考答案、解析与题图，不含作答和错题笔记' : '备份题库（确认后上传）'"
    :aria-label="mistakeIds ? '备份筛选的错题' : '备份题库'" :aria-busy="preparing" @click="backup">
    <CloudUpload :size="16" aria-hidden="true" />
    <span v-if="mistakeIds">备份筛选的错题（{{ mistakeIds.length }}）</span>
  </button>
</template>
