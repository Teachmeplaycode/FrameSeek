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
              <span class="tutorial-toc__idx">{{ String(idx + 1).padStart(2, '0') }}</span>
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
                <span class="tutorial-toc__idx">{{ String(idx + 1).padStart(2, '0') }}</span>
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
                  <span class="tutorial-chapter__num">{{ String(idx + 1).padStart(2, '0') }}</span>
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
                    <span class="tutorial-example__idx">例 {{ String(qIdx + 1).padStart(2, '0') }}</span>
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
.tutorial-page {
  width: 100%;
  max-width: 1120px;
  min-width: 0;
  margin: 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 24px;
}

/* ---------- Editorial Masthead ---------- */
.tutorial-masthead {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px 24px;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--line);
  min-width: 0;
}

.tutorial-masthead__main {
  min-width: 0;
  flex: 1 1 320px;
}

.tutorial-masthead__eyebrow {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 12.5px;
  color: var(--muted);
}

.tutorial-back-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: color 140ms ease;
}

.tutorial-back-link:hover {
  color: var(--ink);
}

.tutorial-masthead__sep {
  opacity: 0.4;
}

.tutorial-masthead__title {
  margin: 0;
  font-size: clamp(1.35rem, 2.2vw, 1.75rem);
  font-weight: 650;
  line-height: 1.28;
  letter-spacing: -0.02em;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.tutorial-masthead__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.tutorial-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 13px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--panel-solid);
  color: var(--ink-soft);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}

.tutorial-action-btn:hover:not(:disabled) {
  border-color: var(--line-strong);
  background: var(--soft);
  color: var(--ink);
}

.tutorial-action-btn--primary {
  border-color: var(--study-control-edge, var(--ink));
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--panel-solid));
}

.tutorial-action-btn--primary:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--panel-solid));
}

/* ---------- 2-Column Document Layout ---------- */
.tutorial-body {
  min-width: 0;
}

.tutorial-body--with-toc {
  display: grid;
  grid-template-columns: 216px minmax(0, 1fr);
  align-items: start;
  gap: 32px;
}

.tutorial-main {
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}

/* ---------- Sticky Left Index Rail (Flat Editorial) ---------- */
.tutorial-toc {
  position: sticky;
  top: calc(var(--header-height, 56px) + 18px);
  max-height: calc(100dvh - var(--header-height, 56px) - 36px);
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 12px;
  scrollbar-width: thin;
}

.tutorial-toc__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 0 10px 10px;
  margin-bottom: 6px;
  border-bottom: 1px solid var(--line);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--faint);
}

.tutorial-toc__count {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

.tutorial-toc__list,
.tutorial-toc-mobile__list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 1px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.tutorial-toc__link {
  position: relative;
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  align-items: baseline;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 6px 8px 6px 10px;
  border: 0;
  border-left: 1.5px solid transparent;
  border-radius: 0 5px 5px 0;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
  transition: color 140ms ease, background-color 140ms ease, border-color 140ms ease;
}

.tutorial-toc__link:hover {
  color: var(--ink);
  background: var(--soft);
}

.tutorial-toc__link.active {
  color: var(--ink);
  font-weight: 600;
  border-left-color: var(--ink);
  background: var(--soft);
}

.tutorial-toc__idx {
  font-family: var(--mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--faint);
}

.tutorial-toc__link.active .tutorial-toc__idx {
  color: var(--ink);
}

.tutorial-toc__title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tutorial-toc-mobile {
  display: none;
}

/* ---------- Unified Reading Sheet ---------- */
.tutorial-sheet {
  min-width: 0;
  background: var(--panel-solid);
  border: 1px solid var(--line);
  border-radius: 10px;
}

.tutorial-chapter {
  min-width: 0;
  scroll-margin-top: 84px;
  padding: clamp(22px, 3vw, 34px) clamp(20px, 3.4vw, 38px);
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}

.tutorial-chapter + .tutorial-chapter {
  border-top: 1px solid var(--line);
}

.tutorial-chapter__head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 16px;
  min-width: 0;
}

.tutorial-chapter__titles {
  min-width: 0;
  flex: 1 1 260px;
}

.tutorial-chapter__meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
  font-size: 12px;
  color: var(--faint);
}

