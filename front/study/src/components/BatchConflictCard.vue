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

type PatchKey =
  | 'type' | 'suggestedType' | 'warnings' | 'confidence'
  | 'answer' | 'options' | 'blankAnswers' | 'answerSource'
  | 'explanation' | 'explanationSource' | 'answerNeedsReview' | 'optionNeedsReview'
  | 'suggestedAnswer' | 'suggestedOptions' | 'answerRepairNote' | 'verification'

type QuestionPatchEntry = {
  id: string
  keys: PatchKey[]
  before: Partial<ParsedQuestion>
  after: Partial<ParsedQuestion>
}

type UndoSnapshot = {
  label: string
  count: number
  persist: boolean
  entries: QuestionPatchEntry[]
}

const TYPE_PATCH_KEYS: PatchKey[] = ['type', 'suggestedType', 'warnings', 'confidence']
const ANSWER_PATCH_KEYS: PatchKey[] = [
  'answer', 'options', 'blankAnswers', 'answerSource',
  'explanation', 'explanationSource', 'answerNeedsReview', 'optionNeedsReview',
  'suggestedAnswer', 'suggestedOptions', 'answerRepairNote', 'warnings', 'verification', 'confidence',
]

const store = useReviewStore()
const expandedGroups = ref<Record<string, boolean>>({})
const lastUndo = ref<UndoSnapshot | null>(null)
const undoNote = ref('')
const toastVisible = ref(false)
let toastTimer: ReturnType<typeof setTimeout> | undefined

const groups = computed(() => buildConflictGroups(props.questions))

function pickFields(question: ParsedQuestion, keys: PatchKey[]): Partial<ParsedQuestion> {
  const picked: Record<string, unknown> = {}
  for (const key of keys) {
    if (question[key] !== undefined) {
      picked[key] = JSON.parse(JSON.stringify(question[key]))
    }
  }
  return picked as Partial<ParsedQuestion>
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function toggleExpand(id: string) {
  expandedGroups.value = { ...expandedGroups.value, [id]: !expandedGroups.value[id] }
}

function visibleSamples(group: ConflictGroup) {
  return expandedGroups.value[group.id] ? group.samples : group.samples.slice(0, 2)
}

function applyGroup(group: ConflictGroup) {
  if (!store.currentSet || store.submitting || store.importing) return
  const keys = group.kind === 'type' ? TYPE_PATCH_KEYS : ANSWER_PATCH_KEYS
  const beforeMap = new Map<string, Partial<ParsedQuestion>>()
  for (const id of group.questionIds) {
    const current = store.currentSet.questions.find((item) => item.id === id)
    if (current) beforeMap.set(id, pickFields(current, keys))
  }
  if (!beforeMap.size) return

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

  const entries: QuestionPatchEntry[] = []
  for (const [id, before] of beforeMap) {
    const updated = store.currentSet.questions.find((item) => item.id === id)
    if (!updated) continue
    entries.push({ id, keys, before, after: pickFields(updated, keys) })
  }

  undoNote.value = ''
  lastUndo.value = {
    label: group.actionLabel,
    count: entries.length,
    persist: group.kind === 'answer',
    entries,
  }
  toastVisible.value = true
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastVisible.value = false
  }, 10_000)
}

async function undoLastBatch() {
  if (!lastUndo.value || !store.currentSet) return
  const snapshot = lastUndo.value
  let reverted = 0
  let skipped = 0
  const targetSet = store.currentSet
  for (const entry of snapshot.entries) {
    const current = targetSet.questions.find((item) => item.id === entry.id)
    if (!current) continue
    const stillMatchesBatch = entry.keys.every((key) => sameValue(current[key], entry.after[key]))
    if (!stillMatchesBatch) {
      skipped += 1
      continue
    }
    for (const key of entry.keys) {
      if (entry.before[key] === undefined) {
        delete (current as Record<string, unknown>)[key]
      } else {
        (current as Record<string, unknown>)[key] = JSON.parse(JSON.stringify(entry.before[key]))
      }
    }
    reverted += 1
  }
  store.touchCurrentSet()
  store.clampQuizCount()
  lastUndo.value = null
  toastVisible.value = false
  clearTimeout(toastTimer)
  undoNote.value = skipped
    ? `已撤回 ${reverted} 题，保留 ${skipped} 道后续手动编辑的题。`
    : ''
  if (snapshot.persist && reverted > 0) {
    try {
      await store.saveCurrentSet()
    } catch {
      if (store.currentSet === targetSet) {
        store.error = '撤回结果暂未保存到本机，请手动点击「保存」。'
      }
    }
  }
}

onBeforeUnmount(() => clearTimeout(toastTimer))
</script>

<template>
  <section v-if="groups.length || lastUndo || undoNote" class="batch-conflict" aria-label="批量纠正冲突题">
    <p v-if="undoNote" class="batch-conflict__history muted small" role="status">{{ undoNote }}</p>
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
.batch-conflict { margin-bottom: 18px; }
:is(.batch-conflict__toast, .batch-conflict__history) { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin-bottom: 10px; font-size: 14px; }
.batch-conflict__list { display: grid; gap: 10px; }
.batch-conflict__card { display: grid; gap: 8px; padding: 14px 18px; border: 1px solid var(--line); border-radius: var(--radius-block); background: var(--float); }
.batch-conflict__head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; }
.batch-conflict__title { display: inline-flex; align-items: center; gap: 8px; }
.batch-conflict__title svg { flex: none; color: var(--muted); }
.batch-conflict__title strong { font-size: 15px; font-weight: 600; color: var(--ink); }
.batch-conflict__head .btn-dark {
  height: 34px;
  padding: 0 14px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--paper);
  color: var(--ink);
  font-size: 13.5px;
  font-weight: 500;
  text-decoration: none;
}
.batch-conflict__head .btn-dark:not(:disabled):hover {
  border-color: var(--ink);
  background: var(--ink);
  color: var(--on-ink);
}
.batch-conflict__samples { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
.batch-conflict__samples li { display: flex; align-items: baseline; gap: 12px; min-width: 0; }
.batch-conflict__samples .btn-ghost { flex: none; height: 28px; color: var(--ink); font-weight: 500; }
.batch-conflict__samples span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.batch-conflict__more { justify-self: start; height: 30px; }
</style>
