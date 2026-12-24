<script setup lang="ts">
import { accountBanksEnabled, publicStudyMode } from '../services/studyIdentity'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ArrowDownWideNarrow, BrainCircuit, ChartNoAxesCombined, Download, Ellipsis, FileJson, Folder, ListFilter, List, Network, RefreshCw, Search, SquarePen, Swords, Trash2, Upload, X } from 'lucide-vue-next'
import BankSyncStatus from '../components/BankSyncStatus.vue'
import { useAccountBanks } from '../stores/accountBanks'
import type { BankEntry } from '../services/db/accountBanks'
import BackupBank from '../components/BackupBank.vue'
import ImportNotices from '../components/ImportNotices.vue'
import ImportOrganizationStatus from '../components/ImportOrganizationStatus.vue'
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
import { useReviewStore } from '../stores/review'
import { QUESTION_TYPES, type QuestionType, type StudySet } from '../types'

type OpenTarget = 'preview' | 'practice' | 'recite' | 'graph' | 'memory' | 'mistakes'
type EditAction = 'rename' | 'delete'

const props = defineProps<{ requestPractice?: () => void }>()
const store = useReviewStore()
const account = accountBanksEnabled() ? useAccountBanks() : null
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
}

const banks = computed(() => {
  const remote = new Map(account?.items.map(item => [item.id, item]))
  const rows: LibraryRow[] = store.recentSets.map((set) => {
    const entry = remote.get(set.id)
    remote.delete(set.id)
    const typeCounts = new Map<QuestionType, number>()
    let enabled = 0
    for (const question of set.questions) {
      if (QUESTION_TYPE_LABELS[question.type]) typeCounts.set(question.type, (typeCounts.get(question.type) ?? 0) + 1)
      if (isPracticeQuestion(question, set.origin)) enabled++
    }
    const tags = [...typeCounts.entries()].sort(([, a], [, b]) => b - a).map(([type]) => type)
    const group = normalizeBankGroup(set.group)
    return {
      set, entry, enabled, tags, id: set.id, title: set.title, ...(group ? { group } : {}),
      sourceFile: set.sourceFile,
      updatedAt: Math.max(set.updatedAt, entry?.updatedAt ?? 0),
      questionCount: set.questions.length, knowledgeCount: set.knowledge?.length ?? 0,
    }
  })
  for (const entry of remote.values()) {
    rows.push({ ...entry, entry, enabled: entry.practiceCount, tags: entry.types })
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

function closeDetailsMenu(event: Event) {
  const details = (event.currentTarget as HTMLElement | null)?.closest('details')
  if (details) details.open = false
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
      await store.loadStudySet(set)
    }
    store.clearDailyTask()
    store.viewingRevisionVersion = null
    if (target === 'mistakes') {
      const enabledIds = new Set(store.enabledQuestions.map((q) => q.id))
      const mistakeIds = store.mistakes.filter((m) => !m.resolved).map((m) => m.questionId).filter((id) => enabledIds.has(id))
      if (mistakeIds.length) store.practiceMistakes(mistakeIds)
      else if (store.enabledQuestions.length) store.openPractice()
      else store.goTo(1)
    } else if (target === 'practice' && store.enabledQuestions.length) store.openPractice()
    else if (target === 'practice') store.goTo(1)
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
  await openBank(row, row.enabled ? 'practice' : row.knowledgeCount ? 'recite' : 'preview')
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
      <div v-if="banks.length || account?.loading" class="page-head__actions">
        <button class="btn-outline" type="button" :disabled="locked" aria-label="导入题库包" @click="triggerArchiveImport"><FileJson :size="16" aria-hidden="true" /><span>导入题库包</span><small>题库包</small></button>
        <button class="btn-dark" type="button" :aria-label="requestPractice ? '导入资料' : '导入文件'" @click="openImport"><Upload :size="16" aria-hidden="true" /><span>{{ requestPractice ? '导入资料' : '导入文件' }}</span><small>导入</small></button>
      </div>
    </header>

    <section v-if="store.recentSets.length" class="plate plate--wide ink" aria-label="今日任务">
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

    <div v-if="account" class="account-banks">
      <label class="check"><input v-model="store.syncNewBanks" type="checkbox" :disabled="store.importing" /> 同步新题库到账号</label>
      <button type="button" class="btn-ghost" :disabled="account.loading" @click="account.refresh()">
        <RefreshCw :size="15" :class="{ spin: account.loading }" aria-hidden="true" />
        {{ account.loading ? '正在刷新' : '刷新题库' }}
      </button>
      <p v-if="account.loaded && !account.message && localOnly" class="muted small">
        {{ localOnly }} 套题库仅存本机。点对应题库的「同步到账号」，就能在其他设备打开。
      </p>
      <p v-else class="muted small">{{ store.syncNewBanks ? '用同一账号跨设备同步题库、作答进度、错题本与记忆曲线。' : '新题库仅存本机，已同步的题库继续更新。' }}</p>
      <p v-if="account.message" class="small text-alert" role="alert">{{ account.message }} 已下载的题库仍可练习。</p>
    </div>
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

      <div v-if="!account || banks.length > 1 || query || questionType || selectedGroup" role="search" aria-label="题库筛选" class="library-filters">
        <label class="library-search">
          <Search :size="17" aria-hidden="true" />
          <input ref="search" v-model="query" type="search" aria-label="搜索题库" placeholder="搜索题库、分组或来源文件" />
        </label>
        <StudyFilter v-model="questionType" label="筛选题型" :options="filters"><ListFilter :size="16" aria-hidden="true" /></StudyFilter>
        <StudyFilter v-model="sortBy" label="排序" :options="sortOptions"><ArrowDownWideNarrow :size="16" aria-hidden="true" /></StudyFilter>
      </div>

      <p v-if="query || questionType || selectedGroup" class="library-result-count muted small" aria-live="polite">{{ filtered.length }} 个匹配题库</p>

      <ul v-if="filtered.length" class="library-banks" aria-label="已保存的题库">
        <li v-for="row in filtered" :key="row.id" class="library-bank">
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
            <span v-if="!row.set?.inspectedDocument || row.set.aiOrganization?.status === 'complete'">{{ row.questionCount }} 道题<template v-if="row.enabled !== row.questionCount"> · {{ row.enabled }} 道可练</template><template v-if="(row.set?.bankVersion ?? 1) > 1"> · v{{ row.set?.bankVersion }}</template></span>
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
            <button v-if="row.questionCount || row.set?.ocr?.pages.length || row.set?.aiOrganization" type="button" class="btn-ghost library-action--secondary"
              :disabled="locked" :title="row.set?.inspectedDocument && row.set.aiOrganization?.status !== 'complete' ? '查看进度' : '查看题目'" @click="openBank(row, 'preview')">
              <List :size="16" aria-hidden="true" /><small aria-hidden="true">{{ row.set?.inspectedDocument && row.set.aiOrganization?.status !== 'complete' ? '进度' : '题目' }}</small><span>{{ row.set?.inspectedDocument && row.set.aiOrganization?.status !== 'complete' ? '查看进度' : '查看题目' }}</span>
            </button>
            <button v-if="row.knowledgeCount && (requestPractice || (!row.questionCount && !row.set?.ocr?.pages.length))" type="button" class="btn-ghost library-action--desktop"
              :disabled="locked" :title="requestPractice ? '知识图谱' : '打开图谱'" @click="openBank(row, 'graph')">
              <Network :size="16" aria-hidden="true" /><small aria-hidden="true">图谱</small><span>{{ requestPractice ? '知识图谱' : '打开图谱' }}</span>
            </button>
            <button v-if="requestPractice && row.knowledgeCount" type="button" class="btn-ghost library-action--desktop" :disabled="locked" title="记忆曲线" @click="openBank(row, 'memory')"><ChartNoAxesCombined :size="16" aria-hidden="true" /><small aria-hidden="true">曲线</small><span>记忆曲线</span></button>
            <button v-if="row.knowledgeCount" type="button" :class="[!row.questionCount ? 'btn-dark library-action--primary' : 'btn-ghost library-action--secondary']" :disabled="locked" title="背诵" @click="openBank(row, 'recite')"><BrainCircuit :size="16" aria-hidden="true" /><small aria-hidden="true">背诵</small><span>背诵</span></button>
            <button v-if="row.questionCount" type="button" :class="[account ? 'btn-dark' : 'btn-ghost', 'library-action--primary']" :disabled="locked || !row.enabled" title="练习" @click="openBank(row, 'practice')"><Swords :size="16" aria-hidden="true" /><small aria-hidden="true">练习</small><span>练习</span></button>
            <div v-if="row.set" class="library-bank__manage library-action--desktop">
              <BackupBank :set="row.set" :disabled="locked" @error="openError = $event" />
              <button type="button" class="icon-btn icon-btn--flat" aria-label="导出题库" title="导出题库 (.frameseek.json)" :disabled="locked || (row.set?.inspectedDocument && row.set.aiOrganization?.status !== 'complete')" @click="exportBank(row.set)"><Download :size="16" aria-hidden="true" /></button>
              <button type="button" class="icon-btn icon-btn--flat" aria-label="重命名与分组" title="重命名与分组" :disabled="locked" @click="openEdit('rename', row.set, $event)"><SquarePen :size="16" aria-hidden="true" /></button>
              <button type="button" class="icon-btn icon-btn--flat" aria-label="删除题库" title="删除题库" :disabled="locked || !!account?.busy[row.id]" @click="openEdit('delete', row.set, $event)"><Trash2 :size="16" aria-hidden="true" /></button>
            </div>
            <details v-if="row.set || row.knowledgeCount" class="library-bank__more">
              <summary class="btn-ghost library-more__trigger" aria-label="更多操作">
                <Ellipsis :size="16" aria-hidden="true" />
                <span>更多</span>
              </summary>
              <div class="library-more__menu card">
                <button v-if="row.knowledgeCount" type="button" class="library-more__item" :disabled="locked" @click="closeDetailsMenu($event); openBank(row, 'graph')">
                  <Network :size="15" aria-hidden="true" /> 知识图谱
                </button>
                <button v-if="requestPractice && row.knowledgeCount" type="button" class="library-more__item" :disabled="locked" @click="closeDetailsMenu($event); openBank(row, 'memory')">
                  <ChartNoAxesCombined :size="15" aria-hidden="true" /> 记忆曲线
                </button>
                <button v-if="row.set" type="button" class="library-more__item" :disabled="locked || (row.set?.inspectedDocument && row.set.aiOrganization?.status !== 'complete')" @click="closeDetailsMenu($event); exportBank(row.set)">
                  <Download :size="15" aria-hidden="true" /> 导出题库包
                </button>
                <button v-if="row.set" type="button" class="library-more__item" :disabled="locked" @click="closeDetailsMenu($event); openEdit('rename', row.set, $event)">
                  <SquarePen :size="15" aria-hidden="true" /> 重命名与分组
                </button>
                <button v-if="row.set" type="button" class="library-more__item library-more__item--danger" :disabled="locked || !!account?.busy[row.id]" @click="closeDetailsMenu($event); openEdit('delete', row.set, $event)">
                  <Trash2 :size="15" aria-hidden="true" /> 删除题库
                </button>
              </div>
            </details>
          </div>
        </li>
      </ul>

      <div v-else class="card empty-panel">
        <h2>没有找到匹配的题库</h2>
        <button class="btn-outline" type="button" @click="resetFilters">清除筛选</button>
      </div>
    </template>

    <p v-else-if="account?.loading" class="muted" role="status">正在读取账号题库…</p>
    <div v-else class="empty-panel plate plate--wide ink">
      <div class="plate__main">
        <h2 class="plate__title pixel">还没有题库</h2>
        <p v-if="account && !account.message" class="muted">其他设备上已有题库？在原浏览器登录同一账号，打开「我的题库」点「同步到账号」，再回到这里刷新题库。</p>
        <p v-else class="muted">{{ requestPractice ? '从学习练习导入资料，或根据视频生成题库。' : '上传现成题库，或从讲义、笔记生成练习。' }}</p>
        <div class="plate__actions">
          <button class="btn-dark" type="button" :aria-label="requestPractice ? '导入资料' : '导入文件'" @click="openImport"><Upload :size="16" aria-hidden="true" />{{ requestPractice ? '导入资料' : '导入文件' }}</button>
          <button class="btn-outline" type="button" :disabled="locked" aria-label="导入题库包" @click="triggerArchiveImport"><FileJson :size="16" aria-hidden="true" />导入题库包</button>
        </div>
      </div>
      <div class="plate__sum pixel"><p class="plate__figure"><strong>0</strong><span>道题</span></p></div>
    </div>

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
.page-head__actions small { display: none; }
.today__banks { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 24px; margin-top: 14px; }
.empty-panel.plate { min-height: 280px; border: 0; }
.empty-panel .muted { max-width: 34em; }
.daily-chip { display: inline-flex; align-items: baseline; gap: 8px; max-width: 100%; min-height: 32px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 13px; }
.daily-chip__title { max-width: 14rem; overflow: hidden; color: var(--ink); font-size: 14px; text-decoration: underline; text-decoration-color: var(--line-strong); text-overflow: ellipsis; text-underline-offset: 5px; white-space: nowrap; }
.daily-chip:hover:not(:disabled) .daily-chip__title { text-decoration-color: currentColor; }
.daily-chip__badge { font-variant-numeric: tabular-nums; }

.account-banks { display: flex; flex-wrap: wrap; align-items: center; gap: 0 24px; margin-bottom: 28px; }
.account-banks .check { min-height: 40px; font-size: 14px; }
.account-banks p { width: 100%; }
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
.library-bank__actions > button svg, .library-bank__actions > button small { display: none; }
.library-action--primary { order: -1; }
.library-bank__actions > .btn-ghost.library-action--primary { font-weight: 600; }
.library-bank__manage { display: flex; flex-basis: 100%; margin-left: -9px; }
.library-bank__more { position: relative; display: none; }
.library-more__trigger { list-style: none; }
.library-more__trigger::-webkit-details-marker { display: none; }
.library-more__trigger svg { display: none; }
.library-more__menu { position: absolute; z-index: 20; right: 0; bottom: calc(100% + 4px); display: grid; min-width: 180px; padding: 8px 0; border-radius: var(--radius); background: var(--float); box-shadow: var(--shadow-float); }
.library-more__item { display: flex; align-items: center; gap: 10px; min-height: 42px; padding: 0 20px; border: 0; background: none; font-size: 14px; text-align: left; white-space: nowrap; }
.library-more__item:hover:not(:disabled) { background: var(--wash); }
.library-more__item--danger { color: var(--alert); }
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

/* One solid button: while a round waits for you today, importing is a word. */
.library-page:has(.plate .btn-dark) .page-head__actions .btn-dark { height: 40px; margin: 0; padding: 0; background: none; color: var(--ink); text-decoration: underline; text-decoration-color: var(--line-strong); text-decoration-thickness: 1px; text-underline-offset: 5px; }
@media (max-width: 720px) {
  /* The heading already counts the questions. */
  .library-page > .plate .plate__figure { display: none; }
  .library-bank { grid-template-columns: 64px minmax(0, 1fr); column-gap: 16px; }
  .library-bank__cover { width: 64px; height: 64px; padding: 10px; border-radius: 12px; }
  .library-page--account .page-head { align-items: center; }
  .library-action--desktop { display: none !important; }
  .library-bank__more { display: block; }
  .library-bank__actions button { height: 42px; }
  .library-filters { flex-wrap: wrap; gap: 0 24px; padding-bottom: 6px; }
  .library-search { flex-basis: 100%; border-bottom: 1px solid var(--line); }
}
</style>
