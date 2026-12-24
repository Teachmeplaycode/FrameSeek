<script setup lang="ts">
import { accountBanksEnabled, publicStudyMode } from '../services/studyIdentity'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ArrowDownWideNarrow, BrainCircuit, ChartNoAxesCombined, CloudCog, Download, FileJson, Folder, ListFilter, List, Network, Search, SquarePen, Swords, Trash2, Upload, X } from 'lucide-vue-next'
import AccountBanksBar from '../components/AccountBanksBar.vue'
import BankSyncStatus from '../components/BankSyncStatus.vue'
import { useAccountBanks } from '../stores/accountBanks'
import type { BankEntry } from '../services/db/accountBanks'
import BackupBank from '../components/BackupBank.vue'
import FileDrop from '../components/FileDrop.vue'
import ImportNotices from '../components/ImportNotices.vue'
import ImportOrganizationStatus from '../components/ImportOrganizationStatus.vue'
import MoreMenu from '../components/MoreMenu.vue'
import { takeFiles } from '../services/importers/intake'
import { isPracticeQuestion } from '../services/questions/questionTypes'
import { QUESTION_TYPE_LABELS } from '../services/questions/visualQuestion'
import {
  UNGROUPED_FILTER,
  buildDailyTaskOverview,
  collectBankGroups,
  filterLibraryRows,
  normalizeBankGroup,
} from '../services/learning/dailyTasks'
import QuestionPixels from '../components/QuestionPixels.vue'
import StudyFilter from '../components/StudyFilter.vue'
import { useNarrow } from '../services/narrow'
import { useReviewStore } from '../stores/review'
import { QUESTION_TYPES, type QuestionType, type StudySet } from '../types'

type OpenTarget = 'preview' | 'practice' | 'recite' | 'graph' | 'memory' | 'mistakes'
type EditAction = 'rename' | 'delete'

const props = defineProps<{ requestPractice?: () => void }>()
const store = useReviewStore()
const account = accountBanksEnabled() ? useAccountBanks() : null
const narrow = useNarrow()
onMounted(() => {
  void store.loadSetSummaries()
  void account?.refresh()
})
const query = ref('')
const questionType = ref<QuestionType | ''>('')
const selectedGroup = ref('')
const sortBy = ref<'updated' | 'size' | 'title'>('updated')
const opening = ref(false)
const openError = ref('')
const search = ref<HTMLInputElement | null>(null)
const dialog = ref<HTMLDialogElement | null>(null)
const action = ref<{ mode: EditAction; set: StudySet } | null>(null)
const title = ref('')
const groupInput = ref('')
const saving = ref(false)
const dialogError = ref('')
const archiveInput = ref<HTMLInputElement | null>(null)
const archiveNotice = ref('')
let opener: HTMLElement | null = null

const locked = computed(() => store.importing || store.submitting || opening.value || saving.value)
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })
const shortDateFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })

type LibraryRow = Pick<BankEntry, 'id' | 'title' | 'group' | 'sourceFile' | 'updatedAt' | 'questionCount' | 'knowledgeCount'> & {
  set?: StudySet; entry?: BankEntry; tags: QuestionType[]; enabled: number
  waiting: number /* read from a picture, not looked at yet: practising takes in what is clear */
}

const banks = computed(() => {
  const remote = new Map(account?.items.map(item => [item.id, item]))
  const rows: LibraryRow[] = store.recentSets.map((set) => {
    const entry = remote.get(set.id)
    remote.delete(set.id)
    const typeCounts = new Map<QuestionType, number>()
    let enabled = 0, waiting = 0
    for (const question of set.questions) {
      if (QUESTION_TYPE_LABELS[question.type]) typeCounts.set(question.type, (typeCounts.get(question.type) ?? 0) + 1)
      if (isPracticeQuestion(question, set.origin)) enabled++
      else if (question.ocrReviewState === 'needs_review' && !question.ignored) waiting++
    }
    const tags = [...typeCounts.entries()].sort(([, a], [, b]) => b - a).map(([type]) => type)
    const group = normalizeBankGroup(set.group)
    return {
      set, entry, enabled, waiting, tags, id: set.id, title: set.title, ...(group ? { group } : {}),
      sourceFile: set.sourceFile,
      updatedAt: Math.max(set.updatedAt, entry?.updatedAt ?? 0),
      questionCount: set.questions.length, knowledgeCount: set.knowledge?.length ?? 0,
    }
  })
  for (const entry of remote.values()) {
    rows.push({ ...entry, entry, enabled: entry.practiceCount, waiting: 0, tags: entry.types })
  }
  return rows
})

const dailyOverview = computed(() => buildDailyTaskOverview(store.recentSets, store.setSummaries))
const groupInfo = computed(() => collectBankGroups(banks.value))
const groupSuggestions = computed(() => groupInfo.value.groups.map((item) => item.name))

const typeOptions = computed(() => {
  const included = new Set(banks.value.flatMap((bank) => bank.tags))
  return QUESTION_TYPES.filter((kind) => included.has(kind))
})
const filters = computed(() => [
  { value: '' as const, label: '全部题型' },
  ...typeOptions.value.map((value) => ({ value, label: QUESTION_TYPE_LABELS[value] })),
])
const sortOptions = [
  { value: 'updated', label: '最近更新' }, { value: 'size', label: '题目最多' }, { value: 'title', label: '按名称' },
] as const

