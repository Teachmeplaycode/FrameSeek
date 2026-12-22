<script setup lang="ts">
import { accountBanksEnabled, publicStudyMode } from './services/studyIdentity'
import { writeLocal } from './services/db/browserStorage'
import { usePublicRepair } from './services/importers/publicRepair'
import { watch, computed, defineAsyncComponent, h, onUnmounted, type AsyncComponentLoader, type Component } from 'vue'
import { useFrameSeekBridge } from './frameSeekBridge'
import { useBankOrganization } from './services/importers/bankOrganization'
import AppHeader from './components/AppHeader.vue'
import SlideDeck from './components/SlideDeck.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import { useReviewStore } from './stores/review'
import ImportSlide from './slides/ImportSlide.vue'

// Keep the import page and the settings dialog synchronous. The host expects
// the settings dialog to be available as soon as the bridge acknowledges it.
function studyView<T extends Component>(loader: AsyncComponentLoader<T>) {
  return defineAsyncComponent({
    loader,
    timeout: 15_000,
    loadingComponent: () => h('p', { class: 'banner', role: 'status' }, '正在加载学习页面…'),
    errorComponent: () => h('p', { class: 'banner banner--error', role: 'alert' }, '学习页面加载失败，请检查网络后刷新页面。'),
  })
}

const AsciiField = defineAsyncComponent(() => import('./components/AsciiField.vue'))
const LibraryStation = studyView(() => import('./stations/LibraryStation.vue'))
const PracticeStation = studyView(() => import('./stations/PracticeStation.vue'))
const PreviewSlide = studyView(() => import('./slides/PreviewSlide.vue'))
const SetupSlide = studyView(() => import('./slides/SetupSlide.vue'))
const QuizSlide = studyView(() => import('./slides/QuizSlide.vue'))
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
if (publicStudyMode()) {
  watch(() => store.aiImportEnabled, value => writeLocal('study.aiImportEnabled', String(value)))
  usePublicRepair(store)
} else useBankOrganization(store)
const embedded = window.parent !== window
const view = computed(() => store.station ?? ([embedded ? 'library' : 'home', 'bank', 'setup', 'quiz', 'result'][store.slideIndex] ?? 'home'))
const viewIndex = computed(() => ['home', 'bank', 'setup', 'quiz', 'result', 'graph', 'recite', 'mistakes', 'library', 'memory', 'tutorial', 'workbench'].indexOf(view.value === 'import' ? 'home' : view.value))
// The ASCII field is the home page's texture; on work screens it recedes behind the content.
const fieldIntensity = computed(() => ({ home: 1, graph: 0.35, quiz: 0.25 } as Record<string, number>)[view.value] ?? 0.45)

const { quizExpanded, hostSection, requestPractice, quizSettings, applyQuizSettings, closeQuizSettings, notifyQuizModelSettingsSaved } = useFrameSeekBridge(store)
</script>

<template>
  <template v-if="!embedded">
    <AsciiField v-if="view !== 'workbench'" :intensity="fieldIntensity" />
    <div class="paper-wash" aria-hidden="true" />
  </template>

  <AppHeader v-show="!quizExpanded" :embedded="embedded" :host-section="hostSection" />

  <SlideDeck :active-index="viewIndex">
    <div class="view" :data-view="view">
      <KnowledgeStation v-if="view === 'graph'" :embedded="embedded" />
      <ReciteStation v-else-if="view === 'recite'" />
      <MistakeStation v-else-if="view === 'mistakes'" />
      <MemoryStation v-else-if="view === 'memory'" />
      <TutorialStation v-else-if="view === 'tutorial'" />
      <PracticeStation v-else-if="view === 'workbench'" />
      <LibraryStation v-else-if="view === 'library'" :request-practice="embedded && !publicStudyMode() ? requestPractice : undefined" />
      <ImportSlide v-else-if="view === 'home' || view === 'import'" :embedded="embedded" />
      <PreviewSlide v-else-if="store.slideIndex === 1" />
      <SetupSlide v-else-if="store.slideIndex === 2" />
      <QuizSlide v-else-if="store.slideIndex === 3" v-model:expanded="quizExpanded" />
      <ResultSlide v-else-if="store.slideIndex === 4" />
    </div>
  </SlideDeck>

  <SettingsDialog v-if="!publicStudyMode() && (store.settingsOpen || quizSettings)" :quiz-settings="quizSettings"
    @apply-quiz="applyQuizSettings" @cancel-quiz="closeQuizSettings" @settings-saved="notifyQuizModelSettingsSaved" />
</template>
