<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { ChevronDown, ChevronUp, Undo2, Wrench } from 'lucide-vue-next'
import type { ParsedQuestion } from '../types'
import { buildConflictGroups, type ConflictGroup } from '../services/importers/conflictGroups'
import { useReviewStore } from '../stores/review'

const props = defineProps<{
  questions: ParsedQuestion[]
}>()

const emit = defineEmits<{
  inspect: [questionId: string]
}>()

type UndoSnapshot = {
  label: string
  count: number
  before: ParsedQuestion[]
}

const store = useReviewStore()
const expandedGroups = ref<Record<string, boolean>>({})
const lastUndo = ref<UndoSnapshot | null>(null)
const toastVisible = ref(false)
let toastTimer: ReturnType<typeof setTimeout> | undefined

const groups = computed(() => buildConflictGroups(props.questions))

function toggleExpand(id: string) {
  expandedGroups.value = { ...expandedGroups.value, [id]: !expandedGroups.value[id] }
}

function visibleSamples(group: ConflictGroup) {
  return expandedGroups.value[group.id] ? group.samples : group.samples.slice(0, 2)
}

function applyGroup(group: ConflictGroup) {
  if (!store.currentSet || store.submitting || store.importing) return
  const targetIds = new Set(group.questionIds)
  const before = store.currentSet.questions
    .filter((item) => targetIds.has(item.id))
    .map((item) => JSON.parse(JSON.stringify(item)) as ParsedQuestion)
  if (!before.length) return

  if (group.kind === 'type' && group.targetType) {
    for (const id of group.questionIds) {
      const current = store.currentSet.questions.find((item) => item.id === id)
      if (!current) continue
      const cleanedWarnings = current.warnings.filter((warning) => !warning.includes('请确认是否为判断题') && !warning.includes('题型'))
      store.updateQuestion(id, {
        type: group.targetType,
        suggestedType: undefined,
        warnings: cleanedWarnings,
      })
    }
  } else if (group.kind === 'answer') {
    for (const id of group.questionIds) {
      store.confirmQuestionAnswer(id, true)
    }
  }

  lastUndo.value = {
    label: group.actionLabel,
    count: before.length,
    before,
  }
  toastVisible.value = true
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastVisible.value = false
  }, 10_000)
}

function undoLastBatch() {
  if (!lastUndo.value || !store.currentSet) return
  const snapshotById = new Map(lastUndo.value.before.map((item) => [item.id, item]))
  store.currentSet.questions = store.currentSet.questions.map((item) => snapshotById.get(item.id) ?? item)
  store.touchCurrentSet()
  store.clampQuizCount()
  lastUndo.value = null
  toastVisible.value = false
  clearTimeout(toastTimer)
}

onBeforeUnmount(() => clearTimeout(toastTimer))
</script>

<template>
  <section v-if="groups.length || lastUndo" class="batch-conflict" aria-label="批量纠正冲突题">
    <div v-if="toastVisible && lastUndo" class="batch-conflict__toast" role="status" aria-live="polite">
      <span>已批量更新 {{ lastUndo.count }} 题（{{ lastUndo.label }}）</span>
      <button type="button" class="btn-outline btn-sm" @click="undoLastBatch">
        <Undo2 :size="14" /> 撤销
      </button>
    </div>
    <div v-else-if="lastUndo" class="batch-conflict__history">
      <span class="muted small">上次批量修改：{{ lastUndo.label }}</span>
      <button type="button" class="btn-ghost btn-sm" @click="undoLastBatch">
        <Undo2 :size="14" /> 撤回上次批量修改
      </button>
    </div>

    <div v-if="groups.length" class="batch-conflict__list">
      <div v-for="group in groups" :key="group.id" class="batch-conflict__card card">
        <header class="batch-conflict__head">
          <div class="batch-conflict__title">
            <Wrench :size="15" aria-hidden="true" />
            <strong>{{ group.title }}</strong>
          </div>
          <button type="button" class="btn-dark btn-sm" @click="applyGroup(group)">
            {{ group.actionLabel }}
          </button>
        </header>
        <ul class="batch-conflict__samples">
          <li v-for="sample in visibleSamples(group)" :key="sample.id">
            <button type="button" class="btn-ghost btn-sm" @click="emit('inspect', sample.id)">
              第 {{ sample.number }} 题
            </button>
            <span class="muted small">{{ sample.stem }}</span>
          </li>
        </ul>
        <button
          v-if="group.samples.length > 2"
          type="button"
          class="btn-ghost btn-sm batch-conflict__more"
          @click="toggleExpand(group.id)"
        >
          <ChevronUp v-if="expandedGroups[group.id]" :size="14" />
          <ChevronDown v-else :size="14" />
          {{ expandedGroups[group.id] ? '收起样例' : `展开其余 ${group.samples.length - 2} 题` }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.batch-conflict {
  display: grid;
  gap: 10px;
  margin-bottom: 14px;
}

.batch-conflict__toast,
.batch-conflict__history {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 9px 14px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface, var(--panel));
  font-size: 0.88rem;
}

.batch-conflict__list {
  display: grid;
  gap: 10px;
}

.batch-conflict__card {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
}

.batch-conflict__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
}

.batch-conflict__title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 0.92rem;
}

.batch-conflict__samples {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
}

.batch-conflict__samples li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.batch-conflict__samples span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.batch-conflict__more {
  justify-self: start;
}
</style>
