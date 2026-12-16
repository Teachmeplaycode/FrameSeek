<script setup lang="ts">
import { publicStudyMode } from '../services/studyIdentity'
import { computed, nextTick, ref, watch } from 'vue'
import { ArrowDownWideNarrow, BookOpen, BrainCircuit, ChartNoAxesCombined, Download, FileJson, ListFilter, List, Network, Search, SquarePen, Swords, Trash2, Upload, X } from 'lucide-vue-next'
import BackupBank from '../components/BackupBank.vue'
import ImportNotices from '../components/ImportNotices.vue'
import ImportOrganizationStatus from '../components/ImportOrganizationStatus.vue'
import { isPracticeQuestion } from '../services/questions/questionTypes'
import { QUESTION_TYPE_LABELS } from '../services/questions/visualQuestion'
import StudyFilter from '../components/StudyFilter.vue'
import { useReviewStore } from '../stores/review'
import { QUESTION_TYPES, type QuestionType, type StudySet } from '../types'

type OpenTarget = 'preview' | 'practice' | 'recite' | 'graph' | 'memory'
type EditAction = 'rename' | 'delete'

const props = defineProps<{ requestPractice?: () => void }>()
const store = useReviewStore()
const query = ref('')
const questionType = ref<QuestionType | ''>('')
const sortBy = ref<'updated' | 'size' | 'title'>('updated')
const opening = ref(false)
const openError = ref('')
const search = ref<HTMLInputElement | null>(null)
const dialog = ref<HTMLDialogElement | null>(null)
const action = ref<{ mode: EditAction; set: StudySet } | null>(null)
const title = ref('')
const saving = ref(false)
const dialogError = ref('')
const archiveInput = ref<HTMLInputElement | null>(null)
const archiveNotice = ref('')
let opener: HTMLElement | null = null

const locked = computed(() => store.importing || store.submitting || opening.value || saving.value)
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })
const banks = computed(() => store.recentSets.map((set) => {
  const typeCounts = new Map<QuestionType, number>()
  let enabled = 0
  for (const question of set.questions) {
    if (QUESTION_TYPE_LABELS[question.type]) typeCounts.set(question.type, (typeCounts.get(question.type) ?? 0) + 1)
    if (isPracticeQuestion(question, set.origin)) enabled++
  }
  const tags = [...typeCounts.entries()].sort(([, a], [, b]) => b - a).map(([type]) => type)
  return { set, enabled, tags }
}))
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
const totalQuestions = computed(() => banks.value.reduce((total, { set }) => total + set.questions.length, 0))
const filtered = computed(() => {
  const term = normalize(query.value)
  return banks.value.filter(({ set, tags }) => {
    if (questionType.value && !tags.includes(questionType.value)) return false
    return !term || normalize(`${set.title} ${set.sourceFile}`).includes(term)
  }).sort((a, b) => {
    if (sortBy.value === 'size') return b.set.questions.length - a.set.questions.length || b.set.updatedAt - a.set.updatedAt
    if (sortBy.value === 'title') return a.set.title.localeCompare(b.set.title, 'zh-CN')
    return b.set.updatedAt - a.set.updatedAt
  })
})

function normalize(value: string) {
  return value.normalize('NFKC').trim().toLowerCase()
}

function resetFilters() {
  query.value = ''
  questionType.value = ''
  search.value?.focus()
}