watch(typeOptions, (options) => {
  if (questionType.value && !options.includes(questionType.value)) questionType.value = ''
})
watch(groupInfo, (info) => {
  if (!selectedGroup.value) return
  if (selectedGroup.value === UNGROUPED_FILTER) {
    if (!info.ungroupedCount || !info.groups.length) selectedGroup.value = ''
  } else if (!info.groups.some((item) => item.name === selectedGroup.value)) {
    selectedGroup.value = ''
  }
})

const totalQuestions = computed(() => banks.value.reduce((total, row) => total + row.questionCount, 0))
const totalKnowledge = computed(() => banks.value.reduce((total, row) => total + row.knowledgeCount, 0))
const continueRow = computed(() => banks.value.find((row) => row.id === dailyOverview.value.continueBankId))

const inspecting = (row: LibraryRow) => Boolean(row.set?.inspectedDocument && row.set.aiOrganization?.status !== 'complete')
const hasPreview = (row: LibraryRow) => Boolean(row.questionCount || row.set?.ocr?.pages.length || row.set?.aiOrganization)
/** How many questions there are, and what of them can be practised. */
function amount(row: LibraryRow) {
  if (row.enabled === row.questionCount) return `${row.questionCount} 道题`
  return `${row.questionCount} 道题 · ${row.enabled || !row.waiting ? `${row.enabled} 道可练` : '待确认'}`
}

/** What is due today, on a phone: a line each, all of it to press. */
const today = computed(() => {
  const { totalMistakes, totalDue, continueBankId } = dailyOverview.value
  const lines = []
  if (totalMistakes) lines.push({ title: `${totalMistakes} 道错题待巩固`, action: '开始', go: startDailyMistakes })
  if (totalDue) lines.push({ title: `${totalDue} 个知识点到期`, action: '背诵', go: startDailyRecite })
  if (!lines.length && continueBankId && continueRow.value) lines.push({ title: continueRow.value.title, action: '继续', go: openContinueBank })
  return lines
})

/** How far a bank has come: questions practised, questions in the mistake book. */
function practised(row: LibraryRow) {
  const summary = store.setSummaries[row.id]
  const wrong = Math.min(row.questionCount, summary?.mistakes ?? 0)
  return { wrong, seen: Math.min(row.questionCount, Math.max(wrong, summary?.attempted ?? 0)) }
}
const pixels = (total: number, seen: number, wrong: number) => ({
  cells: [{ tone: 'lit' as const, count: seen - wrong }, { tone: 'wrong' as const, count: wrong }, { tone: 'dark' as const, count: total - seen }],
  label: `${total} 道题，练过 ${seen} 道${wrong ? `，${wrong} 道在错题本` : ''}`,
})
function cover(row: LibraryRow) {
  if (row.questionCount) {
    const { seen, wrong } = practised(row)
    return pixels(row.questionCount, seen, wrong)
  }
  const explored = Math.min(row.knowledgeCount, store.setSummaries[row.id]?.explored ?? 0)
  return { cells: [{ tone: 'lit' as const, count: explored }, { tone: 'dark' as const, count: row.knowledgeCount - explored }], label: `${row.knowledgeCount} 个知识点，学过 ${explored} 个` }
}
const librarySum = computed(() => {
  const sums = banks.value.map(practised)
  const seen = sums.reduce((sum, item) => sum + item.seen, 0), wrong = sums.reduce((sum, item) => sum + item.wrong, 0)
  return { ...pixels(totalQuestions.value, seen, wrong), seen, wrong }
})
const localOnly = computed(() => banks.value.filter(row => row.set && !row.set.bankSync && !row.entry).length)
const filtered = computed(() => filterLibraryRows(banks.value, {
  query: query.value,
  questionType: questionType.value,
  group: selectedGroup.value,
  sortBy: sortBy.value,
}))

function resetFilters() {
  query.value = ''
  questionType.value = ''
  selectedGroup.value = ''
  search.value?.focus()
}

const syncStates = new Map<string, InstanceType<typeof BankSyncStatus>>()
function keepSyncState(id: string, state: unknown) {
  if (state) syncStates.set(id, state as InstanceType<typeof BankSyncStatus>)
  else syncStates.delete(id)
}

async function openBank(row: LibraryRow, target: OpenTarget, localOnlyOpen = false) {
  if (locked.value || account?.busy[row.id] === '正在下载') return
  opening.value = true
  openError.value = ''
  try {
    const link = row.set?.bankSync
    const newer = link && !link.pending && row.entry && link.revision !== row.entry.revision
    const set = !localOnlyOpen && (!row.set || newer) && row.entry ? await account?.pull(row.entry) : row.set
    if (!set) return
    if (store.currentSet?.id !== set.id || (store.currentSet.bankVersion ?? 1) !== (set.bankVersion ?? 1)) {
      if (!await store.openBeside(set)) await store.loadStudySet(set)
    }
    store.clearDailyTask()
    store.viewingRevisionVersion = null
    if (target === 'mistakes') {
      const enabledIds = new Set(store.enabledQuestions.map((q) => q.id))
      const mistakeIds = store.mistakes.filter((m) => !m.resolved).map((m) => m.questionId).filter((id) => enabledIds.has(id))
      if (mistakeIds.length) store.practiceMistakes(mistakeIds)
      else if (store.enabledQuestions.length) store.openPractice()
      else store.goTo(1)
    } else if (target === 'practice') store.openPractice()
    else if (target === 'preview') store.goTo(1)
    else store.openStation(target)
  } catch (error) {
    openError.value = error instanceof Error ? error.message : '无法打开题库，请重试'
  } finally {
    opening.value = false
  }
}

