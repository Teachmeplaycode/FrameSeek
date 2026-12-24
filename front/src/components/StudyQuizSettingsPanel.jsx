import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useState } from 'react'
import { apiUrl } from '../api/client'
import { IconCheck } from './Icons'
import {
  loadStudyPrefs,
  MAX_QUIZ_COUNT,
  MIN_QUIZ_COUNT,
  notifyStudyModelsUpdated,
  QUESTION_TYPE_GROUPS,
  saveStudyPrefs,
  STUDY_MODEL_CHOICES,
  STUDY_SOURCE_MODE_CHOICES,
} from '../lib/studyPrefs'

const REASONING_EFFORTS = [
  { value: 'none', label: '关闭' },
  { value: 'low', label: '低' },
  { value: 'high', label: '高' },
  { value: 'max', label: '最高' },
]

const MODEL_ROLES = [
  { source: 'generator', label: '资料整理与出题', hint: '提炼知识点、整理题库和生成练习' },
  { source: 'codeReviewer', label: 'AI 判题', hint: '评判文本题、编程题与计算证明' },
  { source: 'visionReviewer', label: '视觉判题', hint: '评判题图、手写照片与画板作答' },
  { source: 'assistProvider', label: '作答提示与背诵比对', hint: '提示思路与检查背诵遗漏' },
  { source: 'completionProvider', label: '编程补全', hint: '代码编辑器自动补全建议' },
  { source: 'typeReviewProvider', label: '题型复核', hint: '导入题库时核对题目类型' },
]

async function fetchJson(path, options) {
  const response = await fetch(apiUrl(path), options)
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(typeof payload?.detail === 'string' ? payload.detail : `HTTP ${response.status}`)
  }
  return payload
}