async function openBank(set: StudySet, target: OpenTarget) {
  if (locked.value) return
  opening.value = true
  openError.value = ''
  try {
    if (store.currentSet?.id !== set.id) await store.loadStudySet(set)
    if (target === 'practice') store.openPractice()
    else if (target === 'preview') store.goTo(1)
    else store.openStation(target)
  } catch (error) {
    openError.value = error instanceof Error ? error.message : '无法打开题库，请重试'
  } finally {
    opening.value = false
  }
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
    if (mode === 'rename') await store.renameStudySet(set.id, updatedTitle)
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
  <section class="library-page">
    <header class="page-head">
      <div>
        <h1>我的题库</h1>
        <p class="muted">{{ banks.length }} 个题库 · {{ totalQuestions }} 道题</p>
      </div>
      <div class="page-head__actions">
        <input ref="archiveInput" type="file" accept=".json,application/json" hidden @change="onArchiveFileChange" />
        <button class="btn-outline" type="button" :disabled="locked" @click="triggerArchiveImport"><FileJson :size="16" aria-hidden="true" /> 导入题库包</button>
        <button class="btn-dark" type="button" @click="openImport"><Upload :size="16" aria-hidden="true" /> {{ requestPractice ? '导入资料' : '导入文件' }}</button>
      </div>
    </header>

    <p v-if="openError" class="banner banner--error" role="alert">{{ openError }}</p>
    <p v-else-if="archiveNotice" class="banner" role="status">{{ archiveNotice }}</p>

    <template v-if="banks.length">
      <div role="search" aria-label="题库筛选" class="library-filters">
        <label class="library-search">
          <Search :size="17" aria-hidden="true" />
          <input ref="search" v-model="query" type="search" aria-label="搜索题库" placeholder="搜索题库或来源文件" />
        </label>
        <StudyFilter v-model="questionType" label="筛选题型" :options="filters"><ListFilter :size="16" aria-hidden="true" /></StudyFilter>
        <StudyFilter v-model="sortBy" label="排序" :options="sortOptions"><ArrowDownWideNarrow :size="16" aria-hidden="true" /></StudyFilter>
      </div>

      <p v-if="query || questionType" class="library-result-count muted small" aria-live="polite">{{ filtered.length }} 个匹配题库</p>

      <ul v-if="filtered.length" class="library-banks" aria-label="已保存的题库">
        <li v-for="{ set, enabled, tags } in filtered" :key="set.id" class="library-bank card">
          <div class="library-bank__top">
            <span class="library-bank__icon"><BookOpen :size="19" aria-hidden="true" /></span>
            <div class="library-bank__text">
              <h2>{{ set.title }}</h2>
              <p class="muted small" :title="set.sourceFile">{{ set.sourceFile }}</p>
            </div>
          </div>

          <div class="library-bank__details small">
            <span v-if="!set.inspectedDocument || set.aiOrganization?.status === 'complete'">{{ set.questions.length }} 道题<template v-if="enabled !== set.questions.length"> · {{ enabled }} 道可练</template></span>
            <span v-if="set.knowledge?.length">{{ set.knowledge.length }} 个知识点</span>
            <time class="muted" :datetime="new Date(set.updatedAt).toISOString()">更新于 {{ dateFormatter.format(set.updatedAt) }}</time>
          </div>
          <div v-if="tags.length" class="library-bank__tags">
            <span v-for="type in tags.slice(0, 3)" :key="type" class="level-tag">{{ QUESTION_TYPE_LABELS[type] }}</span>
            <span v-if="tags.length > 3" class="muted small">等 {{ tags.length }} 类</span>
          </div>

          <ImportNotices :warnings="set.importWarnings" />
          <ImportOrganizationStatus v-if="set.aiOrganization" :organization="set.aiOrganization" :inspected-document="set.inspectedDocument" @retry="store.retryAiOrganization(set.id)" />

          <div class="library-bank__actions" role="group" :aria-label="set.title + '操作'">
            <button v-if="set.questions.length || set.ocr?.pages.length || set.aiOrganization" type="button" class="btn-ghost"
              :disabled="locked" :title="set.inspectedDocument && set.aiOrganization?.status !== 'complete' ? '查看进度' : '查看题目'" @click="openBank(set, 'preview')">
              <List :size="16" aria-hidden="true" /><small aria-hidden="true">{{ set.inspectedDocument && set.aiOrganization?.status !== 'complete' ? '进度' : '题目' }}</small><span>{{ set.inspectedDocument && set.aiOrganization?.status !== 'complete' ? '查看进度' : '查看题目' }}</span>
            </button>
            <button v-if="set.knowledge?.length && (requestPractice || (!set.questions.length && !set.ocr?.pages.length))" type="button" class="btn-ghost"
              :disabled="locked" :title="requestPractice ? '知识图谱' : '打开图谱'" @click="openBank(set, 'graph')">
              <Network :size="16" aria-hidden="true" /><small aria-hidden="true">图谱</small><span>{{ requestPractice ? '知识图谱' : '打开图谱' }}</span>
            </button>
            <button v-if="requestPractice && set.knowledge?.length" type="button" class="btn-ghost" :disabled="locked" title="记忆曲线" @click="openBank(set, 'memory')"><ChartNoAxesCombined :size="16" aria-hidden="true" /><small aria-hidden="true">曲线</small><span>记忆曲线</span></button>
            <button v-if="set.knowledge?.length" type="button" class="btn-ghost" :disabled="locked" title="背诵" @click="openBank(set, 'recite')"><BrainCircuit :size="16" aria-hidden="true" /><small aria-hidden="true">背诵</small><span>背诵</span></button>
            <button v-if="set.questions.length" type="button" class="btn-ghost" :disabled="locked || !enabled" title="练习" @click="openBank(set, 'practice')"><Swords :size="16" aria-hidden="true" /><small aria-hidden="true">练习</small><span>练习</span></button>
            <div class="library-bank__manage">
              <BackupBank :set="set" :disabled="locked" @error="openError = $event" />
              <button type="button" class="icon-btn icon-btn--flat" aria-label="导出题库" title="导出题库 (.frameseek.json)" :disabled="locked || (set.inspectedDocument && set.aiOrganization?.status !== 'complete')" @click="exportBank(set)"><Download :size="16" aria-hidden="true" /></button>
              <button type="button" class="icon-btn icon-btn--flat" aria-label="重命名" title="重命名" :disabled="locked" @click="openEdit('rename', set, $event)"><SquarePen :size="16" aria-hidden="true" /></button>
              <button type="button" class="icon-btn icon-btn--flat" aria-label="删除题库" title="删除题库" :disabled="locked" @click="openEdit('delete', set, $event)"><Trash2 :size="16" aria-hidden="true" /></button>
            </div>
          </div>
        </li>
      </ul>

      <div v-else class="card empty-panel">
        <h2>没有找到匹配的题库</h2>
        <button class="btn-outline" type="button" @click="resetFilters">清除筛选</button>
      </div>
    </template>

    <div v-else class="card empty-panel">
      <BookOpen :size="28" aria-hidden="true" />
      <h2>还没有题库</h2>
      <p class="muted">{{ requestPractice ? '从学习练习导入资料，或根据视频生成题库。' : '上传现成题库，或从讲义、笔记生成练习。' }}</p>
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
          <h2 id="library-dialog-title">{{ action.mode === 'rename' ? '重命名题库' : '删除题库' }}</h2>
          <button type="button" class="icon-btn icon-btn--flat" aria-label="关闭" :disabled="saving" @click="closeEdit"><X :size="17" aria-hidden="true" /></button>
        </header>
        <label v-if="action.mode === 'rename'" class="library-dialog__label">
          <span>题库名称</span>
          <input v-model="title" maxlength="120" required autofocus :disabled="saving" />
        </label>
        <p v-else class="muted">删除「{{ action.set.title }}」会移除本机保存的题目、作答记录与错题。</p>
        <p v-if="dialogError" class="error-line" role="alert">{{ dialogError }}</p>
        <footer class="library-dialog__foot">
          <button class="btn-outline" type="button" :autofocus="action.mode === 'delete'" :disabled="saving" @click="closeEdit">取消</button>
          <button class="btn-dark" :class="{ 'library-dialog__delete': action.mode === 'delete' }" type="submit" :disabled="locked">
            {{ saving ? '处理中…' : action.mode === 'rename' ? '保存名称' : '确认删除' }}
          </button>
        </footer>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.library-page {
  width: min(var(--page-width), 100%);
  margin-inline: auto;
  padding: clamp(20px, 4vh, 36px) var(--gutter) 56px;
}

.library-filters {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 4px;
  margin-bottom: 16px;
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-solid);
}

