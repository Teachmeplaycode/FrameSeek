<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { BookPlus, ChevronDown, Globe, Play, RotateCcw, ThumbsDown, ThumbsUp, Video } from 'lucide-vue-next'
import { useReviewStore } from '../stores/review'
import { parseLruTrace, type LearningAttempt } from '../services/learning/trace'
import { localStudy, recommendations, videoKey, type Recommendation, type Suggestions } from '../services/learning/recommendations'
import { makeLruVariant } from '../services/learning/variant'
import type { ReviewEvent } from '../services/learning/followUp'
import type { ParsedQuestion } from '../types'

const props = defineProps<{ question: ParsedQuestion; attempt: LearningAttempt }>()
const store = useReviewStore()
const setId = store.currentSet?.id
const stat = computed(() => store.reviewStats.find(s => s.questionId === props.question.id))
const activity = computed(() => stat.value?.followUp)
const isLru = computed(() => props.attempt.topic === 'LRU')
const topic = computed(() => isLru.value ? 'LRU 页面置换' : props.attempt.topic)
const open = ref(false)
const editing = ref(false)
const pending = ref(false)
const searchedWeb = ref(false)
const problem = ref('')
const result = ref<Suggestions>()
const current = ref(props.attempt)
const saving = ref(false)
const progressError = ref('')
const drill = ref<ReturnType<typeof makeLruVariant>>()
const seed = ref(0)
const choice = ref<number>()
const noteEnabled = Boolean((window.parent as Window & { frameSeekDesktop?: { library?: unknown } }).frameSeekDesktop?.library)
const kinds = { concept: '概念理解', procedure: '解题步骤', calculation: '计算过程' } as const
const platforms = { bilibili: '哔哩哔哩', youtube: 'YouTube', local: '本地视频' }
const evidenceTypes = { metadata: '平台摘要', speech: '语音', screen: '画面文字', keyframe: '关键帧' }
const sources = { current: '本题视频', library: '已解析视频', web: '联网搜索' }
const input = reactive({
  accesses: props.attempt.accesses?.join(' ') ?? '',
  capacity: props.attempt.capacity?.toString() ?? '',
  orders: props.attempt.orders?.map(row => row.join(' ')).join('\n') ?? '',
  policy: props.attempt.policy ?? '' as const,
  missCount: props.attempt.miss_count?.toString() ?? '',
})
const channel = 'frameseek-study'
let reading: AbortController | undefined
let playing: { requestId: string; key: string } | undefined

function cancel() {
  reading?.abort()
  reading = undefined
  pending.value = false
}

async function search(attempt: LearningAttempt, web = false) {
  cancel()
  current.value = attempt
  editing.value = false
  problem.value = ''
  if (!web) result.value = undefined
  const controller = new AbortController()
  reading = controller
  pending.value = true
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const data = await recommendations(attempt, props.question.sourceVideoId, web, controller.signal)
    if (reading !== controller) return
    result.value = data
    searchedWeb.value = web
    editing.value = data.diagnosis.code === 'insufficient'
  } catch {
    if (reading === controller) problem.value = '暂时无法检索讲解，可以查看原文或继续练习。'
  } finally {
    clearTimeout(timer)
    if (reading === controller) cancel()
  }
}

function analyze() {
  const parsed = parseLruTrace(input)
  if (parsed.attempt) void search(parsed.attempt)
  else problem.value = parsed.error
}

function specify(kind: keyof typeof kinds) {
  void search({ topic: props.attempt.topic, mistake: kind, evidence: '你标注的疑点是' + kinds[kind] + '。' })
}

watch(open, (visible) => {
  if (visible && !result.value) void search(current.value)
  if (!visible) cancel()
})
onBeforeUnmount(cancel)

async function record(event: ReviewEvent) {
  if (!setId || !localStudy()) return false
  progressError.value = ''
  try {
    await store.recordLearningEvent(setId, props.question.id, event)
    return true
  } catch {
    progressError.value = '未能保存复盘记录，请重新打开这道题后再试。'
    return false
  }
}

function history(card: Recommendation) {
  return activity.value?.videos.find(item => item.key === videoKey(card))
}

function send(card: Recommendation, action: 'open' | 'insert') {
  if (!localStudy()) return
  const requestId = crypto.randomUUID()
  if (action === 'open') {
    playing = { requestId, key: videoKey(card) }
    window.addEventListener('message', played)
  }
  const noteRef = action === 'insert' ? props.question.noteSource : undefined
  window.parent.postMessage({ channel, type: 'review-video', action, requestId,
    video: { ...card }, noteRef: noteRef && JSON.parse(JSON.stringify(noteRef)) }, location.origin)
}

