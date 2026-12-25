import React, { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { lazyPart } from './lazyPart'
import { captureWindowOrigin, useWindowMotion } from '../lib/window-motion'
import { THEME_LABEL } from '../lib/theme'
import { apiUrl, getSettings, probeModel, saveSettings } from '../api/client'
import { effectiveVisionMode, recallModelPatch } from '../lib/recallModelSettings'
import { notifyStudyModelsUpdated } from '../lib/studyPrefs'
import { AccountsList } from './AccountsDrawer'
import { RECIPE_ON } from '../lib/recipeAccess'
import { setComposerSwitch } from '../lib/composerSwitches'
import LiquidIndicator from './LiquidIndicator'
import SettingsProvider, { modelService, OLLAMA_PROFILE } from './SettingsProvider'
import FeatureRoutingCard from './FeatureRoutingCard'
import '../styles/settings.css'
import {
  IconArrowLeft, IconBook, IconCheck, IconChevron, IconClose, IconCloud, IconCpu,
  IconKey, IconListChecks, IconRefresh, IconTerminal, IconTheme, IconUser,
} from './Icons'

const StudyQuizSettingsPanel = lazyPart(() => import('./StudyQuizSettingsPanel'))
const EnvironmentModelsPanel = lazyPart(() => import('./EnvironmentModelsPanel'))

const SOURCE_LABEL = { local: '设置面板', environment: '环境变量', env: 'backend/.env', accounts: '扫码登录', overlay: '本次请求' }
const CHECK_LABELS = { connection: '连接', stream: '流式回复', usage: '用量', vision: '看图', tools: '工具调用', reasoning: '推理字段' }
const SEARCH_LABELS = { deepseek: 'DeepSeek Search', qwen: '千问联网搜索', searxng: 'SearXNG', tavily: 'Tavily' }
const VISION_MODE_LABELS = { same: '跟随主模型', separate: '独立配置', off: '已关闭（仅文字）' }
const ASR_LABELS = {
  auto: '自动（有千问 Key 优先云端，无则本机）',
  local: '仅本机（Qwen3-ASR / Whisper）',
  mlx: 'MLX Whisper（本机）',
  'faster-whisper': 'Faster-Whisper（本机）',
  whisper: 'Whisper（本机）',
  'qwen-local': 'Qwen3-ASR（本机）',
  'qwen-cloud': '千问 ASR（云端）',
  groq: 'Groq（云端）',
  paraformer: 'Paraformer（云端）',
}
const QWEN_BASE_URL = 'https://maas.qianwenaiapi.com/compatible-mode/v1'
const QWEN_TOKEN_PLAN_BASE_URL = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
const QWEN_KEYS_URL = 'https://platform.qianwenai.com/home/api-keys'
const QWEN_VISION_MODEL = 'qwen3-vl-plus'
const QWEN_FLAGSHIP_MODEL = 'qwen4-max'
const QWEN_DEEPSEEK_MODEL = 'deepseek-v3'
const ASR_FIELDS = {
  QWEN_LOCAL_RUNTIME: 'qwen-local',
  QWEN_LOCAL_MODEL: 'qwen-local',
  QWEN_LOCAL_ALIGNER: 'qwen-local',
  QWEN_ASR_MODEL: 'qwen-cloud',
  QWEN_ASR_API_KEY: 'qwen-cloud',
  DASHSCOPE_API_KEY: 'paraformer',
  GROQ_ASR_MODEL: 'groq',
  GROQ_ASR_API_KEY: 'groq',
}

const TABS = [
  {
    id: 'model',
    label: '云端 API',
    icon: IconCloud,
    note: '保存一个 API Key 后，视频问答、笔记整理、出题判题和作答提示可以共用这里的默认模型。',
  },
  {
    id: 'env',
    label: '本地 Ollama 与环境',
    shortLabel: '本地环境',
    icon: IconCpu,
    note: '一键安装 Ollama 与推荐本地模型，检测并修复本机运行环境。',
  },
  {
    id: 'routing',
    label: '用途分配',
    icon: IconListChecks,
    note: '统一分配问答、笔记、出题、判题与语音转写走云端 API 还是本地 Ollama。',
  },
  {
    id: 'accounts',
    label: '平台账号',
    icon: IconUser,
    note: '登录后能解析视频号等链接，读到更多评论。',
  },
  {
    id: 'storage',
    label: '备份与迁移',
    shortLabel: '备份迁移',
    icon: IconCloud,
    note: '按需备份笔记和题库，可选华为云 OBS。仅在确认时上传所选文件。',
  },
  {
    id: 'runtime',
    label: '本地运行',
    icon: IconTerminal,
    note: '本机推理架构、上下文长度与浏览器运行参数。',
  },
]

function isAsrField({ name }) {
  return name === 'ASR_BACKEND' || name === 'ASR_LOCAL_FALLBACK' || Object.hasOwn(ASR_FIELDS, name)
}

function runtimeField(field) {
  if (field.name !== 'RECIPE_ENABLED' || RECIPE_ON) return field
  return {
    ...field,
    label: '节点图本机服务',
    hint: '当前版本未包含节点画布，历史报告仍可阅读。此开关仅为带画布的客户端提供本机服务。「抄作业」对话命令已下线。',
  }
}

function FieldRow({
  field, value, formValue, secretInput, cleared, onField, onSecret, onClearSecret,
  disabled, inputDisabled, placeholder, models, changedOrigin, action, compact, showHint,
}) {
  const isSecret = field.type === 'secret'
  const source = value?.source
  const overridden = value?.overridden_by_env
  const configured = isSecret ? (value?.configured && !cleared && !changedOrigin) : Boolean(formValue)
  const hint = changedOrigin
    ? '服务地址已更换，请使用这个服务的密钥。'
    : value?.redacted ? '当前地址已隐藏，留空保留。' : compact && isSecret && !showHint ? '' : field.hint
  const fieldId = `set-${field.name}`
  const inputProps = { id: fieldId, disabled: disabled || inputDisabled, 'aria-describedby': hint ? `${fieldId}-hint` : undefined }
  return (
    <li className={`settings-field${compact ? ' settings-field--compact' : ''}`}>
      <div className="settings-field__head">
        <label className="settings-field__label" htmlFor={fieldId}>{field.label}</label>
        {compact ? null : <span className="settings-field__code">{field.name}</span>}
      </div>
      <div className="settings-field__value">
        {isSecret ? (
          <div className="settings-field__control">
            <input {...inputProps} type="password" value={secretInput}
              onChange={(e) => onSecret(field.name, e.target.value)}
              placeholder={placeholder || (cleared ? '将清除' : configured ? '已配置（留空保留）' : '未配置')}
              autoComplete="off" spellCheck={false} />
            {!disabled && (value?.local_configured || source === 'local' || cleared) ? (
              <button type="button" className="account-card__link" onClick={() => onClearSecret(field.name)}>
                {cleared ? '撤销清除' : '清除本地值'}
              </button>
            ) : null}
          </div>
        ) : field.type === 'select' ? (
          <select {...inputProps} value={formValue || field.default || field.options[0]?.value || ''}
            onChange={(e) => onField(field.name, e.target.value)}>
            {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        ) : (
          <div className={`settings-field__control${action ? ' settings-field__control--action' : ''}`}>
            <input {...inputProps} type={field.type === 'number' ? 'number' : 'text'} min={field.min} max={field.max}
              step={field.step} value={formValue} list={models?.length ? `choices-${field.name}` : undefined}
              onChange={(e) => onField(field.name, e.target.value)}
              autoComplete="off" spellCheck={false} placeholder={placeholder} />
            {models?.length ? <datalist id={`choices-${field.name}`}>{models.map((item) => <option key={item} value={item} />)}</datalist> : null}
            {action}
          </div>
        )}
        {hint ? <p id={`${fieldId}-hint`} className="settings-field__hint">{hint}</p> : null}
        {overridden || (!compact && configured && source) ? (
          <p className="settings-field__source">
            {overridden ? '当前由环境变量覆盖' : `来自 ${SOURCE_LABEL[source] || source}`}
          </p>
        ) : null}
      </div>
    </li>
  )
}

function StackedField({
  field, label, value, formValue, secretInput, cleared, onField, onSecret, onClearSecret,
  disabled, inputDisabled, placeholder, models, changedOrigin, headerAction, hintOverride, icon,
}) {
  if (!field) return null
  const isSecret = field.type === 'secret'
  const source = value?.source
  const overridden = value?.overridden_by_env
  const configured = isSecret ? (value?.configured && !cleared && !changedOrigin) : Boolean(formValue)
  const hint = changedOrigin
    ? '服务地址已更换，请使用这个服务的密钥。'
    : value?.redacted ? '当前地址已隐藏，留空保留。' : (hintOverride ?? field.hint)
  const fieldId = `set-${field.name}`
  const inputProps = { id: fieldId, disabled: disabled || inputDisabled, 'aria-describedby': hint ? `${fieldId}-hint` : undefined }
  const canClearSecret = isSecret && !disabled && (value?.local_configured || source === 'local' || cleared)

  return (
    <div className="settings-stack-field">
      <div className="settings-stack-field__head">
        <label className="settings-stack-field__label" htmlFor={fieldId}>{label || field.label}</label>
        <div className="settings-stack-field__actions">
          {canClearSecret ? (
            <button type="button" className="account-card__link" onClick={() => onClearSecret(field.name)}>
              {cleared ? '撤销清除' : '清除本地值'}
            </button>
          ) : null}
          {headerAction}
        </div>
      </div>
      {isSecret ? (
        <div className={`settings-stack-input${icon ? ' settings-stack-input--icon' : ''}`}>
          {icon}
          <input {...inputProps} type="password" value={secretInput}
            onChange={(e) => onSecret(field.name, e.target.value)}
            placeholder={placeholder || (cleared ? '将清除' : configured ? '已配置（留空保留）' : '未配置')}
            autoComplete="off" spellCheck={false} />
        </div>
      ) : field.type === 'select' ? (
        <select {...inputProps} className="settings-stack-select" value={formValue || field.default || field.options[0]?.value || ''}
          onChange={(e) => onField(field.name, e.target.value)}>
          {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      ) : (
        <div className="settings-stack-input">
          <input {...inputProps} type={field.type === 'number' ? 'number' : 'text'} min={field.min} max={field.max}
            step={field.step} value={formValue} list={models?.length ? `choices-${field.name}` : undefined}
            onChange={(e) => onField(field.name, e.target.value)}
            autoComplete="off" spellCheck={false} placeholder={placeholder} />
          {models?.length ? <datalist id={`choices-${field.name}`}>{models.map((item) => <option key={item} value={item} />)}</datalist> : null}
        </div>
      )}
      {hint ? <p id={`${fieldId}-hint`} className="settings-stack-field__hint">{hint}</p> : null}
      {overridden ? <p className="settings-stack-field__hint">当前由环境变量覆盖</p> : null}
    </div>
  )
}

function ProbeResults({ diagnostics, title }) {
  if (!diagnostics?.checks) return null
  return (
    <ul className="settings-probe-results" aria-label={title + '测试结果'} aria-live="polite">
      {Object.entries(diagnostics.checks).filter(([name]) => CHECK_LABELS[name]).map(([name, result]) => {
        const ResultIcon = result.ok ? IconCheck : IconClose
        const connectionOk = name === 'connection' && result.ok
        return (
          <li key={name} data-passed={Boolean(result.ok)}>
            <ResultIcon size={14} />
            <span>{connectionOk ? '连接正常' : `${CHECK_LABELS[name]} · ${result.ok ? '通过' : '未通过'}`}</span>
            {!connectionOk && result.message && result.message !== '通过' ? <small>{result.message}</small> : null}
          </li>
        )
      })}
    </ul>
  )
}

function ModelChoices({ models, model, disabled, onChoose }) {
  if (!models?.length) return null
  const id = model?.trim()
  const choices = models.includes(id) ? [id, ...models.filter((name) => name !== id)] : models
  return (
    <div className="settings-models">
      <p>可选模型</p>
      <div className="settings-models__choices" role="group" aria-label="可选模型">
        {choices.slice(0, 6).map((name) => (
          <button key={name} type="button" disabled={disabled} aria-pressed={name === id} onClick={() => onChoose(name)}>
            <span>{name}</span>
            {name === id ? <IconCheck size={15} /> : null}
          </button>
        ))}
      </div>
      {choices.length > 6 ? <p className="settings-models__hint">在模型名中输入可查找其余 {choices.length - 6} 个模型。</p> : null}
    </div>
  )
}

function handleSettingsKey(event) {
  if (event.key === 'Escape') event.stopPropagation()
  const dialog = event.currentTarget
  if (event.key !== 'Tab' || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey
    || event.target.closest('dialog') !== dialog) return

  // WebKit can skip buttons and checkable inputs even in a native modal.
  // Leave arrow keys to the tablist and radio groups, with one Tab stop per group.
  const controls = [...dialog.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]')]
    .filter((node) => {
      if (node === event.target) return true
      if (node.tabIndex < 0 || node.matches(':disabled')) return false
      if (node.closest('[inert], [hidden], [aria-hidden="true"], [aria-disabled="true"], details:not([open]) > :not(summary)')) return false
      if (!node.getClientRects().length || getComputedStyle(node).visibility !== 'visible') return false
      if (node.type === 'radio' && !node.checked && node.closest('[role="radiogroup"]')?.querySelector(':checked')) return false
      return true
    })
  const index = controls.indexOf(event.target)
  if (index < 0) return
  const next = controls[index + (event.shiftKey ? -1 : 1)] || (event.shiftKey ? controls.at(-1) : controls[0])
  next.focus()
  if (document.activeElement === next) event.preventDefault()
}

export default function SettingsPage({
  tab, onTabChange, onBackup, accountFocus, entranceOrigin, onClose, publicDemo, onModelChange, onSettingsSaved,
  themeChoice = 'system', onCycleTheme, studyNavEnabled = false, onToggleStudyNav, onOpenDocs,
}) {
  const effectiveTab = tab === 'quiz' ? 'routing' : tab
  const dialogRef = useRef(null)
  const tabsRef = useRef(null)
  const closeButtonRef = useRef(null)
  const bodyRef = useRef(null)
  const quizPanelRef = useRef(null)
  const startedOnBackdrop = useRef(false)
  const closing = useRef(false)
  const close = () => {
    if (closing.current) return
    closing.current = true
    onClose()
  }
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    dialog.showModal()
    closeButtonRef.current.focus({ preventScroll: true })
    return () => dialog.close()
  }, [])
  const frame = useWindowMotion(entranceOrigin)
  const [mobileView, setMobileView] = useState(() => (accountFocus || effectiveTab !== 'model' ? 'detail' : 'menu'))
  const previousView = useRef(mobileView)
  const prevTabRef = useRef(effectiveTab)
  useEffect(() => {
    if (prevTabRef.current !== effectiveTab) {
      prevTabRef.current = effectiveTab
      setMobileView('detail')
    }
  }, [effectiveTab])
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
    if (frame.current) frame.current.scrollTop = 0
    if (previousView.current !== mobileView) {
      previousView.current = mobileView
      const target = mobileView === 'detail'
        ? dialogRef.current.querySelector('.settings-mobile-back')
        : tabsRef.current.querySelector('[aria-selected="true"]')
      if (target?.getClientRects().length) target.focus()
    }
    setError('')
    setSaved(false)
  }, [effectiveTab, mobileView, frame])

  const [groups, setGroups] = useState([])
  const [values, setValues] = useState({})
  const [readonly, setReadonly] = useState(false)
  const [form, setForm] = useState({})
  const [secrets, setSecrets] = useState({})
  const [clearSecrets, setClearSecrets] = useState({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [diagnostics, setDiagnostics] = useState({})
  const [searchProviders, setSearchProviders] = useState([])
  const [probing, setProbing] = useState('')
  const [ollamaDot, setOllamaDot] = useState('unknown')
  const probeRequest = useRef(null)
  const focusQwen = useRef(false)
  const pendingRecall = useRef(new Set())

  const alive = useRef(true)
  const [loading, setLoading] = useState(true)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; probeRequest.current?.abort() }
  }, [])

  const apply = useCallback((data) => {
    if (data.groups) setGroups(data.groups)
    setValues(data.values || {})
    setSearchProviders(data.search_providers || [])
    const initial = {}
    for (const [name, meta] of Object.entries(data.values || {})) if ('value' in meta) initial[name] = meta.value ?? ''
    setForm(initial)
    setSecrets({}); setClearSecrets({}); setDiagnostics({})
  }, [])

  useEffect(() => {
    const abort = new AbortController()
    setLoading(true); setError('')
    getSettings(abort.signal).then((data) => {
      if (abort.signal.aborted) return
      apply(data); setReadonly(Boolean(data.readonly)); setLoading(false)
    }).catch((err) => {
      if (!abort.signal.aborted) { setError(err.message); setLoading(false) }
    })
    return () => abort.abort()
  }, [apply, retry])

  useEffect(() => {
    if (publicDemo) return undefined
    const abort = new AbortController()
    fetch(apiUrl('/api/study/recall/api/ai/ollama'), { signal: abort.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || abort.signal.aborted) return
        const available = Boolean(data.available ?? data.running ?? data.ok ?? data.models?.length)
        setOllamaDot(available ? 'ok' : 'bad')
      })
      .catch(() => {
        if (!abort.signal.aborted) setOllamaDot('bad')
      })
    return () => abort.abort()
  }, [publicDemo, effectiveTab])

  const modelFields = groups.find((group) => group.id === 'model')?.fields || []
  const routingGroup = groups.find((group) => group.id === 'routing')
  const visionModeField = modelFields.find((field) => field.name === 'VISION_MODE')
  const visionMode = effectiveVisionMode(form, modelService('LLM', form, modelFields).profile)
  const asrFields = modelFields.filter(isAsrField)
  const asrBackend = form.ASR_BACKEND || asrFields.find((f) => f.name === 'ASR_BACKEND')?.default || 'auto'
  const searchFields = modelFields.filter((field) => !/^(LLM|VISION)_/.test(field.name) && !field.internal && !isAsrField(field))

  const clearProbe = () => { setDiagnostics({}); setSaved(false) }
  const onBatchFields = (updates) => {
    const next = { ...form, ...updates }
    const reset = {}
    for (const prefix of ['LLM', 'VISION']) {
      if (modelService(prefix, form, modelFields, values).origin !== modelService(prefix, next, modelFields, values).origin) {
        reset[`${prefix}_API_KEY`] = ''
        reset[`${prefix}_EXTRA_HEADERS`] = ''
      }
    }
    if (Object.keys(reset).length) setSecrets((old) => ({ ...old, ...reset }))
    setForm(next)
    clearProbe()
  }
  const onField = (name, value) => {
    if (/^(LLM|VISION)_(PROVIDER|PRESET|BASE_URL)$/.test(name)) {
      onBatchFields({ [name]: value })
      return
    }
    setForm((old) => ({ ...old, [name]: value }))
    const modelRole = { LLM_MODEL: 'text', VISION_MODEL: 'vision' }[name]
    if (modelRole) {
      setDiagnostics((old) => ({ ...old, [modelRole]: { models: old[modelRole]?.models } }))
      setSaved(false)
    } else {
      clearProbe()
    }
  }
  const chooseProvider = (prefix, service, id) => {
    const native = id === 'ollama'
    const profile = native ? OLLAMA_PROFILE : service.preset?.presets?.[id]
    onBatchFields({
      ...(prefix === 'LLM' && id === 'huawei-maas' && visionMode === 'same' ? { VISION_MODE: 'off' } : {}),
      ...(service.provider ? { [service.provider.name]: native ? 'ollama' : 'openai' } : {}),
      ...(!native && service.preset ? { [service.preset.name]: id } : {}),
      [`${prefix}_BASE_URL`]: profile?.url || '',
      [`${prefix}_MODEL`]: profile?.model || '',
    })
  }
  const onSecret = (name, value) => {
    setSecrets((old) => ({ ...old, [name]: value }))
    setClearSecrets((old) => ({ ...old, [name]: false }))
    clearProbe()
  }
  const onClearSecret = (name) => {
    setSecrets((old) => ({ ...old, [name]: '' }))
    setClearSecrets((old) => ({ ...old, [name]: !old[name] }))
    clearProbe()
  }

  const agentMode = form.AGENT_MODE || values.AGENT_MODE?.value || 'classic'
  const recipeEnabled = (form.RECIPE_ENABLED || values.RECIPE_ENABLED?.value || '0') === '1'
  const fieldApplies = ({ name }) => {
    if (name.startsWith('VISION_') && name !== 'VISION_MODE') return visionMode === 'separate'
    if (name.startsWith('SWARM_')) return agentMode === 'swarm'
    if (['RECIPE_MODEL', 'RECIPE_THINKING', 'BLENDER_BRIDGE_PORT'].includes(name)) return recipeEnabled
    if (name === 'ASR_LOCAL_FALLBACK') return ['auto', 'qwen-cloud', 'paraformer', 'groq'].includes(asrBackend)
    return !ASR_FIELDS[name] || ASR_FIELDS[name] === form.ASR_BACKEND
  }
  const edits = (includes = () => true) => {
    const result = { values: {}, clear: [] }
    for (const group of groups) for (const field of group.fields) {
      const name = field.name
      if (!fieldApplies(field) || !includes(name)) continue
      if (field.type === 'secret') {
        if (secrets[name]) result.values[name] = secrets[name]
        else if (clearSecrets[name]) result.clear.push(name)
      } else if (!field.internal && (form[name] ?? '') !== (values[name]?.value || '')) {
        result.values[name] = form[name] ?? ''
      }
    }
    return result
  }

  const runProbe = async (role, action) => {
    const controller = new AbortController()
    probeRequest.current = controller
    setProbing(role + action)
    setError('')
    try {
      const usesText = role === 'text' || form.VISION_REUSE_KEY === 'on'
      const scope = (name) => name === 'VISION_MODE' || (usesText && name.startsWith('LLM_'))
        || (role === 'vision' && name.startsWith('VISION_'))
      const data = await probeModel(action, role, edits(scope), controller.signal)
      const result = action === 'models' ? { models: data.models, modelListMessage: data.message } : data
      if (alive.current) setDiagnostics((old) => ({ ...old, [role]: { ...old[role], ...result } }))
    } catch (err) {
      if (alive.current && !controller.signal.aborted) setError(err.message)
    } finally {
      if (alive.current) setProbing('')
    }
  }

  const syncRecallSettings = async (savedValues) => {
    if (publicDemo || !pendingRecall.current.size) return
    const patch = recallModelPatch(savedValues, modelFields, pendingRecall.current)
    if (Object.keys(patch).length) {
      try {
        const response = await fetch(apiUrl('/api/study/recall/api/ai/settings'), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        })
        if (!response.ok) throw new Error()
      } catch {
        throw new Error('主设置已保存，学习工作台同步失败。请再次点击保存重试。')
      }
      notifyStudyModelsUpdated()
    }
    pendingRecall.current.clear()
  }

  const save = async () => {
    setBusy(true); setError(''); setSaved(false)
    try {
      const { values: changed, clear } = edits()
      for (const [role, prefix] of [['text', 'LLM'], ['vision', 'VISION']]) {
        if (diagnostics[role]?.capabilities) changed[`${prefix}_CAPABILITIES`] = diagnostics[role].capabilities
      }
      const hasFrameChanges = Object.keys(changed).length > 0 || clear.length > 0
      let data = null
      if (effectiveTab !== 'routing' || hasFrameChanges) {
        data = await saveSettings(changed, clear)
        if (!alive.current) return
        apply(data)
        for (const name of [...Object.keys(changed), ...clear]) pendingRecall.current.add(name)
        if (Object.hasOwn(changed, 'AGENT_MODE')) setComposerSwitch('swarm', changed.AGENT_MODE === 'swarm')
        else if (clear.includes('AGENT_MODE')) setComposerSwitch('swarm', (data?.values?.AGENT_MODE?.value || 'classic') === 'swarm')
        onModelChange?.(data.vision !== false)
      }
      if (effectiveTab === 'routing') {
        await quizPanelRef.current?.save()
      }
      onSettingsSaved?.(data?.values?.RECIPE_ENABLED?.value)
      await syncRecallSettings(data?.values || values)
      if (alive.current) setSaved(true)
    } catch (err) {
      if (alive.current) setError(err.message)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const disabled = readonly || busy || loading || Boolean(probing)
  const activeGroup = groups.find((g) => g.id === effectiveTab)
  const hasCloudConfigured = Boolean(
    values.LLM_API_KEY?.configured || values.DEEPSEEK_API_KEY?.configured
    || (form.LLM_PROVIDER || values.LLM_PROVIDER?.value || '').toLowerCase() === 'ollama',
  )

  const drawField = (field, options) => field ? (
    <FieldRow key={field.name} field={field} value={values[field.name]} formValue={form[field.name] ?? ''}
      secretInput={secrets[field.name] || ''} cleared={Boolean(clearSecrets[field.name])}
      onField={onField} onSecret={onSecret} onClearSecret={onClearSecret} disabled={disabled} {...options} />
  ) : null

  const drawStackedField = (field, options) => field ? (
    <StackedField key={field.name} field={field} value={values[field.name]} formValue={form[field.name] ?? ''}
      secretInput={secrets[field.name] || ''} cleared={Boolean(clearSecrets[field.name])}
      onField={onField} onSecret={onSecret} onClearSecret={onClearSecret} disabled={disabled} {...options} />
  ) : null

  const renderPrimaryTextModel = () => {
    const fields = modelFields.filter((f) => f.name.startsWith('LLM_') && !f.internal)
    if (!fields.length) return null
    const service = modelService('LLM', form, fields, values)
    const savedService = modelService('LLM', Object.fromEntries(fields.map((f) => [f.name, values[f.name]?.value])), fields, values)
    const changedOrigin = service.origin !== savedService.origin
    const field = (suffix) => fields.find((item) => item.name === `LLM_${suffix}`)
    const advanced = fields.filter((item) => !['PRESET', 'BASE_URL', 'MODEL', 'API_KEY', 'REUSE_KEY', 'PROVIDER'].includes(item.name.slice(4)))
    const result = diagnostics.text
    const native = service.id === 'ollama'
    const isQwen = service.id === 'qwen'
    const isQwenTokenPlan = service.id === 'qwen-token-plan'
    const isHuaweiMaaS = service.id === 'huawei-maas'
    const maasVision = modelFields.find((f) => f.name === 'VISION_PRESET')?.presets?.['huawei-maas']
    const maasUrl = form.LLM_BASE_URL?.trim() || service.profile?.url
    const separateKey = Boolean(secrets.VISION_API_KEY || (values.VISION_API_KEY?.configured && !clearSecrets.VISION_API_KEY))
    const currentModel = form.LLM_MODEL || service.profile?.model
    const qwenUnifiedActive = isQwen && visionMode === 'same' && currentModel === QWEN_VISION_MODEL
    const qwenFlagshipActive = isQwen && visionMode === 'same' && currentModel === QWEN_FLAGSHIP_MODEL
    const qwenSplitActive = isQwen && visionMode === 'separate' && form.VISION_REUSE_KEY === 'on'
    const applyQwenCombo = (combo) => {
      if (combo === 'unified') {
        onBatchFields({
          LLM_PROVIDER: 'openai',
          LLM_PRESET: 'qwen',
          LLM_BASE_URL: QWEN_BASE_URL,
          LLM_MODEL: QWEN_VISION_MODEL,
          VISION_MODE: 'same',
          ASR_BACKEND: 'auto',
        })
      } else if (combo === 'flagship') {
        onBatchFields({
          LLM_PROVIDER: 'openai',
          LLM_PRESET: 'qwen',
          LLM_BASE_URL: QWEN_BASE_URL,
          LLM_MODEL: QWEN_FLAGSHIP_MODEL,
          VISION_MODE: 'same',
          ASR_BACKEND: 'auto',
        })
      } else {
        onBatchFields({
          LLM_PROVIDER: 'openai',
          LLM_PRESET: 'qwen',
          LLM_BASE_URL: QWEN_BASE_URL,
          LLM_MODEL: QWEN_DEEPSEEK_MODEL,
          VISION_MODE: 'separate',
          VISION_PROVIDER: 'openai',
          VISION_PRESET: 'qwen',
          VISION_BASE_URL: QWEN_BASE_URL,
          VISION_MODEL: QWEN_VISION_MODEL,
          VISION_REUSE_KEY: 'on',
          ASR_BACKEND: 'auto',
        })
      }
    }
    return (
      <section id="settings-role-text" className="settings-stack" aria-label="文本模型" tabIndex={-1}>
        <SettingsProvider service={service} title="文本模型" disabled={disabled}
          onChoose={(id) => chooseProvider('LLM', service, id)} />
        {isQwen ? (
          <div className="qwen-suite-card" role="region" aria-label="千问一站式组合">
            <p className="qwen-suite-card__desc">
              千问 AI 平台（qianwenai.com）一站式托管：只填这一个 API Key，即可同时驱动对话（Qwen / DeepSeek）、图像画面理解、千问语音转写（ASR）与联网搜索，无需下载本地运行环境。{' '}
              <a href={QWEN_KEYS_URL} target="_blank" rel="noopener noreferrer">前往 qianwenai.com 获取 Key ↗</a>
            </p>
            <div className="qwen-suite-card__actions">
              <button type="button" className="settings-chip" disabled={disabled} aria-pressed={qwenUnifiedActive}
                onClick={() => applyQwenCombo('unified')}>
                Qwen3-VL 一体（默认）
              </button>
              <button type="button" className="settings-chip" disabled={disabled} aria-pressed={qwenFlagshipActive}
                onClick={() => applyQwenCombo('flagship')}>
                Qwen4-Max 旗舰多模态
              </button>
              <button type="button" className="settings-chip" disabled={disabled} aria-pressed={qwenSplitActive}
                onClick={() => applyQwenCombo('deepseek-vl')}>
                DeepSeek 文本 + Qwen3-VL 视觉
              </button>
            </div>
          </div>
        ) : isQwenTokenPlan ? (
          <div className="qwen-suite-card" role="region" aria-label="千问 Token Plan 说明">
            <p className="qwen-suite-card__desc">
              千问 Token Plan（<code>{QWEN_TOKEN_PLAN_BASE_URL}</code>）请填写 <code>sk-sp-</code> 专属套餐 Key；如需同时复用千问云端语音转写（ASR）与联网搜索，建议选择上方「千问 AI 平台（qianwenai.com）」按量预设。{' '}
              <a href={QWEN_KEYS_URL} target="_blank" rel="noopener noreferrer">管理 API Keys ↗</a>
            </p>
          </div>
        ) : isHuaweiMaaS ? (
          <div className="qwen-suite-card" role="region" aria-label="华为云 MaaS 快捷配置">
            <p className="qwen-suite-card__desc">
              华为云 ModelArts Studio（MaaS）基于昇腾算力提供 OpenAI 兼容接口（默认 <code>{service.profile?.url}</code>，可按控制台地域替换为对应端点）。填写 API Key 后点击「测试连接」验证连通性与模型权限。
            </p>
            <div className="qwen-suite-card__actions">
              <button type="button" className="settings-chip" disabled={disabled}
                aria-pressed={visionMode === 'off' && currentModel === service.profile?.model}
                onClick={() => onBatchFields({
                  LLM_PROVIDER: 'openai',
                  LLM_PRESET: 'huawei-maas',
                  LLM_BASE_URL: maasUrl,
                  LLM_MODEL: service.profile.model,
                  VISION_MODE: 'off',
                })}>
                DeepSeek-V3 文本（默认）
              </button>
              <button type="button" className="settings-chip" disabled={disabled || separateKey || !maasVision}
                aria-pressed={!separateKey && visionMode === 'separate' && form.VISION_REUSE_KEY === 'on'
                  && form.VISION_PRESET === 'huawei-maas' && currentModel === service.profile?.model
                  && form.VISION_MODEL === maasVision?.model && form.VISION_BASE_URL === maasUrl}
                onClick={() => onBatchFields({
                  LLM_PROVIDER: 'openai',
                  LLM_PRESET: 'huawei-maas',
                  LLM_BASE_URL: maasUrl,
                  LLM_MODEL: service.profile.model,
                  VISION_MODE: 'separate',
                  VISION_PROVIDER: 'openai',
                  VISION_PRESET: 'huawei-maas',
                  VISION_BASE_URL: maasUrl,
                  VISION_MODEL: maasVision.model,
                  VISION_REUSE_KEY: 'on',
                })}>
                DeepSeek-V3 文本 + Qwen2.5-VL 视觉（复用密钥）
              </button>
              {separateKey ? <p className="settings-model__note">已有独立视觉密钥。如需复用，请在「独立视觉模型」中先清除该密钥。</p> : null}
            </div>
          </div>
        ) : null}
        {drawStackedField(field('BASE_URL'), {
          label: 'API 地址',
          placeholder: service.profile?.url || QWEN_BASE_URL,
          hintOverride: native ? '本机 Ollama 默认地址为 http://localhost:11434。' : '填到 /v1 这一级，后面会自动拼接 /chat/completions。',
        })}
        {drawStackedField(field('API_KEY'), {
          label: 'API Key',
          icon: <IconKey size={15} className="settings-stack-input__icon" />,
          inputDisabled: native,
          changedOrigin: !native && changedOrigin && Boolean(values.LLM_API_KEY?.configured),
          placeholder: native ? '本机 Ollama 无需 API Key' : undefined,
          hintOverride: '',
        })}
        {drawStackedField(field('MODEL'), {
          label: '默认模型',
          placeholder: service.profile?.model || '输入模型名',
          models: result?.models,
          hintOverride: probing.startsWith('text')
            ? '正在请求模型服务…'
            : result?.modelListMessage
              ? result.modelListMessage
              : result?.models?.length
                ? `已读取 ${result.models.length} 个模型`
                : '填好 Key 后点「测试连接」或「读取模型列表」，即可校验并选择可用模型。',
          headerAction: service.preset ? (
            <div className="settings-inline-actions">
              <button type="button" className="settings-inline-btn" disabled={disabled} onClick={() => runProbe('text', 'models')}>
                <IconRefresh size={13} /> 读取模型列表
              </button>
              <button type="button" className="settings-inline-btn" disabled={disabled} onClick={() => runProbe('text', 'test')}>
                测试连接
              </button>
            </div>
          ) : null,
        })}
        <ModelChoices models={result?.models} model={form.LLM_MODEL} disabled={disabled}
          onChoose={(name) => onField('LLM_MODEL', name)} />
        <ProbeResults diagnostics={result} title="文本模型" />
        {diagnostics.text?.checks?.tools?.ok === false
          ? <p className="settings-model__note" role="status">保存测试结果后，问答会关闭这个模型的工具调用。</p> : null}
        {advanced.length ? (
          <details className="settings-drawer">
            <summary>
              <span>协议选项</span>
              <small className="study-summary-tag">认证方式、请求头与代理</small>
            </summary>
            <div className="settings-drawer__body">
              <ul className="settings-fields settings-fields--rows">{advanced.map((item) => drawField(item))}</ul>
            </div>
          </details>
        ) : null}
      </section>
    )
  }

  const renderVisionDrawer = () => {
    const fields = modelFields.filter((f) => f.name.startsWith('VISION_') && !f.internal && f.name !== 'VISION_MODE')
    if (!fields.length && !visionModeField) return null
    const hasConnection = visionMode === 'separate'
    const service = modelService('VISION', form, fields, values)
    const savedService = modelService('VISION', Object.fromEntries(fields.map((f) => [f.name, values[f.name]?.value])), fields, values)
    const changedOrigin = service.origin !== savedService.origin
    const field = (suffix) => fields.find((item) => item.name === `VISION_${suffix}`)
    const advanced = fields.filter((item) => !['PRESET', 'BASE_URL', 'MODEL', 'API_KEY', 'REUSE_KEY', 'PROVIDER'].includes(item.name.slice(7)))
    const result = diagnostics.vision
    const native = service.id === 'ollama'
    return (
      <details className="settings-drawer" open={hasConnection || undefined}>
        <summary>
          <span>独立视觉模型</span>
          <small className="study-summary-tag">
            {VISION_MODE_LABELS[visionMode] || visionMode}
            {hasConnection && form.VISION_MODEL ? ` · ${form.VISION_MODEL}` : ''}
          </small>
        </summary>
        <div className="settings-drawer__body">
          <section id="settings-role-vision" className="settings-stack" aria-label="视觉模型" tabIndex={-1}>
            {drawStackedField(visionModeField, { formValue: visionMode, label: '画面理解方式', hintOverride: visionMode === 'off' ? '问答只使用语音转写和画面文字。' : '' })}
            {hasConnection ? (
              <>
                <SettingsProvider service={service} title="视觉模型" disabled={disabled}
                  onChoose={(id) => chooseProvider('VISION', service, id)} />
                {drawStackedField(field('BASE_URL'), { label: 'API 地址', placeholder: service.profile?.url || 'https://…/v1', hintOverride: '' })}
                {drawStackedField(field('API_KEY'), {
                  label: 'API Key',
                  icon: <IconKey size={15} className="settings-stack-input__icon" />,
                  inputDisabled: native,
                  changedOrigin: !native && changedOrigin && Boolean(values.VISION_API_KEY?.configured),
                  placeholder: native ? '本机 Ollama 无需 API Key' : undefined,
                  hintOverride: '',
                })}
                {drawStackedField(field('REUSE_KEY'), { disabled: disabled || native })}
                {drawStackedField(field('MODEL'), {
                  label: '视觉模型名',
                  placeholder: service.profile?.model || '输入模型名',
                  models: result?.models,
                  hintOverride: probing.startsWith('vision')
                    ? '正在请求视觉模型服务…'
                    : result?.modelListMessage
                      ? result.modelListMessage
                      : result?.models?.length
                        ? `已读取 ${result.models.length} 个模型`
                        : '',
                  headerAction: service.preset ? (
                    <div className="settings-inline-actions">
                      <button type="button" className="settings-inline-btn" disabled={disabled} onClick={() => runProbe('vision', 'models')}>
                        <IconRefresh size={13} /> 读取模型列表
                      </button>
                      <button type="button" className="settings-inline-btn" disabled={disabled} onClick={() => runProbe('vision', 'test')}>
                        测试连接
                      </button>
                    </div>
                  ) : null,
                })}
                <ModelChoices models={result?.models} model={form.VISION_MODEL} disabled={disabled}
                  onChoose={(name) => onField('VISION_MODEL', name)} />
                <ProbeResults diagnostics={result} title="视觉模型" />
                {advanced.length ? (
                  <details className="settings-advanced">
                    <summary>协议选项</summary>
                    <ul className="settings-fields settings-fields--rows">{advanced.map((item) => drawField(item))}</ul>
                  </details>
                ) : null}
              </>
            ) : null}
            {visionMode === 'same' && diagnostics.text?.checks?.vision?.ok === false
              ? <p className="settings-model__note" role="status">请选择独立视觉模型，或使用仅文字模式。</p> : null}
          </section>
        </div>
      </details>
    )
  }

  const activeTab = TABS.find((item) => item.id === effectiveTab) || TABS[0]
  const needsSaveBar = effectiveTab === 'routing' || (!['accounts', 'env'].includes(effectiveTab) && Boolean(activeGroup))
  const pendingEdits = edits()
  const isDirty = !readonly && (Object.keys(pendingEdits.values).length > 0 || pendingEdits.clear.length > 0)
  const activeModelName = (form.LLM_MODEL || values.LLM_MODEL?.value || '').trim()
  const tabSubtitle = {
    model: hasCloudConfigured ? (activeModelName ? `已配置 · ${activeModelName}` : '已配置 API Key') : '配置模型服务商与 API Key',
    env: ollamaDot === 'ok' ? 'Ollama 运行中' : '安装本地 Ollama 与运行依赖',
    routing: '分配问答、笔记、出题与转写',
    accounts: 'B 站、微信视频号与小红书登录',
    storage: '本地备份与云端对象存储',
    runtime: '推理架构与本地运行参数',
  }

  return (
    <dialog ref={dialogRef} className="settings-page" aria-labelledby="settings-title"
      onKeyDown={handleSettingsKey}
      onCancel={(event) => { event.preventDefault(); close() }}
      onPointerDown={(event) => { startedOnBackdrop.current = event.target === event.currentTarget }}
      onClick={(event) => {
        if (event.target === event.currentTarget && startedOnBackdrop.current) close()
        startedOnBackdrop.current = false
      }}>
      <div ref={frame} className="settings-frame" data-mobile-view={mobileView}>
        <aside className="settings-rail ink">
          <h1 id="settings-title">设置</h1>
          <nav ref={tabsRef} className="settings-tabs" role="tablist" aria-label="设置分类" onKeyDown={(e) => {
            const delta = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
            if (!delta && !['Home', 'End'].includes(e.key)) return
            e.preventDefault()
            const index = e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : (TABS.findIndex((t) => t.id === effectiveTab) + delta + TABS.length) % TABS.length
            onTabChange(TABS[index].id)
            e.currentTarget.querySelectorAll('[role="tab"]')[index]?.focus()
          }}>
            <LiquidIndicator
              containerRef={tabsRef}
              activeKey={effectiveTab}
              axis="auto"
              className="settings-tabs__liquid"
            />
            {TABS.map((t) => {
              const isActive = effectiveTab === t.id
              const dotClass = t.id === 'model'
                ? (hasCloudConfigured ? 'ok' : '')
                : t.id === 'env'
                  ? (ollamaDot === 'ok' ? 'ok' : ollamaDot === 'bad' ? 'bad' : '')
                  : null
              return (
                <button key={t.id} type="button" role="tab" id={`settings-tab-${t.id}`}
                  aria-selected={isActive} aria-controls="settings-content"
                  tabIndex={isActive ? 0 : -1}
                  className={`settings-tab${isActive ? ' is-active' : ''}`}
                  onClick={() => { onTabChange(t.id); setMobileView('detail') }}>
                  <span className="settings-tab__icon" aria-hidden="true"><t.icon size={16} /></span>
                  <span className="settings-tab__copy">
                    <span className="settings-tab__label">{t.label}</span>
                    <span className="settings-tab__sub" aria-hidden="true">{tabSubtitle[t.id]}</span>
                  </span>
                  {dotClass !== null ? <i className={`settings-tab__dot${dotClass ? ` is-${dotClass}` : ''}`} aria-hidden="true" /> : null}
                  <IconChevron size={16} className="settings-tab__chevron" />
                </button>
              )
            })}
          </nav>
          <div className="settings-rail__footer">
            {onToggleStudyNav ? (
              <button
                type="button"
                className="settings-rail__tool"
                aria-pressed={studyNavEnabled}
                onClick={onToggleStudyNav}
                title="控制导航栏是否显示「学习」（整合练习、知识库、错题本）；隐藏后仍可通过快捷搜索打开"
              >
                <span className="settings-tool__icon" aria-hidden="true"><IconListChecks size={15} /></span>
                <span className="settings-tool__text">
                  <span className="settings-tool__full">学习入口：{studyNavEnabled ? '已显示' : '已隐藏'}</span>
                  <span className="settings-tool__short" aria-hidden="true">学习入口</span>
                </span>
                <span className="settings-tool__switch" aria-hidden="true" />
              </button>
            ) : null}
            {onCycleTheme ? (
              <button type="button" className="settings-rail__tool btn--theme" onClick={(e) => onCycleTheme(e.currentTarget)}
                title={`主题：${THEME_LABEL[themeChoice] || '跟随系统'}（点击切换）`}
                aria-label={`主题：${THEME_LABEL[themeChoice] || '跟随系统'}`}>
                <span className="settings-tool__icon" aria-hidden="true"><IconTheme size={15} /></span>
                <span className="settings-tool__text">
                  <span className="btn--theme__label settings-tool__full">主题：{THEME_LABEL[themeChoice] || '跟随系统'}</span>
                  <span className="settings-tool__short" aria-hidden="true">外观主题</span>
                </span>
                <span className="settings-tool__value" aria-hidden="true">{THEME_LABEL[themeChoice] || '跟随系统'}</span>
                <IconChevron size={16} className="settings-tool__chevron" />
              </button>
            ) : null}
            {onOpenDocs ? (
              <button type="button" className="settings-rail__tool" onClick={(e) => {
                const origin = captureWindowOrigin(e.currentTarget)
                close()
                onOpenDocs(origin)
              }}>
                <span className="settings-tool__icon" aria-hidden="true"><IconBook size={15} /></span>
                <span className="settings-tool__text">使用文档</span>
                <IconChevron size={16} className="settings-tool__chevron" />
              </button>
            ) : null}
            <p className="settings-rail__note">Key 只保存在本机后端，页面不暴露明文。</p>
          </div>
        </aside>

        <section className="settings-surface" aria-labelledby="settings-section-title">
          <header className="settings-page__head">
            <button type="button" className="settings-mobile-back" aria-label="返回设置目录" onClick={() => setMobileView('menu')}>
              <IconArrowLeft size={17} />
              <span>设置</span>
            </button>
            <div className="settings-page__heading">
              <h2 id="settings-section-title">{activeTab?.label}</h2>
              {activeTab?.note && !(publicDemo && readonly && effectiveTab === 'model') ? <p>{activeTab.note}</p> : null}
            </div>
            <button ref={closeButtonRef} type="button" className="btn btn--ghost settings-close"
              aria-label="关闭设置" title="关闭设置" onClick={close}>
              <IconClose size={18} />
            </button>
          </header>

          <div ref={bodyRef} className="settings-body" role="tabpanel" id="settings-content"
            aria-labelledby={`settings-tab-${effectiveTab}`}
            aria-busy={!['env', 'accounts'].includes(effectiveTab) && loading}>
            {activeTab?.note && !(publicDemo && readonly && effectiveTab === 'model') ? (
              <p className="settings-mobile-note">{activeTab.note}</p>
            ) : null}
            {loading && !['env', 'accounts'].includes(effectiveTab) ? <p role="status">正在读取设置…</p> : null}
            {error && !groups.length && !['env', 'accounts'].includes(effectiveTab) ? <button type="button" onClick={() => setRetry((n) => n + 1)}>重试</button> : null}
            {error ? <p className="field-error" role="alert">{error}</p> : null}
            {saved ? (
              <p className="settings-saved" role="status">
                已保存。{effectiveTab === 'model' ? '问答与学习工作台设置已同步更新。' : effectiveTab === 'routing' ? '用途分配与出题偏好已更新。' : null}
              </p>
            ) : null}
            {effectiveTab === 'storage' && <>
              <p>{publicDemo
                ? '网页端云存储由站点按配置统一托管，各正式账号数据严格隔离；登录后可随时上传、拉取与分享自己的备份。'
                : '本地端存储由你自行管理，默认保存在本机。如需同步到云端，可按需配置对象存储并保存。'}</p>
              <button type="button" className="btn btn--dark" disabled={isDirty || busy} onClick={() => onBackup()}>
                打开备份与迁移
              </button>
              {isDirty && <p>请先保存设置。</p>}
            </>}
            {readonly && !['env', 'accounts', 'storage'].includes(effectiveTab) ? (
              <p className="mono-sm muted settings-readonly">模型由站点管理，本地启动后可以配置自己的 API</p>
            ) : null}

            {effectiveTab === 'env' ? (
              <Suspense fallback={<p role="status">正在加载本地 Ollama 与运行环境…</p>}>
                <EnvironmentModelsPanel publicDemo={publicDemo} focusQwen={focusQwen} />
              </Suspense>
            ) : effectiveTab === 'routing' ? (
              <>
                <FeatureRoutingCard
                  routingGroup={routingGroup}
                  form={form}
                  values={values}
                  secrets={secrets}
                  disabled={disabled}
                  publicDemo={publicDemo}
                  onField={onField}
                  onBatchFields={onBatchFields}
                  onOpenEnv={() => onTabChange('env')}
                />
                <Suspense fallback={<p role="status">正在加载学习工作台用途分配…</p>}>
                  <StudyQuizSettingsPanel ref={quizPanelRef} publicDemo={publicDemo} disabled={busy} />
                </Suspense>
              </>
            ) : effectiveTab === 'accounts' ? (
              <>
                {publicDemo ? <p className="mono-sm muted">绑定你自己的平台账号后，登录凭证加密保存，只用于你自己导入的视频，随时可以解除绑定</p> : null}
                <AccountsList focus={accountFocus} mine={publicDemo} />
              </>
            ) : activeGroup && effectiveTab === 'model' ? (
              <>
                {renderPrimaryTextModel()}
                {renderVisionDrawer()}
                {asrFields.length ? (
                  <details className="settings-drawer">
                    <summary>
                      <span>语音转写 (ASR)</span>
                      <small className="study-summary-tag">
                        {asrBackend === 'auto' && hasCloudConfigured && modelService('LLM', form, modelFields, values).id === 'qwen'
                          ? '自动（已复用千问云端 ASR）'
                          : (ASR_LABELS[asrBackend] || asrBackend)}
                      </small>
                    </summary>
                    <div className="settings-drawer__body">
                      <section id="settings-role-asr" className="settings-model" aria-label="语音转写" tabIndex={-1}>
                        <ul className="settings-fields settings-fields--rows">
                          {asrFields.filter(fieldApplies).map((field) => drawField(
                            field.name === 'ASR_BACKEND' ? { ...field, label: '服务商' } : field,
                            { compact: true, showHint: true },
                          ))}
                        </ul>
                        {!publicDemo && !readonly ? (
                          <button type="button" className="settings-control-button" disabled={disabled || isDirty}
                            onClick={() => { focusQwen.current = true; onTabChange('env') }}>
                            {isDirty ? '保存后可检查本机千问' : '检查本机千问与模型文件'}
                          </button>
                        ) : null}
                      </section>
                    </div>
                  </details>
                ) : null}
                {searchFields.length ? (
                  <details className="settings-drawer">
                    <summary>
                      <span>搜索与代理</span>
                      <small className="study-summary-tag">
                        {searchProviders.length ? searchProviders.map((id) => SEARCH_LABELS[id] || id).join(' → ') : '未配置（填千问或 DeepSeek Key 自动启用）'}
                      </small>
                    </summary>
                    <div className="settings-drawer__body">
                      <p className="mono-sm muted">
                        {searchProviders.length
                          ? `联网搜索顺序：${searchProviders.map((id) => SEARCH_LABELS[id] || id).join(' → ')}`
                          : '联网搜索未配置：填写上方千问 AI 平台 Key（自动走千问联网搜索）或下方 DeepSeek Search / Tavily Key 后即刻生效。'}
                      </p>
                      <ul className="settings-fields settings-fields--rows">{searchFields.map((f) => drawField(f))}</ul>
                    </div>
                  </details>
                ) : null}
              </>
            ) : activeGroup ? (() => {
              const visible = activeGroup.fields.filter(fieldApplies).map(runtimeField)
              const primary = visible.filter((f) => !f.advanced)
              const advanced = visible.filter((f) => f.advanced)
              return (
                <>
                  <ul className="settings-fields settings-fields--rows">{primary.map((f) => drawField(f))}</ul>
                  {advanced.length ? (
                    <details className="settings-drawer">
                      <summary>
                        <span>高级推理与系统开关</span>
                        <small className="study-summary-tag">联网、OCR、经验库、预算与并发槽位</small>
                      </summary>
                      <div className="settings-drawer__body">
                        <ul className="settings-fields settings-fields--rows">{advanced.map((f) => drawField(f))}</ul>
                      </div>
                    </details>
                  ) : null}
                </>
              )
            })() : null}
          </div>

          {needsSaveBar ? (
            <div className="settings-actions">
              {isDirty ? <span className="settings-actions__dirty">有未保存的修改</span> : null}
              <button type="button" className="btn btn--ghost settings-actions__cancel" onClick={close}>关闭</button>
              <button type="button" className="btn btn--dark" onClick={save} disabled={effectiveTab === 'routing' ? busy : disabled}>
                {busy ? '保存中…' : '保存'}
              </button>
            </div>
          ) : null}
        </section>
      </div>
    </dialog>
  )
}
