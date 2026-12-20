<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Network, Pause } from 'lucide-vue-next'
import { BATCH_SIZE, remainingQuestions, savedKnowledgeProgress } from '../services/knowledge/publicKnowledge'
import { publicStudySignedIn } from '../services/studyIdentity'
import { useReviewStore } from '../stores/review'

const props = defineProps<{ label?: string; primary?: boolean }>()
const store = useReviewStore()
const bank = computed(() => store.currentSet)
const run = computed(() => store.knowledgeRun?.id === bank.value?.id ? store.knowledgeRun : null)
const total = computed(() => store.enabledQuestions.length)
const saved = ref(0)
const allowance = ref<number>()
const label = computed(() => saved.value ? '继续归纳' : props.label ?? '归纳知识点')
const batches = computed(() => Math.ceil((total.value - saved.value) / BATCH_SIZE))

watch([() => bank.value?.id, () => total.value > BATCH_SIZE, run, () => store.answerBackfillBankId],
  ([id, large], _, onCleanup) => {
    allowance.value = undefined
    if (!id || !large || run.value || !publicStudySignedIn()) return
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void remainingQuestions(controller.signal).then(n => {
      if (!controller.signal.aborted) allowance.value = n
    }).catch(() => { /* The estimate is optional and never blocks practice. */ })
  }, { immediate: true })

watch([() => bank.value?.id, () => bank.value?.updatedAt, total, run], ([id], _, onCleanup) => {
  let stopped = false
  onCleanup(() => { stopped = true })
  saved.value = 0
  if (!id || run.value || !publicStudySignedIn() || !total.value || store.hasKnowledge) return
  const questions = store.enabledQuestions
  // Reading a checkpoint never starts a model request.
  void savedKnowledgeProgress(id, questions).then(done => {
    if (!stopped) saved.value = done
  }).catch(() => { /* Derive will report a storage error if it persists. */ })
}, { immediate: true })
</script>

<template>
  <div v-if="run" class="knowledge-progress">
    <div role="status">
      <span>已归纳 {{ run.done }} / {{ run.total }} 题</span>
      <small v-if="run.topics"> · {{ run.topics }} 个知识点</small>
      <progress aria-label="整库归纳进度" :value="run.done" :max="run.total" />
    </div>
    <button v-if="run.total - run.done > BATCH_SIZE" type="button" class="btn-ghost"
      :disabled="run.pausing" @click="run.pausing = true">
      <Pause :size="15" />{{ run.pausing ? '本批完成后暂停' : '暂停' }}
    </button>
  </div>
  <div v-else class="knowledge-action">
    <button type="button" :class="primary ? 'btn-dark' : 'btn-outline'" class="knowledge-start"
      :disabled="store.importing || !total" :aria-label="label" :aria-describedby="saved || batches > 1 ? 'knowledge-estimate' : undefined"
      @click="store.deriveKnowledge()">
      <Network :size="16" />
      <span>{{ label }}</span>
      <small id="knowledge-estimate" v-if="saved || batches > 1">
        <template v-if="saved">{{ saved }} / {{ total }} 题 · </template>{{ batches ? '预计调用 AI ' + batches + ' 次' : '保存结果' }}
      </small>
    </button>
    <small v-if="allowance !== undefined && batches > allowance" class="knowledge-allowance">
      <template v-if="allowance">今日还可用 {{ allowance }} 次，剩余题目可在额度恢复后继续。</template>
      <template v-else>今日提问额度已用完，额度恢复后可在此浏览器{{ saved ? '继续' : '开始' }}归纳。</template>
    </small>
  </div>
</template>

<style scoped>
.knowledge-action { max-width: 100%; }
.knowledge-allowance { display: block; margin-top: 4px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.knowledge-start { flex-wrap: wrap; gap: 4px 7px; min-height: 42px; height: auto; padding-block: 7px; max-width: 100%; }
.knowledge-start small { font-size: 12px; font-weight: 400; opacity: .8; }
.knowledge-progress { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; font-size: 13px; font-variant-numeric: tabular-nums; }
.knowledge-progress small { color: var(--muted); font-size: inherit; }
.knowledge-progress progress { display: block; width: 100%; min-width: 130px; height: 5px; margin-top: 6px; accent-color: var(--blue); }
.knowledge-progress button { min-height: 42px; padding-inline: 6px; }
</style>