async function startDailyMistakes() {
  if (locked.value || !dailyOverview.value.mistakeBankIds.length) return
  opening.value = true
  openError.value = ''
  try {
    await store.startDailyTask('mistakes', dailyOverview.value.mistakeBankIds)
  } catch (error) {
    openError.value = error instanceof Error ? error.message : '无法启动今日错题巩固，请重试'
  } finally {
    opening.value = false
  }
}

async function startDailyRecite() {
  if (locked.value || !dailyOverview.value.dueBankIds.length) return
  opening.value = true
  openError.value = ''
  try {
    await store.startDailyTask('recite', dailyOverview.value.dueBankIds)
  } catch (error) {
    openError.value = error instanceof Error ? error.message : '无法启动到期知识点背诵，请重试'
  } finally {
    opening.value = false
  }
}

async function openContinueBank() {
  const id = dailyOverview.value.continueBankId
  const row = id ? banks.value.find((item) => item.id === id) : banks.value[0]
  if (!row) return
  await openBank(row, row.enabled || row.waiting ? 'practice' : row.knowledgeCount ? 'recite' : 'preview')
}

async function openDailyBankChip(bankId: string, preferred: 'mistakes' | 'recite') {
  const row = banks.value.find((item) => item.id === bankId)
  if (!row) return
  await openBank(row, preferred)
}

function openImport() {
  if (props.requestPractice) props.requestPractice()
  else if (publicStudyMode() && window.parent !== window) store.openStation('import')
  else store.goTo(0)
}

/** Files put down on the empty shelf: the import page takes them over, it shows how far they are. */
function importHere(files: File[]) {
  if (locked.value) return
  store.importMode = 'questions'
  takeFiles(store, files)
}

function triggerArchiveImport() {
  if (locked.value) return
  openError.value = ''
  archiveNotice.value = ''
  archiveInput.value?.click()
}

async function onArchiveFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || locked.value) return
  openError.value = ''
  archiveNotice.value = ''
  try {
    const imported = await store.importBankArchiveFile(file)
    archiveNotice.value = `已导入题库「${imported.title}」（${imported.questions.length} 题）`
  } catch (error) {
    openError.value = error instanceof Error ? error.message : '导入题库包失败，请重试'
  }
}

async function exportBank(set: StudySet) {
  if (locked.value) return
  openError.value = ''
  archiveNotice.value = ''
  try {
    const fileName = await store.exportStudySet(set.id)
    archiveNotice.value = `已导出题库包：${fileName}`
  } catch (error) {
    openError.value = error instanceof Error ? error.message : '导出题库失败，请重试'
  }
}

async function openEdit(mode: EditAction, set: StudySet, event: MouseEvent) {
  if (locked.value || dialog.value?.open) return
  opener = event.currentTarget as HTMLElement
  action.value = { mode, set }
  title.value = set.title
  groupInput.value = set.group ?? ''
  dialogError.value = ''
  await nextTick()
  dialog.value?.showModal()
}

function closeEdit() {
  if (!saving.value) dialog.value?.close()
}

function afterClose() {
  action.value = null
  if (opener?.isConnected) opener.focus({ preventScroll: true })
  else search.value?.focus({ preventScroll: true })
  opener = null
}