.tutorial-chapter__num {
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

.tutorial-mastery-pill {
  padding: 1px 7px;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: var(--soft);
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
}

.tutorial-mastery-pill.is-mastered,
.tutorial-mastery-pill.is-solid {
  border-color: color-mix(in srgb, var(--mint) 35%, var(--line));
  color: var(--mint);
}

.tutorial-chapter__title {
  margin: 0;
  font-size: 1.22rem;
  font-weight: 650;
  line-height: 1.38;
  letter-spacing: -0.015em;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.tutorial-chapter__quick {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.tutorial-inline-link {
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--faint);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: color 140ms ease;
}

.tutorial-inline-link:hover {
  color: var(--ink);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.tutorial-chapter__summary {
  margin: 0;
  max-width: 72ch;
  font-size: 15px;
  line-height: 1.78;
  color: var(--ink-soft);
  overflow-wrap: anywhere;
}

/* ---------- Key Points List ---------- */
.tutorial-keypoints {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding: 12px 16px;
  border-left: 2px solid var(--line-strong);
  background: var(--soft);
  border-radius: 0 6px 6px 0;
  min-width: 0;
}

.tutorial-keypoint {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr);
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  font-size: 14.5px;
  line-height: 1.7;
  color: var(--ink);
}

.tutorial-keypoint__dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--muted);
  transform: translateY(-2px);
}

.tutorial-keypoint__text {
  min-width: 0;
  overflow-wrap: anywhere;
}

/* ---------- Flat Editorial Examples (No Box-in-Box Clutter) ---------- */
.tutorial-examples {
  min-width: 0;
  margin-top: 4px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}

.tutorial-examples__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}

.tutorial-examples__heading {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--faint);
}

.tutorial-examples__list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
}

.tutorial-example {
  min-width: 0;
  padding: 14px 0;
}

.tutorial-example + .tutorial-example {
  border-top: 1px dashed var(--line);
}

.tutorial-example:last-child {
  padding-bottom: 2px;
}

.tutorial-example__row {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.tutorial-example__idx {
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--faint);
  white-space: nowrap;
}

.tutorial-example__body {
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}

.tutorial-example__stem {
  min-width: 0;
  font-size: 14.5px;
  line-height: 1.72;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.tutorial-example__options {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  font-size: 14px;
  line-height: 1.65;
  color: var(--ink-soft);
}

.tutorial-example__options li {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr);
  gap: 4px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.tutorial-example__opt-key {
  font-family: var(--mono);
  font-weight: 600;
  color: var(--muted);
}

.tutorial-example__toggle {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: color 140ms ease;
}

.tutorial-example__toggle:hover {
  color: var(--ink);
}

.tutorial-example__solution {
  min-width: 0;
  padding: 10px 14px;
  border-left: 2px solid var(--line-strong);
  background: var(--soft);
  border-radius: 0 6px 6px 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  font-size: 14px;
  line-height: 1.72;
}

.tutorial-solution-row {
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 3px;
}

.tutorial-solution-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--faint);
}

.tutorial-solution-content {
  min-width: 0;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.tutorial-empty {
  padding: 48px 24px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-solid);
  text-align: center;
  color: var(--muted);
}

.tutorial-empty p {
  margin: 0 0 16px;
}

.tutorial-top-btn {
  position: fixed;
  right: 24px;
  bottom: 20px;
  z-index: 15;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 11px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--panel-solid);
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
  box-shadow: 0 2px 8px rgb(0 0 0 / 6%);
}

.tutorial-top-btn:hover {
  color: var(--ink);
  border-color: var(--line-strong);
}

@media (max-width: 920px) {
  .tutorial-body--with-toc {
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
  }

  .tutorial-toc {
    display: none;
  }

  .tutorial-toc-mobile {
    display: block;
    padding: 10px 14px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--panel-solid);
  }

  .tutorial-toc-mobile summary {
    cursor: pointer;
    font-size: 13px;
    font-weight: 600;
    color: var(--ink);
  }

  .tutorial-toc-mobile__list {
    margin-top: 8px;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 2px 8px;
  }
}

@media (max-width: 600px) {
  .tutorial-toc-mobile__list {
    grid-template-columns: minmax(0, 1fr);
  }

  .tutorial-example__row {
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }
}
</style>
