<script setup lang="ts">
import { computed, ref } from 'vue'
import { Check, Clapperboard, Cloud, Cpu, Database, Library, Sparkles } from 'lucide-vue-next'
import type { QuizPreferences, QuizSettings, StudySourceMode } from '../frameSeekBridge'

const props = defineProps<{ settings: QuizSettings }>()
const emit = defineEmits<{ apply: [preferences: QuizPreferences]; cancel: [] }>()

const BANK = 'bank'
const MAX_HISTORIES = 8
const MIN_COUNT = 1
const MAX_COUNT = 30

const typeGroups = [
  {
    label: '常用题型',
    options: [
      { value: 'single_choice', label: '单选题' },
      { value: 'multiple_choice', label: '多选题' },
      { value: 'true_false', label: '判断题' },
      { value: 'blank', label: '填空题' },
      { value: 'short', label: '简答题' },
    ],
  },
  {
    label: '编程与技术',
    options: [
      { value: 'code', label: '编程实现' },
      { value: 'code_debug', label: '代码排错' },
      { value: 'code_reading', label: '代码阅读' },
      { value: 'algorithm_design', label: '算法设计' },
      { value: 'system_design', label: '系统与架构' },
      { value: 'sql_cli', label: 'SQL 与命令' },
    ],
  },
  {
    label: '理工与实验',
    options: [
      { value: 'calculation', label: '计算题' },
      { value: 'drawing', label: '作图题' },
      { value: 'proof', label: '证明题' },
      { value: 'formula_derivation', label: '公式推导' },
      { value: 'experiment_design', label: '实验分析' },
    ],
  },
  {
    label: '语言与翻译',
    options: [
      { value: 'reading', label: '阅读理解' },
      { value: 'writing', label: '写作' },
      { value: 'passage_cloze', label: '完形填空' },
      { value: 'translation', label: '翻译' },
      { value: 'en_to_zh', label: '英译汉' },
      { value: 'zh_to_en', label: '汉译英' },
      { value: 'term_translation', label: '术语互译' },
      { value: 'vocabulary', label: '词汇' },
    ],
  },
  {
    label: '专业与实务',
    options: [
      { value: 'case_analysis', label: '案例分析' },
      { value: 'concept_compare', label: '概念辨析' },
      { value: 'workflow_steps', label: '流程与实操' },
      { value: 'material_analysis', label: '材料分析' },
      { value: 'essay', label: '论述题' },
    ],
  },
]

const modelChoices = [
  { id: 'frameseek', label: '帧寻默认', icon: Sparkles },
  { id: 'recall-api', label: '云端 API', icon: Cloud },
  { id: 'recall-ollama', label: '本地 Ollama', icon: Cpu },
]

const sourceModeChoices: { id: StudySourceMode; label: string; hint: string }[] = [
  { id: 'material_only', label: '仅基于当前视频/资料出题', hint: '完全依据当前视频或学习资料生成' },
  { id: 'prefer_authoritative', label: '优先匹配权威题源，不足由 AI 补充', hint: '优先召回本地真题池、Anki 牌组与公开题源' },
]

const sources = ref([...props.settings.preferences.sources])
const types = ref([...props.settings.preferences.types])
const model = ref(props.settings.preferences.model)
const count = ref(props.settings.preferences.count)
const sourceMode = ref<StudySourceMode>(props.settings.preferences.sourceMode || 'material_only')
const availableSources = computed(() => new Set(props.settings.sourceOptions.map(({ id }) => id)))
const activeSources = computed(() => sources.value.filter((id) => availableSources.value.has(id)))
const historyCount = computed(() => activeSources.value.filter((id) => id !== BANK).length)
const modelInfo = computed(() => new Map(props.settings.models.map((item) => [item.id, item])))
const numericCount = computed(() => Number(count.value))
const validCount = computed(() => Number.isInteger(numericCount.value) && numericCount.value >= MIN_COUNT && numericCount.value <= MAX_COUNT)

function changeCount(offset: number) {
  count.value = String(Math.min(MAX_COUNT, Math.max(MIN_COUNT, numericCount.value + offset)))
}

function apply() {
  if (!validCount.value) return
  const payload: QuizPreferences = {
    sources: activeSources.value,
    types: types.value,
    model: model.value,
    count: String(numericCount.value),
  }
  if (props.settings.preferences.sourceMode !== undefined || sourceMode.value !== 'material_only') {
    payload.sourceMode = sourceMode.value
  }
  emit('apply', payload)
}
</script>