async function submitEdit() {
  if (!action.value || locked.value) return
  const { mode, set } = action.value
  const updatedTitle = title.value.trim()
  if (mode === 'rename' && !updatedTitle) {
    dialogError.value = '请输入题库名称'
    return
  }
  saving.value = true
  dialogError.value = ''
  try {
    if (mode === 'rename') await store.renameStudySet(set.id, updatedTitle, groupInput.value)
    else await store.deleteStudySet(set.id)
    dialog.value?.close()
  } catch (error) {
    dialogError.value = error instanceof Error ? error.message : '未能保存，请重试'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="library-page" :class="{ 'library-page--account': account }">
    <header class="page-head">
      <div>
        <h1>我的题库</h1>
        <p class="muted">{{ banks.length }} 个题库 · {{ totalQuestions }} 道题</p>
      </div>
      <input ref="archiveInput" type="file" accept=".json,application/json" hidden @change="onArchiveFileChange" />
      <div class="page-head__actions">
        <button v-if="!narrow" class="btn-outline" type="button" :disabled="locked" @click="triggerArchiveImport"><FileJson :size="16" aria-hidden="true" />导入题库包</button>
        <button class="btn-dark" type="button" @click="openImport"><Upload :size="16" aria-hidden="true" />{{ requestPractice ? '导入资料' : '导入文件' }}</button>
      </div>
    </header>

    <section v-if="narrow && today.length" class="today ink" aria-label="今日任务">
      <button v-for="line in today" :key="line.action" type="button" :disabled="locked" @click="line.go()"><span class="pixel">{{ line.title }}</span><b>{{ line.action }}</b></button>
    </section>
    <section v-else-if="!narrow && store.recentSets.length" class="plate plate--wide ink" aria-label="今日任务">
      <div class="plate__main">
        <template v-if="dailyOverview.totalTasks > 0">
          <p class="plate__label pixel">今日任务</p>
          <h2 class="plate__title pixel">
            <template v-if="dailyOverview.totalMistakes && dailyOverview.totalDue">
              {{ dailyOverview.totalMistakes }} 道错题待巩固 · {{ dailyOverview.totalDue }} 个知识点到期
            </template>
            <template v-else-if="dailyOverview.totalMistakes">
              {{ dailyOverview.totalMistakes }} 道待巩固错题
            </template>
            <template v-else>
              {{ dailyOverview.totalDue }} 个到期知识点待背诵
            </template>
          </h2>
          <p class="muted small">汇总全部 {{ dailyOverview.items.length }} 个题库，一键按优先级顺序开练</p>
          <div v-if="dailyOverview.items.length > 1" class="today__banks" role="list" aria-label="涉及题库">
            <button
              v-for="item in dailyOverview.items.slice(0, 6)"
              :key="item.id"
              type="button"
              class="daily-chip"
              :disabled="locked"
              @click="openDailyBankChip(item.id, item.mistakes ? 'mistakes' : 'recite')"
            >
              <span class="daily-chip__title">{{ item.title }}</span>
              <span v-if="item.mistakes" class="daily-chip__badge">{{ item.mistakes }} 错</span>
              <span v-if="item.due" class="daily-chip__badge">{{ item.due }} 到期</span>
            </button>
            <span v-if="dailyOverview.items.length > 6" class="muted small">等 {{ dailyOverview.items.length }} 个题库</span>
          </div>
          <div class="plate__actions">
            <button v-if="dailyOverview.totalMistakes" type="button" class="btn-dark" :disabled="locked" @click="startDailyMistakes">
              <Swords :size="16" aria-hidden="true" /><span>开始今日错题巩固</span>
            </button>
            <button v-if="dailyOverview.totalDue" type="button" :class="dailyOverview.totalMistakes ? 'btn-outline' : 'btn-dark'" :disabled="locked" @click="startDailyRecite">
              <BrainCircuit :size="16" aria-hidden="true" /><span>到期知识点背诵</span>
            </button>
          </div>
        </template>
        <template v-else>
          <p class="plate__label pixel">今日任务已清空</p>
          <p v-if="continueRow" class="plate__title pixel">{{ continueRow.title }}</p>
          <p class="muted small">暂无待巩固错题或到期知识点，可以继续自由刷题。</p>
          <div v-if="dailyOverview.continueBankId" class="plate__actions">
            <button type="button" class="btn-dark" :disabled="locked" @click="openContinueBank"><Swords :size="16" aria-hidden="true" /> 继续练习</button>
          </div>
        </template>
      </div>
      <div class="plate__sum pixel">
        <p class="plate__figure"><strong>{{ totalQuestions || totalKnowledge }}</strong><span>{{ totalQuestions ? '道题' : '个知识点' }}</span></p>
        <QuestionPixels v-if="totalQuestions" :cells="librarySum.cells" :width="360" :height="86" :largest="36" :label="librarySum.label" />
        <p v-if="totalQuestions" class="plate__legend"><span>练过 {{ librarySum.seen }}</span><span v-if="librarySum.wrong" class="text-alert">错题 {{ librarySum.wrong }}</span></p>
      </div>
    </section>

    <AccountBanksBar v-if="account && !narrow" :local-only="localOnly" />
    <p v-if="openError" class="banner banner--error" role="alert">{{ openError }}</p>
    <p v-else-if="archiveNotice" class="banner" role="status">{{ archiveNotice }}</p>

    <template v-if="banks.length">
      <div v-if="groupInfo.groups.length" class="library-groups" role="tablist" aria-label="按分组筛选题库">
        <button type="button" role="tab" class="group-pill" :aria-selected="selectedGroup === ''" @click="selectedGroup = ''">
          全部 <small>{{ banks.length }}</small>
        </button>
        <button
          v-for="item in groupInfo.groups"
          :key="item.name"
          type="button"
          role="tab"
          class="group-pill"
          :aria-selected="selectedGroup === item.name"
          @click="selectedGroup = item.name"
        >
          <Folder :size="13" aria-hidden="true" />
          {{ item.name }} <small>{{ item.count }}</small>
        </button>
        <button
          v-if="groupInfo.ungroupedCount"
          type="button"
          role="tab"
          class="group-pill"
          :aria-selected="selectedGroup === UNGROUPED_FILTER"
          @click="selectedGroup = UNGROUPED_FILTER"
        >
          未分组 <small>{{ groupInfo.ungroupedCount }}</small>
        </button>
      </div>

      <div v-if="(narrow ? banks.length > 5 : !account || banks.length > 1) || query || questionType || selectedGroup" role="search" aria-label="题库筛选" class="library-filters">
        <label class="library-search">
          <Search :size="17" aria-hidden="true" />
          <input ref="search" v-model="query" type="search" aria-label="搜索题库" :placeholder="narrow ? '搜索题库' : '搜索题库、分组或来源文件'" />
        </label>
        <StudyFilter v-model="questionType" label="筛选题型" :options="filters"><ListFilter :size="16" aria-hidden="true" /></StudyFilter>
        <StudyFilter v-model="sortBy" label="排序" :options="sortOptions"><ArrowDownWideNarrow :size="16" aria-hidden="true" /></StudyFilter>
      </div>

      <p v-if="query || questionType || selectedGroup" class="library-result-count muted small" aria-live="polite">{{ filtered.length }} 个匹配题库</p>

      <ul v-if="filtered.length" class="library-banks" aria-label="已保存的题库">
        <li v-for="row in filtered" :key="row.id" class="library-bank">
          <template v-if="narrow">
            <div class="library-bank__cover ink"><QuestionPixels v-bind="cover(row)" :width="30" :height="30" :largest="13" /></div>
            <div class="library-bank__text">
              <h2><button type="button" :disabled="locked" :title="inspecting(row) ? '查看进度' : '查看题目'" @click="openBank(row, hasPreview(row) ? 'preview' : 'recite')">{{ row.title }}</button></h2>
              <div class="library-bank__meta">
                <span v-if="row.questionCount && !inspecting(row)">{{ amount(row) }}</span>
                <span v-if="row.knowledgeCount">{{ row.knowledgeCount }} 个知识点</span>
                <span v-if="store.setSummaries[row.id]?.mistakes" class="text-alert">{{ store.setSummaries[row.id].mistakes }} 道错题</span>
                <BankSyncStatus v-if="account" :id="row.id" :ref="state => keepSyncState(row.id, state)" brief :set="row.set" :entry="row.entry" :disabled="locked"
                  @open-local="openBank(row, row.enabled ? 'practice' : row.questionCount ? 'preview' : 'graph', true)" />
              </div>
            </div>
            <div class="library-bank__actions" role="group" :aria-label="row.title + '操作'">
              <button v-if="row.questionCount && !inspecting(row)" type="button" class="library-bank__go" :disabled="locked || !(row.enabled || row.waiting)" @click="openBank(row, 'practice')">练习</button>
              <button v-else-if="row.knowledgeCount" type="button" class="library-bank__go" :disabled="locked" @click="openBank(row, 'recite')">背诵</button>
              <MoreMenu :disabled="locked">
                <button v-if="row.knowledgeCount && row.questionCount" type="button" @click="openBank(row, 'recite')"><BrainCircuit :size="16" aria-hidden="true" />背诵</button>
                <button v-if="store.setSummaries[row.id]?.mistakes && row.enabled" type="button" @click="openBank(row, 'mistakes')"><Swords :size="16" aria-hidden="true" />重练 {{ store.setSummaries[row.id].mistakes }} 道错题</button>
                <button v-if="hasPreview(row)" type="button" @click="openBank(row, 'preview')"><List :size="16" aria-hidden="true" />{{ inspecting(row) ? '查看进度' : '查看题目' }}</button>
                <button v-if="row.knowledgeCount" type="button" @click="openBank(row, 'graph')"><Network :size="16" aria-hidden="true" />知识图谱</button>
                <button v-if="requestPractice && row.knowledgeCount" type="button" @click="openBank(row, 'memory')"><ChartNoAxesCombined :size="16" aria-hidden="true" />记忆曲线</button>
                <button v-if="account && row.entry" type="button" @click="syncStates.get(row.id)?.manage()"><CloudCog :size="16" aria-hidden="true" />管理同步</button>
                <template v-if="row.set">
                  <button type="button" :disabled="inspecting(row)" @click="exportBank(row.set)"><Download :size="16" aria-hidden="true" />导出题库包</button>
                  <button type="button" @click="openEdit('rename', row.set, $event)"><SquarePen :size="16" aria-hidden="true" />重命名与分组</button>
                  <button type="button" class="text-alert" :disabled="!!account?.busy[row.id]" @click="openEdit('delete', row.set, $event)"><Trash2 :size="16" aria-hidden="true" />删除题库</button>
                </template>
              </MoreMenu>
            </div>
            <ImportOrganizationStatus v-if="row.set?.aiOrganization" :organization="row.set.aiOrganization" :inspected-document="row.set.inspectedDocument" @retry="store.retryAiOrganization(row.id)" />
          </template>
          <template v-else>
            <div class="library-bank__cover ink">
              <QuestionPixels v-bind="cover(row)" :width="80" :height="80" :largest="32" />
            </div>
            <div class="library-bank__top">
              <div class="library-bank__text">
                <div class="library-bank__title-row">
                  <h2>{{ row.title }}</h2>
                  <span v-if="row.group" class="bank-group-tag"><Folder :size="12" aria-hidden="true" />{{ row.group }}</span>
                </div>
                <p class="muted small" :title="row.sourceFile">{{ row.sourceFile }}</p>
              </div>
            </div>

            <div class="library-bank__details small">
              <span v-if="!inspecting(row)">{{ amount(row) }}<template v-if="(row.set?.bankVersion ?? 1) > 1"> · v{{ row.set?.bankVersion }}</template></span>
              <span v-if="row.knowledgeCount">{{ row.knowledgeCount }} 个知识点</span>
              <span v-if="!row.set && row.entry?.imageCount">{{ row.entry.imageCount }} 张题图</span>
              <span v-if="store.setSummaries[row.id]?.attempted" class="muted">已练 {{ store.setSummaries[row.id].attempted }} 题</span>
              <button
                v-if="store.setSummaries[row.id]?.mistakes && row.enabled"
                type="button"
                class="status-pill status-pill--warn"
                :disabled="locked"
                @click="openBank(row, 'mistakes')"
              >{{ store.setSummaries[row.id].mistakes }} 道错题</button>
              <button
                v-if="store.setSummaries[row.id]?.due && row.knowledgeCount"
                type="button"
                class="status-pill status-pill--due"
                :disabled="locked"
                @click="openBank(row, 'recite')"
              >{{ store.setSummaries[row.id].due }} 个到期</button>
              <time class="muted" :datetime="new Date(row.updatedAt).toISOString()">
                <template v-if="store.setSummaries[row.id]?.lastAttemptAt">上次练于 {{ shortDateFormatter.format(store.setSummaries[row.id].lastAttemptAt!) }}</template>
                <template v-else>更新于 {{ dateFormatter.format(row.updatedAt) }}</template>
              </time>
            </div>
            <div v-if="row.tags.length" class="library-bank__tags">
              <span v-for="type in row.tags.slice(0, 3)" :key="type" class="level-tag">{{ QUESTION_TYPE_LABELS[type] }}</span>
              <span v-if="row.tags.length > 3" class="muted small">等 {{ row.tags.length }} 类</span>
            </div>

            <ImportNotices v-if="row.set" :warnings="row.set.importWarnings" />
            <ImportOrganizationStatus v-if="row.set?.aiOrganization" :organization="row.set.aiOrganization" :inspected-document="row.set.inspectedDocument" @retry="store.retryAiOrganization(row.id)" />
            <BankSyncStatus v-if="account" :id="row.id" :set="row.set" :entry="row.entry" :disabled="locked"
              @open-local="openBank(row, row.enabled ? 'practice' : row.questionCount ? 'preview' : 'graph', true)" />

            <div class="library-bank__actions" role="group" :aria-label="row.title + '操作'">
              <button v-if="hasPreview(row)" type="button" class="btn-ghost"
                :disabled="locked" :title="inspecting(row) ? '查看进度' : '查看题目'" @click="openBank(row, 'preview')">
                <List :size="16" aria-hidden="true" /><span>{{ inspecting(row) ? '查看进度' : '查看题目' }}</span>
              </button>
              <button v-if="row.knowledgeCount && (requestPractice || (!row.questionCount && !row.set?.ocr?.pages.length))" type="button" class="btn-ghost"
                :disabled="locked" :title="requestPractice ? '知识图谱' : '打开图谱'" @click="openBank(row, 'graph')">
                <Network :size="16" aria-hidden="true" /><span>{{ requestPractice ? '知识图谱' : '打开图谱' }}</span>
              </button>
              <button v-if="requestPractice && row.knowledgeCount" type="button" class="btn-ghost" :disabled="locked" title="记忆曲线" @click="openBank(row, 'memory')"><ChartNoAxesCombined :size="16" aria-hidden="true" /><span>记忆曲线</span></button>
              <button v-if="row.knowledgeCount" type="button" :class="[!row.questionCount ? 'btn-dark library-action--primary' : 'btn-ghost']" :disabled="locked" title="背诵" @click="openBank(row, 'recite')"><BrainCircuit :size="16" aria-hidden="true" /><span>背诵</span></button>
              <button v-if="row.questionCount" type="button" :class="[account ? 'btn-dark' : 'btn-ghost', 'library-action--primary']" :disabled="locked || !(row.enabled || row.waiting)" title="练习" @click="openBank(row, 'practice')"><Swords :size="16" aria-hidden="true" /><span>练习</span></button>
              <div v-if="row.set" class="library-bank__manage">
                <BackupBank :set="row.set" :disabled="locked" @error="openError = $event" />
                <button type="button" class="icon-btn icon-btn--flat" aria-label="导出题库" title="导出题库 (.frameseek.json)" :disabled="locked || inspecting(row)" @click="exportBank(row.set)"><Download :size="16" aria-hidden="true" /></button>
                <button type="button" class="icon-btn icon-btn--flat" aria-label="重命名与分组" title="重命名与分组" :disabled="locked" @click="openEdit('rename', row.set, $event)"><SquarePen :size="16" aria-hidden="true" /></button>
                <button type="button" class="icon-btn icon-btn--flat" aria-label="删除题库" title="删除题库" :disabled="locked || !!account?.busy[row.id]" @click="openEdit('delete', row.set, $event)"><Trash2 :size="16" aria-hidden="true" /></button>
              </div>
            </div>
          </template>
        </li>
      </ul>

      <div v-else class="card empty-panel">
        <h2>没有找到匹配的题库</h2>
        <button class="btn-outline" type="button" @click="resetFilters">清除筛选</button>
      </div>
    </template>

    <p v-else-if="account?.loading" class="muted" role="status">正在读取账号题库…</p>
    <div v-else class="library-empty">
      <h2>还没有题库</h2>
      <p class="muted">上传现成题库，或从讲义、笔记生成练习。</p>
      <FileDrop :busy="store.importing || store.submitting" :why="store.submitting ? '上一轮正在判分，完成后再选文件' : undefined" mode="questions" @files="importHere" />
      <p v-if="account && !account.message" class="muted small">其他设备上已有题库？在原浏览器登录同一账号，打开「我的题库」点「同步到账号」，再回到这里刷新题库。</p>
    </div>

    <footer v-if="narrow" class="library-foot">
      <AccountBanksBar v-if="account" :local-only="localOnly" brief />
      <button class="btn-ghost" type="button" :disabled="locked" @click="triggerArchiveImport"><FileJson :size="16" aria-hidden="true" />导入题库包</button>
    </footer>

    <dialog
      ref="dialog"
      class="library-dialog"
      aria-labelledby="library-dialog-title"
      @click.self="closeEdit"
      @close="afterClose"
      @cancel="saving && $event.preventDefault()"
    >
      <form v-if="action" class="library-dialog__form" @submit.prevent="submitEdit">
        <header class="library-dialog__head">
          <h2 id="library-dialog-title">{{ action.mode === 'rename' ? '编辑题库信息' : '删除题库' }}</h2>
          <button type="button" class="icon-btn icon-btn--flat" aria-label="关闭" :disabled="saving" @click="closeEdit"><X :size="17" aria-hidden="true" /></button>
        </header>
        <template v-if="action.mode === 'rename'">
          <label class="library-dialog__label">
            <span>题库名称</span>
            <input v-model="title" maxlength="120" required autofocus :disabled="saving" />
          </label>
          <label class="library-dialog__label">
            <span>分组标签（可选）</span>
            <input
              v-model="groupInput"
              maxlength="40"
              list="library-group-suggestions"
              placeholder="如：高数、英语、计算机（留空不分组）"
              :disabled="saving"
            />
            <datalist id="library-group-suggestions">
              <option v-for="name in groupSuggestions" :key="name" :value="name" />
            </datalist>
          </label>
        </template>
        <p v-else class="muted">删除「{{ action.set.title }}」会移除本机保存的题目、作答记录与错题。<template v-if="action.set.bankSync">已同步的账号副本不受影响。</template></p>
        <p v-if="dialogError" class="error-line" role="alert">{{ dialogError }}</p>
        <footer class="library-dialog__foot">
          <button class="btn-outline" type="button" :autofocus="action.mode === 'delete'" :disabled="saving" @click="closeEdit">取消</button>
          <button class="btn-dark" :class="{ 'library-dialog__delete': action.mode === 'delete' }" type="submit" :disabled="locked">
            {{ saving ? '处理中…' : action.mode === 'rename' ? '保存' : '确认删除' }}
          </button>
        </footer>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.today__banks { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 24px; margin-top: 14px; }
.library-empty { display: grid; gap: 6px; }
.library-empty .file-drop { margin-top: 14px; }
.library-empty > .small { max-width: 46em; margin-top: 10px; }
.daily-chip { display: inline-flex; align-items: baseline; gap: 8px; max-width: 100%; min-height: 32px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 13px; }
.daily-chip__title { max-width: 14rem; overflow: hidden; color: var(--ink); font-size: 14px; text-decoration: underline; text-decoration-color: var(--line-strong); text-overflow: ellipsis; text-underline-offset: 5px; white-space: nowrap; }
.daily-chip:hover:not(:disabled) .daily-chip__title { text-decoration-color: currentColor; }
.daily-chip__badge { font-variant-numeric: tabular-nums; }

.library-groups { display: flex; flex-wrap: wrap; gap: 0 24px; margin-bottom: 8px; }
.group-pill { position: relative; display: inline-flex; align-items: center; gap: 6px; min-height: 40px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 15px; }
.group-pill > svg { display: none; }
.group-pill small { color: var(--faint); font-size: 12px; font-variant-numeric: tabular-nums; }
.group-pill:hover, .group-pill[aria-selected='true'] { color: var(--ink); }
.group-pill[aria-selected='true'] { font-weight: 600; }
.group-pill[aria-selected='true']::after { content: ''; position: absolute; right: 0; bottom: 4px; left: 0; height: 2px; background: currentColor; }

/* The line you search on is the first line of the list. */
.library-filters { display: flex; align-items: center; gap: 28px; border-bottom: 1px solid var(--ink); }
.library-search { display: flex; flex: 1; align-items: center; gap: 12px; min-width: 0; height: 54px; color: var(--muted); }
.library-search svg { flex: none; }
.library-search input { flex: 1; min-width: 0; height: 100%; border: 0; }
.library-search input:focus { box-shadow: none; }
.library-filters:focus-within { box-shadow: 0 1px 0 var(--ink); }
.library-result-count { margin-top: 12px; }
.library-page > .banner { margin-bottom: 16px; }

.library-banks { container: banks / inline-size; margin: 0; padding: 0; list-style: none; }
.library-bank { display: grid; grid-template-columns: 104px minmax(0, 1fr); align-content: start; column-gap: 26px; padding: 20px 0; border-bottom: 1px solid var(--line); }
.library-bank > * { grid-column: 2; }
.library-bank > .library-bank__cover { grid-row: 1 / span 9; grid-column: 1; margin: 0; }
.library-bank > * + * { margin-top: 8px; }
.library-page:not(:has(.library-filters)) .library-banks { border-top: 1px solid var(--ink); }
/* The cover of a bank is made of its questions. */
.library-bank__cover { display: grid; place-items: center; width: 104px; height: 104px; border-radius: var(--radius); }
.library-bank__title-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 14px; }
.library-bank__text h2 { overflow-wrap: anywhere; }
.library-bank__text p { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bank-group-tag { color: var(--muted); font-size: 13px; }
.bank-group-tag svg { display: none; }
.library-bank__details { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 18px; font-size: 14px; }
.library-bank__tags { display: flex; flex-wrap: wrap; gap: 0 14px; }
.status-pill { padding: 0; border: 0; background: none; font-size: 14px; text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 5px; }
.status-pill:not(:disabled):hover { text-decoration-color: currentColor; }
.library-bank__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0 22px; }
.library-bank__actions > button { color: var(--ink); font-size: 15px; text-decoration: underline; text-decoration-color: var(--line-strong); text-decoration-thickness: 1px; }
.library-bank__actions > button:not(:disabled):hover { text-decoration-color: currentColor; }
.library-bank__actions > button:is(.btn-dark) { text-decoration: none; }
.library-bank__actions > button svg { display: none; }
.library-action--primary { order: -1; }
.library-bank__actions > .btn-ghost.library-action--primary { font-weight: 600; }
.library-bank__manage { display: flex; flex-basis: 100%; margin-left: -9px; }
@container banks (min-width: 52rem) {
  .library-bank { grid-template-columns: 104px minmax(0, calc(var(--anchor) - 130px)) minmax(0, 1fr); column-gap: 0; }
  .library-bank > :not(.library-bank__cover) { margin-right: 48px; margin-left: 26px; }
  .library-bank > .library-bank__cover { margin-right: 0; }
  .library-bank > .library-bank__actions.library-bank__actions { grid-row: 1 / span 9; grid-column: 3; align-content: start; margin: -5px 0 0 26px; }
}

.library-dialog__form { display: grid; gap: 22px; }
.library-dialog__label { display: grid; gap: 2px; color: var(--faint); font-size: 13px; }
.library-dialog__form p { overflow-wrap: anywhere; }
.library-dialog__head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.library-dialog__foot { display: flex; align-items: center; justify-content: flex-end; gap: 24px; }
.library-dialog__foot .btn-outline { text-decoration: none; }
.library-dialog__delete { background: var(--alert); color: var(--float); }
.library-dialog__delete:not(:disabled):hover { background: color-mix(in srgb, var(--alert) 86%, var(--ink)); }

/* A phone: the shelf itself on the first screen. A bank is one row, all of it to press; what one does
   with it now and then is behind the three dots, what concerns the whole shelf under the list. */
@media (max-width: 760px) {
  .library-page { padding-block: 16px 32px; }
  .library-page > .page-head { flex-wrap: nowrap; align-items: center; gap: 12px; margin-bottom: 14px; }
  .library-page > .page-head p { margin-top: 0; font-size: 13px; }
  .today { margin-bottom: 8px; }
  .today button { display: flex; align-items: center; justify-content: space-between; gap: 16px; width: 100%; min-height: 50px; padding: 0 16px; border: 0; background: none; text-align: left; }
  .today button + button { border-top: 1px solid var(--line); }
  .today span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .today span::before { content: '>'; margin-right: 10px; color: var(--signal-lit); }
  .today b { flex: none; color: var(--signal-lit); font-size: 15px; font-weight: 600; }
  .library-groups { flex-wrap: nowrap; margin-bottom: 0; overflow-x: auto; scrollbar-width: none; }
  .group-pill { flex: none; min-height: 44px; }
  .library-filters { gap: 4px; }
  .library-search { height: 48px; }
  .library-filters :deep(.study-filter) { justify-content: center; width: 44px; height: 44px; }
  .library-filters :deep(:is(.study-filter__text, .study-filter__chevron)) { display: none; }

  .library-page:not(:has(.library-filters)) .library-banks { border-top: 0; }
  .library-bank { position: relative; grid-template-columns: 44px minmax(0, 1fr) auto; align-items: center; column-gap: 12px; padding: 12px 0; }
  .library-bank > .library-bank__cover, .library-bank > *, .library-bank > * + * { grid-row: auto; grid-column: auto; margin-top: 0; }
  .library-bank__cover { width: 44px; height: 44px; border-radius: 10px; }
  .library-bank h2 { font-size: 16px; line-height: 1.4; text-wrap: pretty; }
  .library-bank h2 button { display: block; padding: 0; border: 0; background: none; font-weight: 600; text-align: left; }
  .library-bank h2 button::after { content: ''; position: absolute; inset: 0; }
  .library-bank__meta { display: flex; flex-wrap: wrap; gap: 0 10px; color: var(--muted); font-size: 13px; line-height: 1.55; }
  .library-bank__meta :deep(button), .library-bank__actions, .library-bank > .organization-status { position: relative; z-index: 1; }
  .library-bank__actions { flex-wrap: nowrap; gap: 0; margin-right: -10px; }
  .library-bank__actions:focus-within { z-index: 2; }
  .library-bank__actions > .library-bank__go { min-width: 48px; height: 44px; padding: 0 8px; border: 0; background: none; color: var(--signal-text); font-weight: 600; text-decoration: none; }
  .library-bank > .organization-status { grid-column: 2 / -1; margin-top: 6px; }
  .library-foot { display: grid; justify-items: start; margin-top: 20px; }
  .library-foot > .account-banks { width: 100%; }
  .library-foot > .btn-ghost { height: 44px; font-size: 14px; }
}
</style>
