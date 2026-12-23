<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, ArrowUp, ChevronDown, ChevronRight, Download, Layers, Network, Play } from 'lucide-vue-next'
import MathText from '../components/MathText.vue'
import KnowledgeAction from '../components/KnowledgeAction.vue'
import { publicStudyMode } from '../services/studyIdentity'
import QuestionFigures from '../components/QuestionFigures.vue'
import { isMathQuestionType } from '../services/questions/mathResponse'
import { MASTERY_LABELS } from '../services/knowledge/mastery'
import { useReviewStore } from '../stores/review'
import type { KnowledgePoint, ParsedQuestion } from '../types'

interface TutorialSection {
  id: string
  title: string
  chapter: string
  summary: string
  keyPoints: string[]
  knowledge?: KnowledgePoint
  questions: ParsedQuestion[]
}

const store = useReviewStore()
const expandedAnswers = ref(new Set<string>())
const activeSectionId = ref('')
const showTopBtn = ref(false)
let sectionObserver: IntersectionObserver | null = null
let manualJumpUntil = 0

const sections = computed<TutorialSection[]>(() => {
  const set = store.currentSet
  if (!set) return []
  const enabled = set.questions.filter((q) => q.enabled && !q.ignored)
  const points = store.knowledgePoints

  if (points.length) {
    const usedQuestionIds = new Set<string>()
    const result: TutorialSection[] = points.map((point) => {
      const linked = enabled.filter((q) => q.knowledgeIds?.includes(point.id))
      linked.forEach((q) => usedQuestionIds.add(q.id))
      return {
        id: point.id,
        title: point.title,
        chapter: point.chapter || '核心章节',
        summary: point.summary,
        keyPoints: point.keyPoints || [],
        knowledge: point,
        questions: linked,
      }
    })
    const remaining = enabled.filter((q) => !usedQuestionIds.has(q.id))
    if (remaining.length) {
      result.push({
        id: 'section-extra',
        title: '补充例题与巩固',
        chapter: '延伸巩固',
        summary: '以下题目来自本套学习资料，可结合参考答案与解析查漏补缺。',
        keyPoints: [],
        questions: remaining,
      })
    }
    return result
  }

  const groups = new Map<string, ParsedQuestion[]>()
  for (const q of enabled) {
    const key = q.sourceSection || '核心精讲'
    groups.set(key, [...(groups.get(key) ?? []), q])
  }
  return [...groups.entries()].map(([title, qs], idx) => ({
    id: `fallback-${idx}`,
    title,
    chapter: `第 ${idx + 1} 节`,
    summary: qs.map((q) => q.explanation).filter(Boolean).slice(0, 2).join(' ') || '围绕本节例题与关键步骤梳理核心要点。',
    keyPoints: qs.map((q) => q.answer).filter(Boolean).slice(0, 4).map((ans) => `关键结论：${ans}`),
    questions: qs,
  }))
})

function toggleAnswer(questionId: string) {
  const next = new Set(expandedAnswers.value)
  if (next.has(questionId)) next.delete(questionId)
  else next.add(questionId)
  expandedAnswers.value = next
}

function toggleSectionAnswers(section: TutorialSection) {
  const ids = section.questions.map((q) => q.id)
  const allOpen = ids.every((id) => expandedAnswers.value.has(id))
  const next = new Set(expandedAnswers.value)
  for (const id of ids) {
    if (allOpen) next.delete(id)
    else next.add(id)
  }
  expandedAnswers.value = next
}

function isSectionAllOpen(section: TutorialSection): boolean {
  return section.questions.length > 0 && section.questions.every((q) => expandedAnswers.value.has(q.id))
}

function practiceSection(section: TutorialSection) {
  if (section.knowledge) {
    store.practiceKnowledge([section.knowledge.id])
    return
  }
  if (section.questions.length) {
    store.startQuiz(section.questions)
  }
}

function reciteSection(section: TutorialSection) {
  if (section.knowledge) {
    store.openStation('recite', section.knowledge.id)
    return
  }
  void store.deriveKnowledge()
}