.library-search {
  display: flex;
  height: 42px;
  min-width: 0;
  align-items: center;
  gap: 10px;
  padding-inline: 10px;
  border-radius: 8px;
  color: var(--muted);
}

.library-search svg { flex: none; }
.library-search input {
  flex: 1;
  height: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  outline: 0;
  box-shadow: none;
}
.library-search:focus-within { box-shadow: inset 0 0 0 1.5px var(--ink); }
.library-filters :deep(.study-filter) { border-color: transparent; background: var(--soft); }
.library-filters :deep(.study-filter:is(:hover, :focus-visible, [aria-expanded='true'])) {
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--paper));
}

.library-result-count {
  margin: 0 0 10px;
}

.library-banks {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 32rem), 1fr));
  gap: 14px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.library-bank {
  container: bank / inline-size;
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 12px;
  padding: clamp(14px, 2vw, 21px);
}

.library-bank__top {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.library-bank__icon {
  display: grid;
  width: 38px;
  height: 38px;
  flex: none;
  place-items: center;
  border-radius: var(--radius-sm);
  background: var(--blue-wash);
  color: var(--blue);
}

.library-bank__text {
  min-width: 0;
}

.library-bank__text h2,
.library-bank__text p {
  margin: 0;
  overflow-wrap: anywhere;
}

.library-bank__text h2 {
  font-size: 18px;
  line-height: 1.35;
}

.library-bank__text p {
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.library-bank__details,
.library-bank__tags,
.library-bank__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}

.library-bank__details time {
  color: var(--muted);
}

.library-bank__actions {
  flex-wrap: nowrap;
  gap: 3px;
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

.library-bank__actions button {
  min-width: 0;
  height: 36px;
  padding: 0 8px;
  gap: 5px;
  border-radius: 7px;
}
.library-bank__actions > button { flex: 1 1 auto; }
.library-bank__actions > button small { display: none; }
.library-bank__actions button svg { flex: none; }
.library-bank__manage {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
  margin-inline-start: auto;
  padding-inline-start: 5px;
  border-inline-start: 1px solid var(--line);
}
.library-bank__manage .icon-btn { width: 34px; padding: 0; }

@container bank (max-width: 32rem) {
  .library-bank__actions button { height: 44px; }
  .library-bank__actions > button { flex: 1; flex-direction: column; gap: 3px; padding: 3px 2px; }
  .library-bank__actions > button small { display: block; font-size: 11px; font-weight: 550; line-height: 1.2; }
  .library-bank__actions > button span {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
}
@container bank (max-width: 17rem) {
  .library-bank__actions, .library-bank__manage { gap: 0; }
  .library-bank__manage { padding-inline-start: 2px; }
  .library-bank__manage .icon-btn { width: 30px; }
}

.library-page > .banner {
  margin-bottom: 14px;
}

.library-page .empty-panel h2,
.library-page .empty-panel p {
  margin: 0;
}

.library-dialog {
  width: min(430px, calc(100vw - 28px));
  max-width: none;
  max-height: calc(100dvh - 28px);
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel-solid);
  color: var(--ink);
  box-shadow: var(--shadow-lg);
}

.library-dialog::backdrop {
  background: rgb(16 18 23 / 45%);
}

.library-dialog__form,
.library-dialog__label {
  display: grid;
  gap: 8px;
}

.library-dialog__form {
  gap: 16px;
  padding: 20px;
}

.library-dialog__form p {
  margin: 0;
  overflow-wrap: anywhere;
}

.library-dialog__head,
.library-dialog__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.library-dialog__head h2 {
  margin: 0;
  font-size: 19px;
}

.library-dialog__foot {
  justify-content: flex-end;
}

.library-dialog__delete {
  border-color: var(--alert);
  background: var(--alert);
  box-shadow: none;
}

.library-dialog__delete:not(:disabled):hover {
  border-color: #a52b16;
  background: #a52b16;
}

@media (max-width: 720px) {
  .library-banks {
    grid-template-columns: minmax(0, 1fr);
  }

  .library-filters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .library-search { grid-column: 1 / -1; }
  .library-filters :deep(.study-filter) { max-width: none; }
}
</style>
