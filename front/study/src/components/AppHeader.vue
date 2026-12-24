<script setup lang="ts">
import { publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { requestStudyLogin, type HostSection } from '../frameSeekBridge'
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watchPostEffect } from 'vue'
import { ChevronDown, ChevronLeft, Settings2 } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'

const AssistSwitch = defineAsyncComponent(() => import('./AssistSwitch.vue'))
const LiquidPill = defineAsyncComponent(() => import('./LiquidPill.vue'))

const props = defineProps<{ embedded?: boolean; hostSection?: HostSection; narrow?: boolean; inside?: boolean }>()
const store = useReviewStore()
const assistOpen = ref(false)
const assistRoot = ref<HTMLElement | null>(null)

type Tab = { id: string; label: string; enabled: boolean; active: boolean; badge?: number; go: () => void }

const effectiveSection = computed<HostSection>(() => {
  if (store.station === 'mistakes' || store.station === 'recite' || store.station === 'memory') return 'mistakes'
  if (store.station === 'graph' || store.station === 'tutorial') return 'knowledge'
  if ((!store.station && store.slideIndex >= 1) || store.station === 'import') return 'practice'
  return props.hostSection ?? 'practice'
})

const tabs = computed<Tab[]>(() => {
  const set = store.currentSet
  const flow = !store.station
  const library: Tab = {
    id: 'library',
    label: '题库',
    enabled: true,
    active: store.station === 'library' || Boolean(props.embedded && flow && store.slideIndex === 0),
    go: () => store.openLibrary(),
  }
  const graph: Tab = {
    id: 'graph',
    label: props.embedded ? '知识图谱' : '图谱',
    enabled: store.hasKnowledge,
    active: store.station === 'graph',
    go: () => store.openStation('graph'),
  }
  const memory: Tab = {
    id: 'memory',
    label: '记忆曲线',
    enabled: store.hasKnowledge,
    active: store.station === 'memory',
    go: () => store.openStation('memory'),
  }
  const tutorial: Tab = {
    id: 'tutorial',
    label: '图文教程',
    enabled: Boolean(set),
    active: store.station === 'tutorial',
    go: () => store.openStation('tutorial'),
  }
  const recite: Tab = {
    id: 'recite',
    label: '背诵',
    enabled: store.hasKnowledge,
    active: store.station === 'recite',
    badge: store.hasKnowledge ? store.graphMetrics.due : 0,
    go: () => store.openStation('recite'),
  }
  const bank: Tab = {
    id: 'bank',
    label: '核对题目',
    enabled: true,
    active: flow && store.slideIndex === 1,
    go: () => store.goTo(1),
  }
  const practice: Tab = {
    id: 'practice',
    label: props.embedded ? '做题' : '练习',
    enabled: true,
    active: flow && (store.slideIndex === 2 || store.slideIndex === 3),
    go: () => store.openPractice(),
  }
  const result: Tab = {
    id: 'result',
    label: '复盘',
    enabled: Boolean(store.results.length || (store.latestAttempt && !store.quizQuestions.length)),
    active: flow && store.slideIndex === 4,
    go: () => { void store.openReview() },
  }
  const mistakes: Tab = {
    id: 'mistakes',
    label: props.embedded ? '错题' : '错题本',
    enabled: Boolean(set),
    active: store.station === 'mistakes',
    badge: store.mistakes.filter((entry) => !entry.resolved).length,
    go: () => store.openStation('mistakes'),
  }

  if (props.embedded) {
    if (!set) return [library, practice]
    if (effectiveSection.value === 'knowledge') return [graph, tutorial, library]
    if (effectiveSection.value === 'mistakes') return [mistakes, recite, memory]
    return [library, bank, practice, result]
  }

  if (!set) return [library, practice]
  return [library, graph, tutorial, recite, bank, practice, result, mistakes]
})

// On a phone only what can be pressed is there, and the line itself only if it leads somewhere:
// the shelf, for one, is already named in the host's bar above.
const phone = computed(() => Boolean(props.embedded && props.narrow))
const shownTabs = computed(() => !phone.value ? tabs.value
  : tabs.value.filter((tab) => store.station === 'import' ? tab.id === 'library' : tab.enabled))
const quizOpen = computed(() => !store.station && store.slideIndex === 3)
const visible = computed(() => !phone.value || props.inside || quizOpen.value
  || (effectiveSection.value !== 'practice' && shownTabs.value.length > 1))

