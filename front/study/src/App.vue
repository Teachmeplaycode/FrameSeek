<script setup lang="ts">
import { accountBanksEnabled, publicStudyMode } from './services/studyIdentity'
import { writeLocal } from './services/db/browserStorage'
import { effectScope, watch, computed, defineAsyncComponent, onMounted, onUnmounted, type AsyncComponentLoader, type Component } from 'vue'
import { useFrameSeekBridge } from './frameSeekBridge'
import AppHeader from './components/AppHeader.vue'
import SlideDeck from './components/SlideDeck.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import { tryAgain, ViewFailed, ViewLoading } from './components/viewStatus'
import { takeFiles } from './services/importers/intake'
import { useNarrow } from './services/narrow'
import { useReviewStore } from './stores/review'
import ImportSlide from './slides/ImportSlide.vue'

// Keep the import page and the settings dialog synchronous. The host expects
// the settings dialog to be available as soon as the bridge acknowledges it.
function studyView<T extends Component>(loader: AsyncComponentLoader<T>) {
  return defineAsyncComponent({ loader, timeout: 60_000, loadingComponent: ViewLoading, errorComponent: ViewFailed, onError: tryAgain })
}

const preview = () => import('./slides/PreviewSlide.vue')
const library = () => import('./stations/LibraryStation.vue')
const setup = () => import('./slides/SetupSlide.vue')
const quiz = () => import('./slides/QuizSlide.vue')
const LibraryStation = studyView(library)
const PreviewSlide = studyView(preview)
const SetupSlide = studyView(setup)
const QuizSlide = studyView(quiz)
const ResultSlide = studyView(() => import('./slides/ResultSlide.vue'))
const KnowledgeStation = studyView(() => import('./stations/KnowledgeStation.vue'))
const ReciteStation = studyView(() => import('./stations/ReciteStation.vue'))
const MistakeStation = studyView(() => import('./stations/MistakeStation.vue'))
const MemoryStation = studyView(() => import('./stations/MemoryStation.vue'))
const TutorialStation = studyView(() => import('./stations/TutorialStation.vue'))

const store = useReviewStore()
if (accountBanksEnabled()) {
  let disposed = false
  let stop: (() => void) | undefined
  void import('./stores/accountBanks').then(({ useAccountBanks }) => {
    if (!disposed) stop = useAccountBanks().start()
  }).catch(() => { store.error = '题库同步暂不可用，已保留本机题库。请刷新后重试。' })
  watch(() => store.syncNewBanks, value => writeLocal('study.syncNewBanks', String(value)))
  onUnmounted(() => { disposed = true; stop?.() })
}
{
  let disposed = false
  const repairScope = effectScope()
  if (publicStudyMode()) {
    watch(() => store.aiImportEnabled, value => writeLocal('study.aiImportEnabled', String(value)))
    void import('./services/importers/publicRepair').then(({ usePublicRepair }) => {
      if (!disposed) repairScope.run(() => usePublicRepair(store))
    }).catch(() => {})
  } else {
    void import('./services/importers/bankOrganization').then(({ useBankOrganization }) => {
      if (!disposed) repairScope.run(() => useBankOrganization(store))
    }).catch(() => {})
  }
  onUnmounted(() => { disposed = true; repairScope.stop() })
}
const embedded = window.parent !== window
const view = computed(() => store.station ?? ([embedded ? 'library' : 'home', 'bank', 'setup', 'quiz', 'result'][store.slideIndex] ?? 'home'))
const viewIndex = computed(() => ['home', 'bank', 'setup', 'quiz', 'result', 'graph', 'recite', 'mistakes', 'library', 'memory', 'tutorial'].indexOf(view.value === 'import' ? 'home' : view.value))

// The pages most visits go to next are fetched once this one has settled, so that a tap finds them here.
let ahead = 0
function fetchSoon(...pages: (() => Promise<unknown>)[]) {
  clearTimeout(ahead)
  ahead = window.setTimeout(() => { for (const load of pages) load().catch(() => {}) }, 1200)
}
fetchSoon(setup, library)
watch(view, (now) => { if (now === 'setup' && store.currentSet) fetchSoon(quiz) })
onUnmounted(() => clearTimeout(ahead))
// After an import comes the page with the questions: at once, while the file is still on its way.
watch(() => store.importing, (importing) => { if (importing) preview().catch(() => {}) })

// A phone has room for one bar on top. On the shelf it is the host's; one step further in (a file on its
// way, a bank, its results) it is this app's own, with the way back at its start.
const narrow = useNarrow()
const inside = computed(() => embedded && narrow.value && (view.value === 'import' || view.value === 'result'
  || Boolean(store.currentSet) && (view.value === 'bank' || view.value === 'setup')))

const { quizExpanded, quizCompact, hostSection, placed, requestPractice, quizSettings, applyQuizSettings, closeQuizSettings, notifyQuizModelSettingsSaved } = useFrameSeekBridge(store, inside)

// A file let go beside the box must not take the browser away from the page. Where files can be chosen (the
// shelf, the import page, a round without questions yet) it counts as put into the box; elsewhere nothing happens.
function overFiles(event: DragEvent) {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
}
function dropFiles(event: DragEvent) {
  const files = Array.from(event.dataTransfer?.files ?? [])
  const taken = event.defaultPrevented
  if (files.length) event.preventDefault()
  if (taken || !files.length || store.importing || store.submitting || quizSettings.value) return
  if (view.value === 'library' || (view.value === 'setup' && !store.currentSet)) store.importMode = 'questions'
  else if (view.value !== 'import' && view.value !== 'home') return
  takeFiles(store, files)
}
onMounted(() => {
  window.addEventListener('dragover', overFiles)
  window.addEventListener('drop', dropFiles)
})
onUnmounted(() => {
  window.removeEventListener('dragover', overFiles)
  window.removeEventListener('drop', dropFiles)
})
</script>

<template>
  <AppHeader v-if="placed && !quizExpanded && !quizCompact" :embedded="embedded" :host-section="hostSection" :narrow="narrow" :inside="inside" />

  <SlideDeck v-if="placed" :active-index="viewIndex">
    <div class="view" :data-view="view">
      <KnowledgeStation v-if="view === 'graph'" :embedded="embedded" />
      <ReciteStation v-else-if="view === 'recite'" />
      <MistakeStation v-else-if="view === 'mistakes'" />
      <MemoryStation v-else-if="view === 'memory'" />
      <TutorialStation v-else-if="view === 'tutorial'" />
      <LibraryStation v-else-if="view === 'library'" :request-practice="embedded && !publicStudyMode() ? requestPractice : undefined" />
      <ImportSlide v-else-if="view === 'home' || view === 'import'" :embedded="embedded" />
      <PreviewSlide v-else-if="store.slideIndex === 1" />
      <SetupSlide v-else-if="store.slideIndex === 2" />
      <QuizSlide v-else-if="store.slideIndex === 3" v-model:expanded="quizExpanded" v-model:compact="quizCompact" />
      <ResultSlide v-else-if="store.slideIndex === 4" />
    </div>
  </SlideDeck>

  <SettingsDialog v-if="!publicStudyMode() && (store.settingsOpen || quizSettings)" :quiz-settings="quizSettings"
    @apply-quiz="applyQuizSettings" @cancel-quiz="closeQuizSettings" @settings-saved="notifyQuizModelSettingsSaved" />
</template>