const StudyQuizSettingsPanel = forwardRef(function StudyQuizSettingsPanel({ publicDemo, disabled }, ref) {
  const initial = useMemo(() => loadStudyPrefs(), [])
  const [types, setTypes] = useState(initial.types)
  const [model, setModel] = useState(initial.model)
  const [sourceMode, setSourceMode] = useState(initial.sourceMode)
  const [allowVariants, setAllowVariants] = useState(Boolean(initial.allowVariants))
  const [dynamicUi, setDynamicUi] = useState(Boolean(initial.dynamicUi))
  const [count, setCount] = useState(initial.count)
  const [models, setModels] = useState([])
  const [recallSaved, setRecallSaved] = useState(null)
  const [recallDraft, setRecallDraft] = useState(null)
  const [recallUnavailable, setRecallUnavailable] = useState('')

  const refreshModels = useCallback(async (signal) => {
    try {
      const data = await fetchJson('/api/study/models', signal ? { signal } : undefined)
      if (Array.isArray(data?.models)) setModels(data.models)
    } catch {
      // Quiet fallback: preference cards still display clean labels without live model pills.
    }
  }, [])

  useEffect(() => {
    if (publicDemo) return undefined
    const controller = new AbortController()
    let active = true

    void refreshModels(controller.signal)

    fetchJson('/api/study/recall/api/ai/settings', { signal: controller.signal })
      .then((data) => {
        if (!active || !data || typeof data !== 'object') return
        setRecallSaved(data)
        setRecallDraft(data)
        setRecallUnavailable('')
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return
        setRecallUnavailable(err?.message || '当前环境未启用独立学习模型服务，基础出题偏好仍可正常保存。')
      })

    return () => {
      active = false
      controller.abort()
    }
  }, [publicDemo, refreshModels])

  const numericCount = Number(count)
  const validCount = Number.isInteger(numericCount) && numericCount >= MIN_QUIZ_COUNT && numericCount <= MAX_QUIZ_COUNT

  const modelInfoMap = useMemo(() => new Map(models.map((item) => [item.id, item])), [models])

  const toggleType = (value) => {
    setTypes((prev) => (prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value]))
  }

  const stepCount = (delta) => {
    const base = Number.isFinite(numericCount) ? numericCount : 8
    const next = Math.min(MAX_QUIZ_COUNT, Math.max(MIN_QUIZ_COUNT, Math.round(base + delta)))
    setCount(String(next))
  }

  const updateRecall = (patch) => {
    setRecallDraft((prev) => (prev ? { ...prev, ...patch } : prev))
  }

  useImperativeHandle(ref, () => ({
    async save() {
      const parsed = Number(count)
      if (!Number.isInteger(parsed) || parsed < MIN_QUIZ_COUNT || parsed > MAX_QUIZ_COUNT) {
        throw new Error(`默认题目数量请填写 ${MIN_QUIZ_COUNT} 到 ${MAX_QUIZ_COUNT} 之间的整数。`)
      }
      saveStudyPrefs({ types, model, count: String(parsed), sourceMode, allowVariants, dynamicUi })

      const recallDirty = Boolean(
        !publicDemo
        && recallDraft
        && JSON.stringify(recallDraft) !== JSON.stringify(recallSaved),
      )
      if (recallDirty) {
        const updated = await fetchJson('/api/study/recall/api/ai/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(recallDraft),
        })
        setRecallSaved(updated)
        setRecallDraft(updated)
        notifyStudyModelsUpdated()
        await refreshModels()
      }
    },
  }), [allowVariants, count, dynamicUi, model, publicDemo, recallDraft, recallSaved, refreshModels, sourceMode, types])

  return (
    <div className="study-settings">
      {!publicDemo && recallDraft ? (
        <section className="settings-model" aria-label="学习工作台用途分配">
          <h3 className="settings-model__title">学习工作台用途分配</h3>
          <div className="settings-model__card routing-card">
            <p className="routing-summary">
              云端 API 与本地 Ollama 已在左侧页签统一配置；这里可单独指定出题、判题与作答提示使用云端还是本地。
            </p>
            <ul className="study-roles">
              {MODEL_ROLES.map((role) => {
                const current = recallDraft[role.source] === 'ollama' ? 'ollama' : 'api'
                return (
                  <li key={role.source} className="study-role">
                    <div className="study-role__info">
                      <strong>{role.label}</strong>
                      <span>{role.hint}</span>
                    </div>
                    <div className="study-role-toggle" role="group" aria-label={`${role.label}模型来源`}>
                      <button
                        type="button"
                        disabled={disabled}
                        aria-pressed={current === 'api'}
                        onClick={() => updateRecall({ [role.source]: 'api' })}
                      >云端 API</button>
                      <button
                        type="button"
                        disabled={disabled}
                        aria-pressed={current === 'ollama'}
                        onClick={() => updateRecall({ [role.source]: 'ollama' })}
                      >本地 Ollama</button>
                    </div>
                  </li>
                )
              })}
            </ul>
          </div>
        </section>
      ) : null}

      <details className="settings-drawer">
        <summary>
          <span>默认出题偏好</span>
          <small className="study-summary-tag">
            每轮 {count} 题 · {types.length ? `已选 ${types.length} 种题型` : '自动选题型'}
          </small>
        </summary>
        <div className="settings-drawer__body">
          <ul className="settings-fields settings-fields--rows">
            <li className="settings-field settings-field--compact">
              <div className="settings-field__head">
                <label className="settings-field__label" htmlFor="study-pref-count">默认题目数量</label>
              </div>
              <div className="settings-field__value">
                <div className="study-pref-row">
                  <div className="study-pref-stepper">
                    <button
                      type="button"
                      className="settings-control-button"
                      aria-label="减少默认题量"
                      disabled={disabled || numericCount <= MIN_QUIZ_COUNT}
                      onClick={() => stepCount(-1)}
                    >−</button>
                    <input
                      id="study-pref-count"
                      type="number"
                      min={MIN_QUIZ_COUNT}
                      max={MAX_QUIZ_COUNT}
                      step={1}
                      disabled={disabled}
                      value={count}
                      onChange={(e) => setCount(e.target.value)}
                    />
                    <button
                      type="button"
                      className="settings-control-button"
                      aria-label="增加默认题量"
                      disabled={disabled || numericCount >= MAX_QUIZ_COUNT}
                      onClick={() => stepCount(1)}
                    >+</button>
                  </div>
                  <span className="study-pref-note">每轮 {MIN_QUIZ_COUNT}–{MAX_QUIZ_COUNT} 题</span>
                </div>
                {!validCount ? <p className="field-error">请输入 {MIN_QUIZ_COUNT} 到 {MAX_QUIZ_COUNT} 之间的整数</p> : null}
              </div>
            </li>

            <li className="settings-field settings-field--compact">
              <div className="settings-field__head">
                <span className="settings-field__label">出题来源模式</span>
              </div>
              <div className="settings-field__value">
                <div className="study-pref-models" role="radiogroup" aria-label="出题来源模式">
                  {STUDY_SOURCE_MODE_CHOICES.map((choice) => {
                    const selected = sourceMode === choice.id
                    return (
                      <label key={choice.id} className={`study-pref-model${selected ? ' is-selected' : ''}`}>
                        <input
                          type="radio"
                          name="study-default-source-mode"
                          value={choice.id}
                          checked={selected}
                          disabled={disabled}
                          onChange={() => setSourceMode(choice.id)}
                        />
                        <span className="study-pref-model__title">
                          <strong>{choice.label}</strong>
                          {selected ? <IconCheck size={14} /> : null}
                        </span>
                        <small title={choice.hint}>{choice.hint}</small>
                      </label>
                    )
                  })}
                </div>
                {sourceMode === 'prefer_authoritative' ? (
                  <label className="study-pref-check" htmlFor="study-pref-variants" style={{ marginTop: '0.6rem' }}>
                    <input
                      id="study-pref-variants"
                      type="checkbox"
                      disabled={disabled}
                      checked={allowVariants}
                      onChange={(e) => setAllowVariants(e.target.checked)}
                    />
                    <span>允许基于权威母题生成变式题（替换数值或设问角度并自动校验）</span>
                  </label>
                ) : null}
              </div>
            </li>

            <li className="settings-field settings-field--compact">
              <div className="settings-field__head">
                <span className="settings-field__label">动态生成式界面</span>
              </div>
              <div className="settings-field__value">
                <label className="study-pref-check" htmlFor="study-pref-dynamic-ui">
                  <input
                    id="study-pref-dynamic-ui"
                    type="checkbox"
                    disabled={disabled}
                    checked={dynamicUi}
                    onChange={(e) => setDynamicUi(e.target.checked)}
                  />
                  <span>根据资料所属领域自动生成节点连线、快捷键、参数、曲线、配对、时间轴等交互题型</span>
                </label>
              </div>
            </li>

            <li className="settings-field settings-field--compact">
              <div className="settings-field__head">
                <span className="settings-field__label">默认出题模型</span>
              </div>
              <div className="settings-field__value">
                <div className="study-pref-models" role="radiogroup" aria-label="默认出题模型">
                  {STUDY_MODEL_CHOICES.map((choice) => {
                    const info = modelInfoMap.get(choice.id)
                    const selected = model === choice.id
                    const statusText = info
                      ? (info.configured ? (info.model || '已配置') : '未配置')
                      : choice.hint
                    return (
                      <label key={choice.id} className={`study-pref-model${selected ? ' is-selected' : ''}`}>
                        <input
                          type="radio"
                          name="study-default-model"
                          value={choice.id}
                          checked={selected}
                          disabled={disabled}
                          onChange={() => setModel(choice.id)}
                        />
                        <span className="study-pref-model__title">
                          <strong>{choice.label}</strong>
                          {selected ? <IconCheck size={14} /> : null}
                        </span>
                        <small title={statusText}>{statusText}</small>
                      </label>
                    )
                  })}
                </div>
              </div>
            </li>

            <li className="settings-field settings-field--compact">
              <div className="settings-field__head">
                <span className="settings-field__label">默认题型偏好</span>
              </div>
              <div className="settings-field__value">
                <div className="study-pref-types-head">
                  <span>{types.length ? `已选 ${types.length} 种题型` : '按资料自动选择题型'}</span>
                  {types.length ? (
                    <button type="button" className="account-card__link" disabled={disabled} onClick={() => setTypes([])}>
                      自动选题型
                    </button>
                  ) : null}
                </div>
                <div className="study-pref-type-groups">
                  {QUESTION_TYPE_GROUPS.map((group) => (
                    <div key={group.label} className="study-pref-type-group">
                      <span className="study-pref-type-group__label">{group.label}</span>
                      <div className="study-pref-types">
                        {group.options.map((option) => {
                          const checked = types.includes(option.value)
                          return (
                            <label key={option.value} className={`study-pref-type${checked ? ' is-selected' : ''}`}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabled}
                                onChange={() => toggleType(option.value)}
                              />
                              <span>{option.label}</span>
                            </label>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </li>

            {!publicDemo && recallDraft && recallDraft.provider === 'deepseek' ? (
              <>
                <li className="settings-field settings-field--compact">
                  <div className="settings-field__head">
                    <label className="settings-field__label" htmlFor="recall-reasoning-effort">出题推理强度</label>
                  </div>
                  <div className="settings-field__value">
                    <select
                      id="recall-reasoning-effort"
                      disabled={disabled}
                      value={recallDraft.reasoningEffort || 'none'}
                      onChange={(e) => updateRecall({ reasoningEffort: e.target.value })}
                    >
                      {REASONING_EFFORTS.map((item) => (
                        <option key={item.value} value={item.value}>{item.label}</option>
                      ))}
                    </select>
                  </div>
                </li>
                <li className="settings-field settings-field--compact">
                  <div className="settings-field__head">
                    <label className="settings-field__label" htmlFor="recall-web-search">知识点联网查证</label>
                  </div>
                  <div className="settings-field__value">
                    <label className="study-pref-check" htmlFor="recall-web-search">
                      <input
                        id="recall-web-search"
                        type="checkbox"
                        disabled={disabled}
                        checked={Boolean(recallDraft.webSearch)}
                        onChange={(e) => updateRecall({ webSearch: e.target.checked })}
                      />
                      <span>开启 DeepSeek 联网查证</span>
                    </label>
                  </div>
                </li>
              </>
            ) : null}
          </ul>
          {publicDemo ? (
            <p className="settings-model__note">独立学习模型与用途分配仅在本地运行时开放。</p>
          ) : recallUnavailable ? (
            <p className="settings-model__note">{recallUnavailable}</p>
          ) : null}
        </div>
      </details>
    </div>
  )
})

export default StudyQuizSettingsPanel