<template>
  <form class="study-quiz-settings" @submit.prevent="apply">
    <header class="settings-head">
      <h3>出题设置</h3>
    </header>

    <fieldset class="study-quiz-settings__group">
      <legend>历史对话</legend>
      <div class="study-quiz-settings__summary">
        <span>{{ historyCount ? `已选 ${historyCount} 段对话` : '可从多段对话一起出题' }}</span>
        <button v-if="activeSources.length" type="button" class="btn-ghost btn-sm" @click="sources = []">清空已选</button>
      </div>
      <div v-if="settings.sourceOptions.length" class="study-quiz-settings__sources">
        <label v-for="source in settings.sourceOptions" :key="source.id" class="study-quiz-settings__choice">
          <component :is="source.id === BANK ? Database : Clapperboard" :size="16" aria-hidden="true" />
          <input v-model="sources" type="checkbox" :value="source.id"
            :disabled="source.id !== BANK && historyCount >= MAX_HISTORIES && !sources.includes(source.id)" />
          <span :title="source.title">{{ source.title }}</span>
          <Check class="study-quiz-settings__check" :size="15" aria-hidden="true" />
        </label>
      </div>
      <p v-else class="muted small">还没有可选的历史对话或题库。</p>
      <p v-if="historyCount >= MAX_HISTORIES" class="muted small" role="status">每轮最多使用 {{ MAX_HISTORIES }} 段历史对话。</p>
    </fieldset>

    <fieldset class="study-quiz-settings__group">
      <legend>题型</legend>
      <div class="study-quiz-settings__summary">
        <span>{{ types.length ? `已选 ${types.length} 种题型` : '按资料自动选择题型' }}</span>
        <button v-if="types.length" type="button" class="btn-ghost btn-sm" @click="types = []">自动选题型</button>
      </div>
      <fieldset v-for="group in typeGroups" :key="group.label" class="study-quiz-settings__type-group">
        <legend>{{ group.label }}</legend>
        <div>
          <label v-for="type in group.options" :key="type.value" class="study-quiz-settings__type">
            <input v-model="types" type="checkbox" :value="type.value" />
            <span>{{ type.label }}</span>
          </label>
        </div>
      </fieldset>
    </fieldset>

    <fieldset class="study-quiz-settings__group">
      <legend>出题来源</legend>
      <div class="study-quiz-settings__models">
        <label v-for="mode in sourceModeChoices" :key="mode.id" class="study-quiz-settings__choice study-quiz-settings__model">
          <Library :size="16" aria-hidden="true" />
          <input v-model="sourceMode" type="radio" name="study-source-mode" :value="mode.id" :aria-label="mode.label" />
          <span>{{ mode.label }}</span>
          <small :title="mode.hint">{{ mode.hint }}</small>
          <Check class="study-quiz-settings__check" :size="15" aria-hidden="true" />
        </label>
      </div>
    </fieldset>

    <fieldset class="study-quiz-settings__group">
      <legend>出题模型</legend>
      <div class="study-quiz-settings__models">
        <label v-for="choice in modelChoices" :key="choice.id" class="study-quiz-settings__choice study-quiz-settings__model">
          <component :is="choice.icon" :size="16" aria-hidden="true" />
          <input v-model="model" type="radio" name="study-model" :value="choice.id" :aria-label="choice.label" />
          <span>{{ choice.label }}</span>
          <small v-if="modelInfo.has(choice.id)" :title="modelInfo.get(choice.id)?.model">
            {{ modelInfo.get(choice.id)?.configured ? modelInfo.get(choice.id)?.model || '已配置' : '未配置' }}
          </small>
          <Check class="study-quiz-settings__check" :size="15" aria-hidden="true" />
        </label>
      </div>
    </fieldset>

    <footer class="settings-foot study-quiz-settings__footer">
      <div class="study-quiz-settings__quantity">
        <label for="study-quiz-settings-count">题目数量</label>
        <div class="study-quiz-settings__stepper">
          <button type="button" class="btn-ghost btn-sm" aria-label="减少题目" :disabled="numericCount <= MIN_COUNT" @click="changeCount(-1)">−</button>
          <input id="study-quiz-settings-count" v-model="count" type="number" inputmode="numeric" :min="MIN_COUNT" :max="MAX_COUNT" step="1" required />
          <button type="button" class="btn-ghost btn-sm" aria-label="增加题目" :disabled="numericCount >= MAX_COUNT" @click="changeCount(1)">+</button>
        </div>
      </div>
      <div class="study-quiz-settings__actions">
        <button type="button" class="btn-ghost" @click="emit('cancel')">取消</button>
        <button type="submit" class="btn-dark" :disabled="!validCount">确认</button>
      </div>
    </footer>
  </form>