function scrollTop() {
  window.scrollTo({ top: 0, left: 0, behavior: 'smooth' })
}

function jumpToSection(id: string) {
  activeSectionId.value = id
  manualJumpUntil = Date.now() + 700
  const el = document.getElementById(`tutorial-sec-${id}`)
  if (!el) return
  const headerOffset = 82
  const top = Math.max(0, el.getBoundingClientRect().top + window.scrollY - headerOffset)
  // Explicitly scroll vertically only (left: 0) so the viewport can NEVER shift horizontally.
  window.scrollTo({ top, left: 0, behavior: 'smooth' })
}

function setupObserver() {
  sectionObserver?.disconnect()
  if (typeof IntersectionObserver === 'undefined') return
  sectionObserver = new IntersectionObserver(
    (entries) => {
      if (Date.now() < manualJumpUntil) return
      const visible = entries
        .filter((entry) => entry.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
      if (visible[0]) {
        const rawId = visible[0].target.id.replace(/^tutorial-sec-/, '')
        if (rawId) activeSectionId.value = rawId
      }
    },
    { rootMargin: '-88px 0px -62% 0px', threshold: [0, 0.15] },
  )
  for (const sec of sections.value) {
    const el = document.getElementById(`tutorial-sec-${sec.id}`)
    if (el) sectionObserver.observe(el)
  }
}

function onScroll() {
  showTopBtn.value = window.scrollY > 420
}

watch(sections, async (list) => {
  if (!list.length) {
    activeSectionId.value = ''
    sectionObserver?.disconnect()
    return
  }
  if (!list.some((item) => item.id === activeSectionId.value)) {
    activeSectionId.value = list[0].id
  }
  await nextTick()
  setupObserver()
}, { immediate: true })

onMounted(() => {
  window.addEventListener('scroll', onScroll, { passive: true })
  setupObserver()
})

onBeforeUnmount(() => {
  window.removeEventListener('scroll', onScroll)
  sectionObserver?.disconnect()
})

function exportMarkdown() {
  const set = store.currentSet
  if (!set) return
  const lines: string[] = [`# ${set.title}`, '']
  if (set.sourceFile) {
    lines.push(`> 来源：${set.sourceFile}`, '')
  }
  sections.value.forEach((sec, idx) => {
    lines.push(`## ${idx + 1}. ${sec.title}`, '')
    if (sec.summary) lines.push(sec.summary, '')
    if (sec.keyPoints.length) {
      lines.push('### 核心要点', '')
      sec.keyPoints.forEach((kp) => lines.push(`- ${kp}`))
      lines.push('')
    }
    if (sec.questions.length) {
      lines.push('### 配套例题与解析', '')
      sec.questions.forEach((q, qIdx) => {
        lines.push(`**例题 ${qIdx + 1}**：${q.stem}`, '')
        if (q.options.length) {
          q.options.forEach((opt) => lines.push(`- ${opt.label}. ${opt.text}`))
          lines.push('')
        }
        if (q.answer) lines.push(`- **参考答案**：${q.answer}`)
        if (q.explanation) lines.push(`- **解析**：${q.explanation}`)
        lines.push('')
      })
    }
  })
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${(set.title || 'tutorial').replace(/[\\/:*?"<>|]/g, '_')}.md`
  link.click()
  URL.revokeObjectURL(url)
}
</script>

<template>
  <section class="tutorial-page">
    <header class="tutorial-masthead">
      <div class="tutorial-masthead__main">
        <div class="tutorial-masthead__eyebrow">
          <button type="button" class="tutorial-back-link" @click="store.openLibrary()">
            <ArrowLeft :size="14" /> 返回题库
          </button>
          <span class="tutorial-masthead__sep" aria-hidden="true">/</span>
          <span>图文精讲 · {{ sections.length }} 节 · {{ store.enabledQuestions.length }} 道例题</span>
        </div>
        <h1 class="tutorial-masthead__title">{{ store.currentSet?.title || '图文精讲' }}</h1>
      </div>

      <div class="tutorial-masthead__actions">
        <KnowledgeAction v-if="!store.hasKnowledge && publicStudyMode()" />
        <button
          v-else-if="!store.hasKnowledge"
          type="button"
          class="tutorial-action-btn"
          :disabled="store.importing || !store.enabledQuestions.length"
          @click="store.deriveKnowledge()"
        >
          <Network :size="14" /> {{ store.importing ? '归纳中…' : '归纳知识点' }}
        </button>
        <button type="button" class="tutorial-action-btn" :disabled="!sections.length" @click="exportMarkdown">
          <Download :size="14" /> 导出 Markdown
        </button>
        <button v-if="store.hasKnowledge" type="button" class="tutorial-action-btn" @click="store.openStation('recite')">
          <Layers :size="14" /> 背诵卡片
        </button>
        <button type="button" class="tutorial-action-btn tutorial-action-btn--primary" :disabled="!store.enabledQuestions.length" @click="store.openPractice()">
          <Play :size="13" /> 整套练习
        </button>
      </div>
    </header>

    <p v-if="store.error" class="banner banner--error" role="alert">{{ store.error }}</p>
    <div v-if="sections.length" class="tutorial-body" :class="{ 'tutorial-body--with-toc': sections.length > 1 }">
      <aside v-if="sections.length > 1" class="tutorial-toc" aria-label="章节目录">
        <div class="tutorial-toc__head">
          <span>目录索引</span>
          <span class="tutorial-toc__count">{{ sections.length }}</span>
        </div>
        <ol class="tutorial-toc__list">
          <li v-for="(section, idx) in sections" :key="section.id">
            <button
              type="button"
              class="tutorial-toc__link"
              :class="{ active: activeSectionId === section.id }"
              :title="section.title"
              @click="jumpToSection(section.id)"
            >
              <span class="tutorial-toc__idx">{{ idx + 1 }}</span>
              <span class="tutorial-toc__title">{{ section.title }}</span>
            </button>
          </li>
        </ol>
      </aside>

      <div class="tutorial-main">
        <details v-if="sections.length > 1" class="tutorial-toc-mobile">
          <summary>章节目录（共 {{ sections.length }} 节）</summary>
          <ol class="tutorial-toc-mobile__list">
            <li v-for="(section, idx) in sections" :key="section.id">
              <button
                type="button"
                class="tutorial-toc__link"
                :class="{ active: activeSectionId === section.id }"
                :title="section.title"
                @click="jumpToSection(section.id)"
              >
                <span class="tutorial-toc__idx">{{ idx + 1 }}</span>
                <span class="tutorial-toc__title">{{ section.title }}</span>
              </button>
            </li>
          </ol>
        </details>

        <div class="tutorial-sheet">
          <article
            v-for="(section, idx) in sections"
            :id="`tutorial-sec-${section.id}`"
            :key="section.id"
            class="tutorial-chapter"
          >
            <header class="tutorial-chapter__head">
              <div class="tutorial-chapter__titles">
                <div class="tutorial-chapter__meta">
                  <span class="tutorial-chapter__num">第 {{ idx + 1 }} 节</span>
                  <span v-if="section.chapter && section.chapter !== section.title" class="tutorial-chapter__cat">{{ section.chapter }}</span>
                  <span
                    v-if="section.knowledge"
                    class="tutorial-mastery-pill"
                    :class="`is-${store.knowledgeMastery.get(section.knowledge.id)?.level ?? 'unseen'}`"
                  >
                    {{ MASTERY_LABELS[store.knowledgeMastery.get(section.knowledge.id)?.level ?? 'unseen'] }}
                  </span>
                </div>
                <h2 class="tutorial-chapter__title"><MathText :text="section.title" :infer="false" /></h2>
              </div>

              <div class="tutorial-chapter__quick">
                <button
                  v-if="section.questions.length"
                  type="button"
                  class="tutorial-inline-link"
                  @click="practiceSection(section)"
                >
                  练习本节
                </button>
                <button type="button" class="tutorial-inline-link" @click="reciteSection(section)">
                  {{ section.knowledge ? '背诵本节' : '加入背诵' }}
                </button>
              </div>
            </header>

            <p v-if="section.summary" class="tutorial-chapter__summary">
              <MathText :text="section.summary" :infer="false" />
            </p>

            <div v-if="section.keyPoints.length" class="tutorial-keypoints">
              <div v-for="(kp, kpIdx) in section.keyPoints" :key="kpIdx" class="tutorial-keypoint">
                <span class="tutorial-keypoint__dot" aria-hidden="true" />
                <div class="tutorial-keypoint__text"><MathText :text="kp" :infer="false" /></div>
              </div>
            </div>

            <div v-if="section.questions.length" class="tutorial-examples">
              <div class="tutorial-examples__bar">
                <span class="tutorial-examples__heading">配套例题 · {{ section.questions.length }}</span>
                <button
                  v-if="section.questions.length > 1"
                  type="button"
                  class="tutorial-inline-link"
                  @click="toggleSectionAnswers(section)"
                >
                  {{ isSectionAllOpen(section) ? '全部收起' : '展开全部解析' }}
                </button>
              </div>

              <div class="tutorial-examples__list">
                <div v-for="(q, qIdx) in section.questions" :key="q.id" class="tutorial-example">
                  <div class="tutorial-example__row">
                    <span class="tutorial-example__idx">例 {{ qIdx + 1 }}</span>
                    <div class="tutorial-example__body">
                      <div class="tutorial-example__stem">
                        <MathText :text="q.stem" :infer="isMathQuestionType(q.type)" />
                      </div>
                      <QuestionFigures :asset-ids="q.figureAssetIds" :asset-urls="store.assetUrls" />
                      <ul v-if="q.options.length" class="tutorial-example__options">
                        <li v-for="opt in q.options" :key="opt.label">
                          <span class="tutorial-example__opt-key">{{ opt.label }}.</span>
                          <MathText :text="opt.text" :infer="isMathQuestionType(q.type)" />
                        </li>
                      </ul>

                      <button type="button" class="tutorial-example__toggle" @click="toggleAnswer(q.id)">
                        <ChevronDown v-if="expandedAnswers.has(q.id)" :size="13" />
                        <ChevronRight v-else :size="13" />
                        <span>{{ expandedAnswers.has(q.id) ? '收起答案与解析' : '查看答案与解析' }}</span>
                      </button>

                      <div v-if="expandedAnswers.has(q.id)" class="tutorial-example__solution">
                        <div v-if="q.answer" class="tutorial-solution-row">
                          <span class="tutorial-solution-label">参考答案</span>
                          <div class="tutorial-solution-content">
                            <MathText :text="q.answer" :infer="isMathQuestionType(q.type)" :math-only="q.type === 'calculation'" />
                          </div>
                        </div>
                        <div v-if="q.explanation" class="tutorial-solution-row">
                          <span class="tutorial-solution-label">解析</span>
                          <div class="tutorial-solution-content">
                            <MathText :text="q.explanation" :infer="isMathQuestionType(q.type)" />
                          </div>
                        </div>
                        <QuestionFigures :asset-ids="q.explanationFigureAssetIds" :asset-urls="store.assetUrls" label="解析图" />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </article>
        </div>
      </div>
    </div>

    <div v-else class="tutorial-empty">
      <p>还没有可整理的教程内容，请先导入视频或文档生成题库。</p>
      <button type="button" class="tutorial-action-btn tutorial-action-btn--primary" @click="store.openLibrary()">返回题库</button>
    </div>

    <button
      v-if="showTopBtn && sections.length > 2"
      type="button"
      class="tutorial-top-btn"
      aria-label="回到顶部"
      @click="scrollTop"
    >
      <ArrowUp :size="14" /> 顶部
    </button>
  </section>
</template>

<style scoped>
/* A text to read: the sections down the left two thirds, their index in the last third. */
.tutorial-masthead { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 20px 32px; padding-bottom: 28px; border-bottom: 1px solid var(--ink); }
.tutorial-masthead__main { flex: 1 1 320px; min-width: 0; }
.tutorial-masthead__eyebrow { display: flex; flex-wrap: wrap; align-items: center; gap: 0 18px; margin-bottom: 6px; color: var(--faint); font-size: 14px; }
.tutorial-masthead__sep { display: none; }
.tutorial-back-link { display: inline-flex; align-items: center; gap: 6px; min-height: 34px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; }
.tutorial-back-link:hover { color: var(--ink); }
.tutorial-masthead__title { font-family: var(--sans); font-size: clamp(28px, 3.1vw, 44px); font-weight: 600; letter-spacing: -0.02em; line-height: 1.35; overflow-wrap: anywhere; }
.tutorial-masthead__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 24px; }
.tutorial-action-btn { display: inline-flex; align-items: center; gap: 7px; height: 42px; padding: 0; border: 0; background: none; color: var(--ink); font-size: 15px; font-weight: 500; text-decoration: underline; text-decoration-color: var(--line-strong); text-decoration-thickness: 1px; text-underline-offset: 5px; white-space: nowrap; }
.tutorial-action-btn > svg { display: none; }
.tutorial-action-btn:not(:disabled):hover { text-decoration-color: currentColor; }
.tutorial-action-btn--primary { padding: 0 22px; border-radius: var(--pill); background: var(--ink); color: var(--on-ink); text-decoration: none; }
.tutorial-action-btn--primary:not(:disabled):hover { background: var(--ink-hover); }
.tutorial-page > .banner { padding-top: 16px; }
.tutorial-main { min-width: 0; }
.tutorial-toc-mobile { display: none; }
.tutorial-toc { position: sticky; top: calc(var(--header-height) + 8px); max-height: calc(100dvh - var(--header-height) - 24px); padding: 28px 0 24px; overflow: hidden auto; }
.tutorial-toc__head { display: flex; align-items: baseline; justify-content: space-between; padding-bottom: 8px; font-size: 14px; font-weight: 600; }
.tutorial-toc__count { color: var(--faint); font-weight: 400; font-variant-numeric: tabular-nums; }
.tutorial-toc__list, .tutorial-toc-mobile__list { margin: 0; padding: 0; border-top: 1px solid var(--line); list-style: none; }
.tutorial-toc__link { position: relative; display: grid; grid-template-columns: 22px minmax(0, 1fr); align-items: baseline; gap: 8px; width: 100%; min-height: 40px; padding: 8px 0; border: 0; border-bottom: 1px solid var(--line); background: none; color: var(--muted); font-size: 14px; text-align: left; }
.tutorial-toc__link:hover, .tutorial-toc__link.active { color: var(--ink); }
.tutorial-toc__link.active { font-weight: 600; }
.tutorial-toc__link.active::after { content: ''; position: absolute; bottom: -1px; left: 0; width: 44px; height: var(--stroke); background: var(--ink); }
.tutorial-toc__link:focus-visible { outline-offset: -2px; }
.tutorial-toc__idx { color: var(--faint); font-variant-numeric: tabular-nums; }
.tutorial-toc__title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tutorial-chapter { min-width: 0; padding: 36px 0 40px; scroll-margin-top: var(--header-height); }
.tutorial-chapter + .tutorial-chapter { border-top: 1px solid var(--line); }
.tutorial-chapter__head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 4px 28px; }
.tutorial-chapter__titles { flex: 1 1 260px; min-width: 0; }
.tutorial-chapter__meta { display: flex; flex-wrap: wrap; gap: 0 18px; color: var(--faint); font-size: 14px; font-variant-numeric: tabular-nums; }
.tutorial-mastery-pill:is(.is-mastered, .is-solid) { color: var(--ink); }
.tutorial-chapter__title { font-size: 26px; line-height: 1.45; overflow-wrap: anywhere; }
.tutorial-chapter__quick { display: inline-flex; flex: none; align-items: center; gap: 0 22px; }
.tutorial-inline-link { min-height: 34px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; white-space: nowrap; }
.tutorial-inline-link:hover { color: var(--ink); text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 5px; }
.tutorial-chapter__summary { max-width: 42em; margin-top: 14px; font-size: 16px; line-height: 1.9; overflow-wrap: anywhere; }
.tutorial-keypoints { display: grid; gap: 8px; max-width: 44em; margin-top: 18px; }
.tutorial-keypoint { display: grid; grid-template-columns: 9px minmax(0, 1fr); align-items: start; gap: 14px; line-height: 1.8; }
.tutorial-keypoint__dot { width: 9px; height: 1px; margin-top: 0.9em; background: var(--ink); }
.tutorial-keypoint__text { min-width: 0; overflow-wrap: anywhere; }
.tutorial-examples { margin-top: 28px; }
.tutorial-examples__bar { display: flex; align-items: center; justify-content: space-between; gap: 20px; min-height: 40px; border-bottom: 1px solid var(--line); }
.tutorial-examples__heading { font-size: 14px; font-weight: 600; }
.tutorial-example { min-width: 0; padding: 16px 0 10px; border-bottom: 1px solid var(--line); }
.tutorial-example:last-child { border-bottom: 0; }
.tutorial-example__row { display: grid; grid-template-columns: 34px minmax(0, 1fr); align-items: baseline; gap: 14px; }
.tutorial-example__idx { color: var(--faint); font-size: 14px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.tutorial-example__body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.tutorial-example__stem { min-width: 0; line-height: 1.8; overflow-wrap: anywhere; }
.tutorial-example__options { display: grid; gap: 4px; margin: 0; padding: 0; color: var(--muted); line-height: 1.75; list-style: none; }
.tutorial-example__options li { display: grid; grid-template-columns: 22px minmax(0, 1fr); overflow-wrap: anywhere; }
.tutorial-example__toggle { display: inline-flex; align-items: center; gap: 5px; justify-self: start; min-height: 34px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 14px; }
.tutorial-example__toggle:hover { color: var(--ink); }
.tutorial-example__solution { display: grid; gap: 12px; margin-bottom: 8px; padding-left: 16px; border-left: 1px solid var(--line-strong); }
.tutorial-solution-label { color: var(--faint); font-size: 13px; }
.tutorial-solution-content { min-width: 0; line-height: 1.8; overflow-wrap: anywhere; }
.tutorial-empty { display: grid; justify-items: start; gap: 16px; padding: 36px 0; color: var(--muted); }
.tutorial-top-btn { position: fixed; z-index: 15; right: var(--gutter); bottom: 20px; display: inline-flex; align-items: center; gap: 6px; height: 38px; padding: 0 16px; border: 0; border-radius: var(--pill); background: var(--float); box-shadow: var(--shadow-float); color: var(--muted); font-size: 14px; }
.tutorial-top-btn:hover { color: var(--ink); }
@media (min-width: 960px) {
  .tutorial-body--with-toc { display: grid; grid-template-columns: minmax(0, var(--anchor)) minmax(0, 1fr); align-items: start; }
  .tutorial-body--with-toc .tutorial-toc { grid-column: 2; }
  .tutorial-body--with-toc .tutorial-main { grid-row: 1; margin-right: clamp(32px, 4vw, 72px); }
  .tutorial-body:not(.tutorial-body--with-toc) .tutorial-main { max-width: 960px; }
}
@media (max-width: 959px) {
  .tutorial-toc { display: none; }
  .tutorial-toc-mobile { display: block; border-bottom: 1px solid var(--line); }
  .tutorial-toc-mobile summary { padding: 14px 0; font-size: 14px; font-weight: 600; }
  .tutorial-toc-mobile__list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 24px; }
}
@media (max-width: 600px) {
  .tutorial-toc-mobile__list, .tutorial-example__row { grid-template-columns: minmax(0, 1fr); }
  .tutorial-example__row { gap: 4px; }
  .tutorial-chapter__title { font-size: 22px; }
}
</style>
