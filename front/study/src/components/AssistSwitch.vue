<script setup lang="ts">
import { publicStudyMode } from '../services/studyIdentity'
import { computed } from 'vue'
import { RefreshCw, Settings2 } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'
import { assistStatusText } from '../services/assist/answerAssist'

const props = withDefaults(defineProps<{ showAuto?: boolean }>(), { showAuto: false })
const emit = defineEmits<{ settings: [] }>()
const store = useReviewStore()
const reason = computed(() => store.assistStatus?.reason ?? 'checking')
</script>

<template>
  <div class="assist-switch">
    <label class="assist-toggle">
      <input type="checkbox" :checked="store.assist.enabled" @change="store.setAssist({ enabled: ($event.target as HTMLInputElement).checked })" />
      <span class="assist-toggle__track" aria-hidden="true"><i /></span>
      <span>作答和背诵时使用 AI 提示</span>
    </label>
    <label v-if="!publicStudyMode() && props.showAuto && store.assist.enabled" class="assist-auto">
      <input type="checkbox" :checked="store.assist.autoComplete" @change="store.setAssist({ autoComplete: ($event.target as HTMLInputElement).checked })" />
      <span>写简答或作文时停顿片刻自动续写</span>
    </label>
    <p class="service-status" :class="`is-${reason}`" role="status"><i aria-hidden="true" />{{ assistStatusText(store.assistStatus) }}</p>
    <div class="assist-switch__actions">
      <button type="button" class="btn-ghost btn-sm" @click="store.refreshAssistStatus()"><RefreshCw :size="14" /> 重新检测</button>
      <button v-if="!publicStudyMode()" type="button" class="btn-ghost btn-sm" @click="store.openSettings(reason === 'api-key-missing' ? 'api' : 'usage'); emit('settings')"><Settings2 :size="14" /> 模型设置</button>
    </div>
  </div>
</template>
