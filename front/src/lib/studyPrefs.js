const STORAGE_KEY = 'frameseek.study.quiz-prefs.v1'
const PREFS_EVENT = 'frameseek:study-prefs'
const MODELS_EVENT = 'frameseek:study-models-updated'

export const MIN_QUIZ_COUNT = 1
export const MAX_QUIZ_COUNT = 30
export const STUDY_SOURCE_MODE_CHOICES = [
  { id: 'material_only', label: '仅基于当前视频/资料出题', hint: '完全依据当前视频或讲义素材生成（默认）' },
  { id: 'prefer_authoritative', label: '优先匹配权威题源，不足由 AI 补充', hint: '优先召回本地真题池/Anki/Codeforces 公开题源' },
]
export const DEFAULT_STUDY_PREFS = Object.freeze({ types: [], model: 'frameseek', count: '8', sourceMode: 'material_only', allowVariants: false, dynamicUi: false })

export const STUDY_MODEL_CHOICES = [
  { id: 'frameseek', label: '帧寻默认', hint: '复用主站模型配置' },
  { id: 'recall-api', label: '云端 API', hint: '使用学习工作台独立云端模型' },
  { id: 'recall-ollama', label: '本地 Ollama', hint: '使用本机 Ollama 模型' },
]

export const QUESTION_TYPE_GROUPS = [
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

const LEGACY_TYPE_ALIASES = { cloze: 'passage_cloze' }
const VALID_TYPES = new Set(QUESTION_TYPE_GROUPS.flatMap((group) => group.options.map((option) => option.value)))
const VALID_MODELS = new Set(STUDY_MODEL_CHOICES.map((choice) => choice.id))
const VALID_SOURCE_MODES = new Set(STUDY_SOURCE_MODE_CHOICES.map((choice) => choice.id))

export function normalizeStudyPrefs(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const types = Array.isArray(input.types)
    ? [...new Set(
        input.types
          .filter((item) => typeof item === 'string')
          .map((item) => LEGACY_TYPE_ALIASES[item] || item)
          .filter((item) => VALID_TYPES.has(item)),
      )]
    : []
  const model = typeof input.model === 'string' && VALID_MODELS.has(input.model)
    ? input.model
    : DEFAULT_STUDY_PREFS.model
  const parsedCount = Number(input.count)
  const count = Number.isFinite(parsedCount)
    ? String(Math.min(MAX_QUIZ_COUNT, Math.max(MIN_QUIZ_COUNT, Math.round(parsedCount))))
    : DEFAULT_STUDY_PREFS.count
  const sourceMode = typeof input.sourceMode === 'string' && VALID_SOURCE_MODES.has(input.sourceMode)
    ? input.sourceMode
    : DEFAULT_STUDY_PREFS.sourceMode
  const allowVariants = input.allowVariants === true
  const dynamicUi = input.dynamicUi === true
  return { types, model, count, sourceMode, allowVariants, dynamicUi }
}

export function loadStudyPrefs(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    const raw = storage?.getItem(STORAGE_KEY)
    return raw ? normalizeStudyPrefs(JSON.parse(raw)) : { ...DEFAULT_STUDY_PREFS, types: [] }
  } catch {
    return { ...DEFAULT_STUDY_PREFS, types: [] }
  }
}

export function saveStudyPrefs(patch, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const current = loadStudyPrefs(storage)
  const next = normalizeStudyPrefs({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) })
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota or private-mode restrictions; runtime listeners still receive updates.
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: next }))
  }
  return next
}

export function subscribeStudyPrefs(listener) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const onPrefs = (event) => listener(normalizeStudyPrefs(event?.detail || loadStudyPrefs()))
  const onStorage = (event) => {
    if (event.key === STORAGE_KEY) listener(loadStudyPrefs())
  }
  window.addEventListener(PREFS_EVENT, onPrefs)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(PREFS_EVENT, onPrefs)
    window.removeEventListener('storage', onStorage)
  }
}

export function notifyStudyModelsUpdated() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(MODELS_EVENT))
  }
}

export function subscribeStudyModelsUpdated(listener) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  window.addEventListener(MODELS_EVENT, listener)
  return () => window.removeEventListener(MODELS_EVENT, listener)
}