</template>

<style scoped>
.study-quiz-settings { display: grid; gap: 18px; min-width: 0; }
.study-quiz-settings .settings-head { padding-right: 36px; }
.study-quiz-settings__group, .study-quiz-settings__type-group { min-width: 0; margin: 0; padding: 0; border: 0; }
.study-quiz-settings__group > legend { margin-bottom: 8px; padding: 0; font-weight: 650; }
.study-quiz-settings__group > .small { margin: 7px 0 0; }
.study-quiz-settings__summary { display: flex; align-items: center; gap: 8px; min-height: 25px; margin-bottom: 6px; color: var(--muted); font-size: 12px; }
.study-quiz-settings__summary button { margin-left: auto; }
.study-quiz-settings__sources, .study-quiz-settings__models { display: grid; gap: 5px; }
.study-quiz-settings__sources { max-height: 176px; overflow: auto; scrollbar-gutter: stable; }
.study-quiz-settings__choice, .study-quiz-settings__type {
  position: relative;
  color: var(--ink);
  background: var(--panel-solid);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  font-size: 13px;
  transition: background-color 160ms, border-color 160ms, color 160ms;
}
.study-quiz-settings__choice {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 6px 10px;
}
.study-quiz-settings__model { grid-template-columns: 16px minmax(0, 1fr) minmax(0, max-content) 15px; }
.study-quiz-settings__choice > span, .study-quiz-settings__choice > small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.study-quiz-settings__choice > small { grid-column: 3; max-width: min(160px, 36vw); color: var(--muted); }
.study-quiz-settings__check { visibility: hidden; justify-self: end; }
.study-quiz-settings__model .study-quiz-settings__check { grid-column: 4; }
.study-quiz-settings__choice:has(:checked) .study-quiz-settings__check { visibility: visible; }
.study-quiz-settings__choice input, .study-quiz-settings__type input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.study-quiz-settings__choice:has(:disabled) { opacity: .48; }
.study-quiz-settings__choice input:disabled { cursor: not-allowed; }
.study-quiz-settings__type-group { margin-top: 8px; }
.study-quiz-settings__type-group legend { margin-bottom: 6px; padding: 0; color: var(--muted); font-size: 12px; }
.study-quiz-settings__type-group > div { display: flex; flex-wrap: wrap; gap: 6px; }
.study-quiz-settings__type { display: inline-flex; align-items: center; min-height: 31px; padding: 4px 10px; }
.study-quiz-settings :is(.study-quiz-settings__choice, .study-quiz-settings__type):has(:checked) {
  background: var(--study-accent, #191919);
  border-color: var(--study-control-edge, #191919);
  color: var(--study-accent-ink, #fff);
}
.study-quiz-settings__choice:has(:checked) > small { color: inherit; }
.study-quiz-settings :is(.study-quiz-settings__choice, .study-quiz-settings__type):has(:focus-visible) { outline: 2px solid var(--blue); outline-offset: -2px; }
.study-quiz-settings :is(.study-quiz-settings__choice, .study-quiz-settings__type):has(:checked):has(:focus-visible) {
  outline-color: var(--study-accent-ink, #fff);
}
.study-quiz-settings__footer { justify-content: space-between; flex-wrap: wrap; }
.study-quiz-settings__actions, .study-quiz-settings__quantity, .study-quiz-settings__stepper { display: flex; align-items: center; gap: 7px; }
.study-quiz-settings__quantity { font-size: 13px; }
.study-quiz-settings__stepper { gap: 2px; border: 1px solid var(--line); border-radius: var(--radius-sm); }
.study-quiz-settings__stepper input { width: 2.5rem; padding: 2px; text-align: center; appearance: textfield; background: transparent; color: inherit; border: 0; }
.study-quiz-settings__stepper input::-webkit-inner-spin-button { appearance: none; }

@media (hover: hover) {
  .study-quiz-settings :is(.study-quiz-settings__choice, .study-quiz-settings__type):has(input:not(:disabled)):hover {
    background: var(--study-accent, #191919);
    color: var(--study-accent-ink, #fff);
    border-color: var(--study-control-edge, #191919);
  }
  .study-quiz-settings__choice:hover > small { color: inherit; }
}

@media (prefers-reduced-motion: reduce) {
  .study-quiz-settings__type, .study-quiz-settings__choice { transition: none; }
}
</style>