function played(event: MessageEvent) {
  const data = event.data
  if (!playing || event.source !== window.parent || event.origin !== location.origin || data?.channel !== channel
    || data.type !== 'review-video-playing' || data.requestId !== playing.requestId
    || playing.key !== data.video_id + '@' + Math.round(data.seconds * 1000)) return
  void record({ type: 'played', key: playing.key })
  playing = undefined
  window.removeEventListener('message', played)
}
onBeforeUnmount(() => window.removeEventListener('message', played))

function time(seconds: number) {
  return [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(n => String(n).padStart(2, '0')).join(':')
}

function startDrill() {
  if (!isLru.value) {
    if (localStudy()) window.parent.postMessage({ channel, type: 'request-practice', freshPractice: true,
      ...(setId ? { variantOf: { setId, questionId: props.question.id } } : {}),
      questionCount: 1, practiceTopic: topic.value, instruction: '请围绕' + topic.value + '的' + (kinds[current.value.mistake as keyof typeof kinds] || '关键步骤')
        + '出一道变式练习，换一组条件，附逐步解析。' }, location.origin)
    return
  }
  seed.value = activity.value?.retries ?? 0
  drill.value = makeLruVariant(seed.value)
  choice.value = undefined
}

async function answer(page: number) {
  if (choice.value !== undefined || saving.value) return
  saving.value = true
  if (await record({ type: 'retry', seed: seed.value, choice: page })) choice.value = page
  saving.value = false
}
</script>

<template>
  <section class="learn" :class="{ expanded: open }">
    <button type="button" class="learn-toggle" :aria-expanded="open" @click="open = !open">
      <Video :size="16" /> 错因与视频讲解 <span>{{ topic }}</span>
      <ChevronDown :size="15" :class="{ up: open }" />
    </button>
    <div v-if="open" class="learn-body">
      <div v-if="result" class="learn-row">
        <strong>{{ result.diagnosis.reason }}</strong>
        <button v-if="!editing" type="button" class="btn-ghost btn-sm" @click="editing = true; problem = ''">
          {{ isLru ? '核对步骤' : '修改疑点' }}
        </button>
      </div>
      <p v-if="result?.diagnosis.follow_up" class="muted">{{ result.diagnosis.follow_up }}</p>
      <template v-if="editing">
        <form v-if="isLru" class="trace" @submit.prevent="analyze">
          <label>页框数<input v-model="input.capacity" inputmode="numeric" placeholder="3" /></label>
          <label>访问序列<input v-model="input.accesses" placeholder="1 2 3 1 4" /></label>
          <label class="orders">每次访问后的顺序（从最久到最近，每步一行）
            <textarea v-model="input.orders" rows="4" :placeholder="'1\n1 2\n1 2 3\n…'" />
          </label>
          <label>缺页次数<input v-model="input.missCount" inputmode="numeric" placeholder="可选" /></label>
          <label>我实际使用的策略
            <select v-model="input.policy"><option value="">不确定</option><option value="fifo">FIFO</option><option value="lru">LRU</option></select>
          </label>
          <button class="btn-dark btn-sm" type="submit">核对过程</button>
        </form>
        <div v-else class="learn-row">
          <button v-for="(name, kind) of kinds" :key="kind" type="button" class="btn-outline btn-sm" @click="specify(kind)">{{ name }}</button>
        </div>
      </template>
      <p v-if="problem" role="alert">{{ problem }} <button v-if="!editing" type="button" class="btn-ghost btn-sm" @click="search(current)">重新检索</button></p>
      <p v-if="pending" role="status">正在查找相关讲解…</p>
      <template v-if="result && !editing">
        <div v-for="card in result.videos" :key="videoKey(card)" class="clip">
          <span class="muted">{{ sources[card.source] }} · {{ platforms[card.platform] }} · {{ evidenceTypes[card.evidence_type] }}</span>
          <div class="learn-row">
            <a v-if="card.source === 'web'" :href="card.url" target="_blank" rel="noopener noreferrer">{{ card.title }} ↗</a>
            <button v-else type="button" class="clip-title" @click="send(card, 'open')">
              <Play :size="14" /> {{ time(card.seconds) }} · {{ card.title }}
            </button>
            <span v-if="history(card)?.playedAt" class="muted">已播放</span>
          </div>
          <p>{{ card.evidence }}</p>
          <div class="learn-row">
            <small class="muted">{{ card.reason }}</small>
            <div class="clip-actions">
              <button v-if="noteEnabled" type="button" class="btn-ghost btn-sm" @click="send(card, 'insert')"><BookPlus :size="14" /> 加入笔记</button>
              <button v-for="vote in (['helpful','irrelevant'] as const)" :key="vote" type="button" class="btn-ghost btn-sm"
                :aria-label="vote === 'helpful' ? '有帮助' : '不相关'" :title="vote === 'helpful' ? '有帮助' : '不相关'"
                :aria-pressed="history(card)?.feedback === vote"
                @click="record({ type: 'feedback', key: videoKey(card), feedback: history(card)?.feedback === vote ? undefined : vote })">
                <component :is="vote === 'helpful' ? ThumbsUp : ThumbsDown" :size="15" />
              </button>
            </div>
          </div>
        </div>
        <p v-if="!result.videos.length && result.web_status !== 'skipped' && !pending" class="muted">未找到有依据的讲解，可回看原文或先做变式。</p>
        <div v-if="result.web_status !== 'skipped'" class="learn-row">
          <button type="button" class="btn-ghost btn-sm" :disabled="pending" @click="search(current, true)"><Globe :size="14" /> 联网找讲解</button>
          <small class="muted" role="status">{{ searchedWeb && result.web_status === 'off' ? '未启用联网检索，已保留本机结果。' :
            result.web_status === 'unavailable' ? '联网搜索暂不可用' : result.web_status === 'partial' ? '部分平台暂不可用' :
            result.web_status === 'private_topic' ? '仅检索本机资料' : result.web_status === 'ok' ? '已检索哔哩哔哩和 YouTube' : '只用通用考点词搜索哔哩哔哩和 YouTube' }}</small>
        </div>
      </template>
      <div class="learn-row">
        <button v-if="!drill || choice !== undefined" type="button" class="btn-outline btn-sm" @click="startDrill">
          <RotateCcw :size="14" /> {{ isLru ? '再练一道变式' : '准备变式练习' }}
        </button>
        <small v-if="activity?.retries" class="muted">变式答对 {{ activity.passed }} / {{ activity.retries }} 道</small>
        <small v-else-if="!isLru" class="muted">使用通用例题，在练习对话中确认后发送</small>
      </div>
      <div v-if="drill" class="drill">
        <strong>LRU · 3 个空页框，依次访问 {{ drill.accesses.join(' → ') }}。最后一次淘汰哪一页？</strong>
        <div class="learn-row">
          <button v-for="page in drill.options" :key="page" class="btn-outline btn-sm" type="button" :disabled="saving || choice !== undefined"
            :aria-pressed="choice === page" @click="answer(page)">第 {{ page }} 页</button>
        </div>
        <p v-if="choice !== undefined" role="status">{{ choice === drill.answer ? '答对了。' : '再检查命中后的顺序。' }}第 4 次访问命中页 {{ drill.accesses[0] }}，移到队尾后顺序为 {{ [drill.answer, drill.accesses[2], drill.accesses[0]].join(' → ') }}，因此淘汰页 {{ drill.answer }}。</p>
      </div>
      <p v-if="progressError" role="alert">{{ progressError }}</p>
    </div>
  </section>
</template>

<style scoped>
.learn { min-width: 0; color: var(--ink); font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; }
.learn-toggle, .clip-title { display: flex; align-items: center; gap: 8px; color: inherit; background: transparent; border: none; text-align: left; font: inherit; font-weight: 600; cursor: pointer; padding: 6px 0; }
.learn-toggle span { font-size: 12px; color: var(--muted); font-weight: 400; }
.learn-toggle .up { transform: rotate(180deg); }
.learn-body, .drill, .clip { display: grid; min-width: 0; gap: 10px; }
.learn-body { margin-top: 6px; background: var(--soft); border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 14px; }
.learn :is(p, small) { margin: 0; }
.learn-row, .clip-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.learn-row > :first-child:not(button) { flex: 1 1 200px; }
.clip, .drill { border-top: 1px solid var(--line); padding-top: 12px; gap: 5px; }
.clip-title, .clip a { font-weight: 600; text-decoration: underline; text-underline-offset: 3px; color: var(--ink); }
.learn :is(small, .muted) { font-size: 12px; }
.learn button[aria-pressed=true] { background: var(--ink); color: var(--paper, white); opacity: 1; }
.trace { display: grid; gap: 10px; grid-template-columns: minmax(72px, 1fr) minmax(0, 3fr); align-items: end; }
.trace label { display: grid; gap: 4px; font-size: 13px; }
.trace .orders, .trace button { grid-column: 1 / -1; }
.trace button { justify-self: start; }
.trace :is(input, textarea, select) { box-sizing: border-box; padding: 6px 9px; min-width: 0; width: 100%; background: var(--paper, white); color: var(--ink); border: 1px solid var(--line); border-radius: 6px; }
.trace textarea { resize: vertical; font-family: monospace; line-height: 1.4; }
.learn svg { flex-shrink: 0; }
</style>