const activeTabKey = computed(() => `${effectiveSection.value}:${tabs.value.find((tab) => tab.active)?.id ?? ''}:${shownTabs.value.length}`)

const tabList = ref<HTMLElement>()
watchPostEffect(() => {
  const nav = tabList.value
  if (!activeTabKey.value || !nav || nav.scrollWidth <= nav.clientWidth) return
  const tab = nav.querySelector<HTMLElement>('[aria-current="page"]')
  if (!tab) return
  const item = tab.getBoundingClientRect()
  const box = nav.getBoundingClientRect()
  if (item.left < box.left || item.right > box.right) nav.scrollLeft += (item.left + item.right - box.left - box.right) / 2
})

const assistLabel = computed(() => {
  if (!store.assist.enabled) return 'AI 辅助'
  return store.assistStatus && store.assistStatus.reason !== 'ok' ? '辅助 · 未就绪' : '辅助已开'
})

function toggleAssist() {
  assistOpen.value = !assistOpen.value
  if (assistOpen.value) void store.refreshAssistStatus()
}

function onDocumentClick(event: MouseEvent) {
  if (assistOpen.value && !assistRoot.value?.contains(event.target as Node)) assistOpen.value = false
}

onMounted(() => document.addEventListener('click', onDocumentClick))
onBeforeUnmount(() => document.removeEventListener('click', onDocumentClick))
</script>

<template>
  <header v-if="visible" class="app-header" :data-embedded="embedded || undefined" :data-inside="inside || undefined">
    <a class="skip-link" href="#review-content">跳到正文</a>
    <button v-if="!embedded" type="button" class="brand" aria-label="返回首页" @click="store.goTo(0)">
      <svg viewBox="0 0 100 100" width="22" height="22" aria-hidden="true"><path d="M50 0C53 36 64 47 100 50C64 53 53 64 50 100C47 64 36 53 0 50C36 47 47 36 50 0Z" fill="currentColor" /></svg>
      <span>Recall</span>
    </button>

    <button v-if="store.currentSet && !embedded" type="button" class="set-switch" title="切换题库" @click="store.openLibrary()">
      <span>{{ store.currentSet.title }}</span>
      <ChevronDown :size="14" aria-hidden="true" />
    </button>
    <nav ref="tabList" class="app-tabs" aria-label="工作区">
      <LiquidPill v-if="embedded" :watch="activeTabKey" selector='[aria-current="page"]' />
      <button
        v-for="tab in shownTabs"
        :key="tab.id"
        type="button"
        :disabled="!tab.enabled"
        :aria-current="tab.active ? 'page' : undefined"
        @click="tab.go()"
      >
        <ChevronLeft v-if="inside && tab.id === 'library'" :size="20" aria-hidden="true" />{{ tab.label }}<span v-if="tab.badge" class="badge">{{ tab.badge }}</span>
      </button>
    </nav>

    <button v-if="!publicStudyMode()" type="button" class="icon-btn icon-btn--flat" aria-label="设置" title="模型与 API 设置" @click="store.openSettings()"><Settings2 :size="18" /></button>
    <button v-if="publicStudyMode() && !publicStudySignedIn() && (!embedded || inside)" class="mini-command" type="button" @click="requestStudyLogin">登录</button>
    <div v-if="!publicStudyMode() || publicStudySignedIn()" ref="assistRoot"  class="assist-pill-wrap">
      <button
        type="button"
        class="assist-pill"
        :class="{ on: store.assist.enabled, offline: store.assist.enabled && store.assistStatus && store.assistStatus.reason !== 'ok' }"
        :aria-expanded="assistOpen"
        aria-haspopup="dialog"
        :aria-label="assistLabel"
        @click="toggleAssist"
      >
        <i class="dot" aria-hidden="true" />{{ phone ? 'AI' : assistLabel }}
      </button>
      <div v-if="assistOpen" class="assist-popover" role="dialog" aria-label="AI 辅助">
        <p class="popover-title">AI 辅助</p>
        <p class="popover-text">填空、简答、翻译、写作和阅读简答可请求分级提示。背诵可查找遗漏。</p>
        <AssistSwitch show-auto @settings="assistOpen = false" />
      </div>
    </div>
  </header>
</template>
