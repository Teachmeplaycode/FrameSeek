<script setup lang="ts">
import { CloudUpload } from 'lucide-vue-next'
import { ref } from 'vue'
import type { StudySet } from '../types'
import { getStudyScope } from '../services/studyIdentity'
import { backupBank, canSync } from '../services/db/bankSync'

const props = defineProps<{ set: StudySet; disabled?: boolean }>()
const emit = defineEmits<{ error: [message: string] }>()
const scope = getStudyScope()
const available = window.parent !== window && canSync(scope)
const preparing = ref(false)

async function backup() {
  if (preparing.value || props.disabled) return
  preparing.value = true
  emit('error', '')
  try {
    await backupBank(props.set, scope)
  } catch (cause) {
    emit('error', cause instanceof Error ? cause.message : '无法生成题库包。')
  } finally {
    preparing.value = false
  }
}
</script>

<template>
  <button v-if="available" type="button" class="icon-btn icon-btn--flat"
    :disabled="disabled || preparing || (set.inspectedDocument && set.aiOrganization?.status !== 'complete')"
    title="备份题库（确认后上传）" aria-label="备份题库" :aria-busy="preparing" @click="backup">
    <CloudUpload :size="16" aria-hidden="true" />
  </button>
</template>
