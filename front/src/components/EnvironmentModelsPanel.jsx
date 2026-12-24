import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiUrl } from '../api/client'
import { notifyStudyModelsUpdated } from '../lib/studyPrefs'
import { IconDownload, IconRefresh, IconSearch } from './Icons'
import '../styles/terminal.css'

const ROLE_LABELS = {
  generator: '整理与出题',
  codeReviewer: 'AI 判题',
  visionReviewer: '视觉判题',
  assistProvider: '提示与背诵',
  completionProvider: '编程补全',
  typeReviewProvider: '题型复核',
}

const PLATFORM_LABELS = { macos: 'macOS', darwin: 'macOS', windows: 'Windows', win32: 'Windows', linux: 'Linux' }
const QWEN_STATUS = {
  unsupported: '设备不支持', dependencies: '缺少推理依赖', model: '缺少识别模型',
  aligner: '缺少对齐模型', models: '缺少两份模型', ready: '已就绪',
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`
}

function defaultSizeFor(sizes) {
  if (!Array.isArray(sizes) || !sizes.length) return ''
  const preferred = sizes.find((tag) => {
    const match = /^(\d+(?:\.\d+)?)b$/i.exec(tag)
    if (!match) return /m$/i.test(tag) || /^e\d+b$/i.test(tag)
    return Number(match[1]) <= 14
  })
  return preferred || sizes[0]
}

async function fetchJson(path, options) {
  const response = await fetch(apiUrl(path), options)
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const error = new Error(typeof payload?.detail === 'string' ? payload.detail : `HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  return payload
}

/** One line of what the machine has: [x] there, [ ] optional, [!] missing. */
function Dependency({ label, purpose, state, status, command, action, children }) {
  return (
    <li data-state={state}>
      <div className="env-dep">
        <p><strong>{label}</strong><span>{status}</span>{action}</p>
        <p className="term__help">{purpose}</p>
        {children}
        {command ? <code>{command}</code> : null}
      </div>
    </li>
  )
}

function QwenDependency({ item, job, busy, onInstall, focusQwen }) {
  const [confirm, setConfirm] = useState(false)
  const info = useRef(null)
  useEffect(() => {
    if (!focusQwen?.current) return
    focusQwen.current = false
    info.current?.focus({ preventScroll: true })
    info.current?.scrollIntoView({ block: 'center' })
  }, [focusQwen])
  const missing = item.missingDependencies || []
  const hubMissing = missing.includes('huggingface_hub')
  const modelState = (ready) => ready ? '已缓存' : hubMissing ? '待检测' : '缺失'
  const models = item.modelDownloads || []
  const target = models.length ? 'qwen_models' : item.id
  const running = job?.status === 'running' && [item.id, 'qwen_models'].includes(job.target)
  const retry = job?.target === target && job.status === 'failed'
  const action = models.length ? '下载缺失模型' : item.installable ? '修复依赖' : ''
  return (
    <Dependency label={item.label} purpose={item.purpose}
      state={running ? 'now' : item.installed ? 'done' : undefined}
      status={running ? (job.target === 'qwen_models' ? '下载中' : '修复中') : QWEN_STATUS[item.status]}
      action={action && !confirm && !running ? (
        <button type="button" className="term__word" disabled={busy} onClick={() => setConfirm(true)}>
          {retry ? '重试' : ''}{action}
        </button>
      ) : null}>
      <div className="env-qwen" ref={info} tabIndex={-1} aria-label="本机千问检测" role="group">
        {item.status !== 'unsupported' ? (
          <p className="env-qwen__checks">
            <span>推理依赖{missing.length ? `缺少 ${missing.join('、')}` : '已安装'}</span>
            <span>识别模型{modelState(item.modelReady)}</span>
            <span>对齐模型{modelState(item.alignerReady)}</span>
          </p>
        ) : null}
        {item.manualHint ? <p>{item.manualHint}</p> : null}
        {item.needsUv ? (
          <a className="settings-control-button" href="https://docs.astral.sh/uv/getting-started/installation/"
            target="_blank" rel="noopener noreferrer">查看 uv 官方安装说明</a>
        ) : null}
        {action && confirm ? (
          <div className="env-qwen__confirm">
            {models.length ? (
              <>
                <p>将从 Hugging Face 下载以下模型到本机缓存，建议预留 {models.length * (item.runtime === 'mlx' ? 1 : 2)} GB。已有文件也可在语音转写设置中指定目录。</p>
                <code>{models.join('\n')}</code>
              </>
            ) : (
              <p>将通过 uv 为当前后端安装推理依赖，建议预留 {item.runtime === 'mlx' ? '3' : '6'} GB。不会下载模型或上传音频，保留现有转写设置。</p>
            )}
            <button type="button" className="settings-control-button" disabled={busy}
              onClick={() => { setConfirm(false); onInstall(target, models.length ? models : undefined) }}>
              {models.length ? '确认下载模型' : '确认安装依赖'}
            </button>
            <button type="button" className="settings-control-button" onClick={() => setConfirm(false)}>暂时跳过</button>
          </div>
        ) : null}
      </div>
    </Dependency>
  )
}

export default function EnvironmentModelsPanel({ publicDemo, focusQwen }) {
  const [localStatus, setLocalStatus] = useState(null)
  const [localUnavailable, setLocalUnavailable] = useState('')
  const [installedModels, setInstalledModels] = useState([])
  const [customModel, setCustomModel] = useState('')
  const [searchResults, setSearchResults] = useState(null)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [selectedSizes, setSelectedSizes] = useState({})
  const [modelActionBusy, setModelActionBusy] = useState(false)
  const [modelActionError, setModelActionError] = useState('')

  const [envStatus, setEnvStatus] = useState(null)
  const [envError, setEnvError] = useState('')
  const [envActionError, setEnvActionError] = useState('')
  const [envActionBusy, setEnvActionBusy] = useState(false)

  const [judgeEnv, setJudgeEnv] = useState(null)
  const [judgeBusy, setJudgeBusy] = useState(false)
  const [judgeError, setJudgeError] = useState('')

  const aliveRef = useRef(true)
  const prevLocalJobRef = useRef(null)
  const prevEnvJobRef = useRef(null)

  const refreshModels = useCallback(async (signal) => {
    try {
      const [statusData, ollamaData] = await Promise.all([
        fetchJson('/api/study/recall/api/local-models/status', { signal, cache: 'no-store' }),
        fetchJson('/api/study/recall/api/ai/ollama', { signal, cache: 'no-store' }).catch(() => null),
      ])
      if (!aliveRef.current || signal?.aborted) return
      setLocalStatus(statusData)
      setLocalUnavailable('')
      if (Array.isArray(ollamaData?.models)) setInstalledModels(ollamaData.models)

      const prev = prevLocalJobRef.current
      prevLocalJobRef.current = statusData?.job || null
      if (prev?.status === 'running' && statusData?.job?.status === 'complete') {
        notifyStudyModelsUpdated()
      }
    } catch (err) {
      if (!aliveRef.current || signal?.aborted) return
      setLocalStatus(null)
      if (err?.status === 503) {
        setLocalUnavailable('学习工作台组件尚未安装，请先在下方「运行环境」点击安装，即可在此一键装好 Ollama 并下载模型。')
      } else {
        setLocalUnavailable(err?.message || '本机模型服务暂不可用。')
      }
    }
  }, [])

  const refreshEnvironment = useCallback(async (signal) => {
    try {
      const [envData, judgeData] = await Promise.all([
        fetchJson('/api/environment/status', { signal, cache: 'no-store' }),
        fetchJson('/api/study/recall/api/judge/environment', { signal, cache: 'no-store' }).catch(() => null),
      ])
      if (!aliveRef.current || signal?.aborted) return
      setEnvStatus(envData)
      setEnvError('')
      setJudgeEnv(judgeData)

      const prev = prevEnvJobRef.current
      prevEnvJobRef.current = envData?.job || null
      if (prev?.status === 'running' && envData?.job?.status === 'complete' && envData?.job?.target === 'study') {
        void refreshModels()
      }
    } catch (err) {
      if (!aliveRef.current || signal?.aborted) return
      if (err?.status === 404) {
        setEnvError('当前运行的后端版本未包含 /api/environment 接口，请重启后端后刷新页面。')
      } else {
        setEnvError(err?.message || '无法读取本机环境状态。')
      }
    }
  }, [refreshModels])

  useEffect(() => {
    if (publicDemo) return undefined
    aliveRef.current = true
    const controller = new AbortController()
    void refreshModels(controller.signal)
    void refreshEnvironment(controller.signal)
    return () => {
      aliveRef.current = false
      controller.abort()
    }
  }, [publicDemo, refreshEnvironment, refreshModels])

  const localJobRunning = localStatus?.job?.status === 'running'
  const envJobRunning = envStatus?.job?.status === 'running'
  const judgeBuilding = judgeEnv?.build?.state === 'building'

  useEffect(() => {
    if (publicDemo || (!localJobRunning && !envJobRunning && !judgeBuilding)) return undefined
    const timer = window.setInterval(() => {
      if (localJobRunning) void refreshModels()
      if (envJobRunning || judgeBuilding) void refreshEnvironment()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [envJobRunning, judgeBuilding, localJobRunning, publicDemo, refreshEnvironment, refreshModels])

  const runModelAction = async (action, model) => {
    if (modelActionBusy) return
    setModelActionBusy(true)
    setModelActionError('')
    try {
      const result = await fetchJson(`/api/study/recall/api/local-models/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(model ? { model } : {}),
      })
      if (result?.job && localStatus) {
        setLocalStatus((old) => (old ? { ...old, job: result.job } : old))
      }
      if (action === 'pull' && result?.job?.status !== 'failed') setCustomModel('')
      void refreshModels()
    } catch (err) {
      setModelActionError(err?.message || '操作失败')
    } finally {
      if (aliveRef.current) setModelActionBusy(false)
    }
  }

  const searchOnlineModels = async (queryText) => {
    const q = (queryText ?? customModel).trim()
    if (!q || searching) return
    setSearching(true)
    setSearchError('')
    try {
      const data = await fetchJson(`/api/study/recall/api/local-models/search?q=${encodeURIComponent(q)}`, {
        cache: 'no-store',
      })
      if (!aliveRef.current) return
      const items = Array.isArray(data?.models) ? data.models.slice(0, 8) : []
      setSearchResults(items)
      setSelectedSizes((prev) => {
        const next = { ...prev }
        for (const item of items) {
          if (!next[item.name] && item.sizes?.length) next[item.name] = defaultSizeFor(item.sizes)
        }
        return next
      })
    } catch (err) {
      if (!aliveRef.current) return
      setSearchError(err?.message || '搜索 Ollama 模型库失败')
    } finally {
      if (aliveRef.current) setSearching(false)
    }
  }

  const runEnvInstall = async (target, models) => {
    if (envActionBusy || envJobRunning) return
    setEnvActionBusy(true)
    setEnvActionError('')
    try {
      const result = await fetchJson('/api/environment/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, models }),
      })
      if (result?.job) {
        setEnvStatus((old) => (old ? { ...old, job: result.job } : old))
      }
      void refreshEnvironment()
    } catch (err) {
      setEnvActionError(err?.message || '启动安装失败')
    } finally {
      if (aliveRef.current) setEnvActionBusy(false)
    }
  }

  const buildJudgeSandbox = async () => {
    if (judgeBusy || judgeBuilding) return
    setJudgeBusy(true)
    setJudgeError('')
    try {
      await fetchJson('/api/study/recall/api/judge/environment/build', { method: 'POST' })
      void refreshEnvironment()
    } catch (err) {
      setJudgeError(err?.message || '无法开始构建沙箱镜像')
    } finally {
      if (aliveRef.current) setJudgeBusy(false)
    }
  }

  const installedNames = useMemo(() => new Set(installedModels.map((item) => item.name)), [installedModels])
  const downloadable = useMemo(
    () => (localStatus?.recommendations || []).filter((item) => !installedNames.has(item.model)),
    [installedNames, localStatus],
  )
  const recommendedModels = useMemo(() => downloadable.filter((item) => item.recommendedFor?.length), [downloadable])
  const otherModels = useMemo(() => downloadable.filter((item) => !item.recommendedFor?.length), [downloadable])

  if (publicDemo) {
    return (
      <section className="settings-model" aria-label="环境与模型">
        <p className="settings-model__note">本机模型下载与运行环境安装仅在本地运行时开放。</p>
      </section>
    )
  }

  const machine = localStatus?.machine
  const machineSummary = machine ? [
    [PLATFORM_LABELS[machine.platform] || machine.platform, machine.arch].filter(Boolean).join(' '),
    machine.memoryBytes ? `${Math.round(machine.memoryBytes / (1024 ** 3))} GiB 内存` : '',
    machine.freeDiskBytes ? `${formatSize(machine.freeDiskBytes)} 可用空间` : '',
  ].filter(Boolean).join(' · ') : ''

  const localJob = localStatus?.job
  const modelBusy = modelActionBusy || localJobRunning
  const envJob = envStatus?.job

  return (
    <div className="env-panel">
      <section className="settings-model" aria-label="本机模型与 Ollama">
        <div className="env-section-head">
          <div>
            <h3 className="settings-model__title">本机模型（Ollama）</h3>
            {machineSummary ? <p className="env-subnote">{machineSummary}</p> : null}
          </div>
          <button
            type="button"
            className="settings-control-button"
            onClick={() => { void refreshModels() }}
            disabled={modelActionBusy}
          >
            <IconRefresh size={14} /> 重新检测
          </button>
        </div>

        <div className="settings-model__card env-card">
          {localUnavailable ? (
            <p className="settings-model__note" style={{ marginTop: 0 }}>{localUnavailable}</p>
          ) : !localStatus ? (
            <p className="env-subnote" role="status">正在检测本机 Ollama 环境…</p>
          ) : (
            <>
              <div className="env-status-row">
                <div className="env-status-row__info">
                  <span className={`env-badge ${localStatus.running ? 'is-ok' : 'is-warn'}`}>
                    {localStatus.running ? 'Ollama 运行中' : localStatus.installed ? '已安装，未启动' : '尚未安装 Ollama'}
                  </span>
                  {localStatus.setupHint && !localStatus.running ? (
                    <span className="env-subnote">{localStatus.setupHint}</span>
                  ) : null}
                </div>
                {!localStatus.running && localStatus.setupSupported ? (
                  <button
                    type="button"
                    className="btn btn--dark env-action-btn"
                    disabled={modelBusy}
                    onClick={() => runModelAction('setup')}
                  >
                    {localStatus.installed ? '启动 Ollama' : '安装并启动 Ollama'}
                  </button>
                ) : !localStatus.running ? (
                  <a className="settings-control-button" href="https://ollama.com/download" target="_blank" rel="noopener noreferrer">
                    前往下载 Ollama
                  </a>
                ) : null}
              </div>

              {localJob ? (
                <div className="env-job" data-status={localJob.status}>
                  <div className="env-job__head">
                    <span>
                      {localJob.model ? <code>{localJob.model}</code> : null}
                      {localJob.model ? ' · ' : ''}
                      {localJob.message}
                    </span>
                    {localJob.kind === 'pull' && localJob.status === 'running' ? (
                      <button type="button" className="account-card__link" disabled={modelActionBusy} onClick={() => runModelAction('cancel')}>
                        取消下载
                      </button>
                    ) : null}
                  </div>
                  {localJob.status === 'running' ? (
                    <div className="env-job__bar">
                      <progress value={localJob.progress ?? undefined} max="100" />
                      {localJob.progress !== null ? <span>{Math.floor(localJob.progress)}%</span> : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {modelActionError ? <p className="field-error" role="alert">{modelActionError}</p> : null}

              {installedModels.length ? (
                <div className="env-installed">
                  <span className="env-subnote">已安装模型</span>
                  <div className="env-installed-pills">
                    {installedModels.map((item) => (
                      <span key={item.name} className="env-installed-pill">
                        <code>{item.name}</code>
                        {item.size ? <small>{formatSize(item.size)}</small> : null}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {recommendedModels.length ? (
                <div className="env-model-block">
                  <div className="env-model-block__head">
                    <strong>推荐下载</strong>
                    {!localStatus.running ? <span className="env-subnote">启动 Ollama 后可下载</span> : null}
                  </div>
                  <ul className="env-model-list">
                    {recommendedModels.map((item) => (
                      <li key={item.model} className="env-model-item">
                        <div className="env-model-item__info">
                          <strong>{item.label}</strong>
                          <span>
                            <code>{item.model}</code> · 约 {formatSize(item.sizeBytes)} · {item.recommendedFor.map((r) => ROLE_LABELS[r] || r).join('、')}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="settings-control-button env-compact-btn"
                          disabled={!localStatus.running || modelBusy}
                          onClick={() => runModelAction('pull', item.model)}
                        >
                          <IconDownload size={14} /> 下载
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <details className="settings-advanced env-extra-models">
                <summary>下载其他或自定义模型</summary>
                <div className="study-drawer-body">
                  {otherModels.length ? (
                    <ul className="env-model-list">
                      {otherModels.map((item) => (
                        <li key={item.model} className="env-model-item">
                          <div className="env-model-item__info">
                            <strong>{item.label}</strong>
                            <span>
                              <code>{item.model}</code> · 约 {formatSize(item.sizeBytes)}
                              {item.fits === false && item.minMemoryBytes
                                ? ` · 建议 ${Math.round(item.minMemoryBytes / (1024 ** 3))} GiB 内存`
                                : ''}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="settings-control-button env-compact-btn"
                            disabled={!localStatus.running || modelBusy}
                            onClick={() => runModelAction('pull', item.model)}
                          >
                            <IconDownload size={14} /> 下载
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <form
                    className="env-custom-pull"
                    onSubmit={(e) => {
                      e.preventDefault()
                      const value = customModel.trim()
                      if (!value) return
                      if (/[:/]/.test(value)) {
                        if (localStatus.running && !modelBusy) void runModelAction('pull', value)
                      } else {
                        void searchOnlineModels(value)
                      }
                    }}
                  >
                    <input
                      type="text"
                      value={customModel}
                      spellCheck={false}
                      maxLength={200}
                      placeholder="搜索关键词（如 deepseek），或填模型名 / hf.co/..."
                      onChange={(e) => { setCustomModel(e.target.value); setSearchError('') }}
                    />
                    <button
                      type="button"
                      className="settings-control-button env-compact-btn"
                      disabled={searching || !customModel.trim()}
                      onClick={() => searchOnlineModels(customModel)}
                    >
                      <IconSearch size={14} /> {searching ? '搜索中…' : '搜索模型库'}
                    </button>
                    <button
                      type="button"
                      className="settings-control-button env-compact-btn"
                      disabled={!localStatus.running || modelBusy || !customModel.trim()}
                      onClick={() => runModelAction('pull', customModel.trim())}
                    >
                      <IconDownload size={14} /> 直接下载
                    </button>
                  </form>
                  <p className="env-subnote">支持官方模型、<code>作者/模型</code> 及 <code>hf.co/作者/仓库:量化版本</code>；输入关键词可先在线搜索参数版本。</p>
                  {searchError ? <p className="field-error" role="alert">{searchError}</p> : null}
                  {searchResults ? (
                    searchResults.length ? (
                      <ul className="env-model-list env-search-results">
                        {searchResults.map((item) => {
                          const chosenSize = item.sizes?.length ? (selectedSizes[item.name] || defaultSizeFor(item.sizes)) : ''
                          const fullTarget = chosenSize ? `${item.name}:${chosenSize}` : item.name
                          const alreadyInstalled = installedNames.has(fullTarget) || (!chosenSize && installedNames.has(`${item.name}:latest`))
                          return (
                            <li key={item.name} className="env-model-item">
                              <div className="env-model-item__info">
                                <div className="env-item-title">
                                  <strong><code>{item.name}</code></strong>
                                  {item.capabilities?.map((cap) => (
                                    <span key={cap} className="env-badge is-muted">{cap}</span>
                                  ))}
                                  {item.pulls ? <span className="env-subnote">{item.pulls} 下载</span> : null}
                                </div>
                                {item.description ? <span>{item.description}</span> : null}
                                {item.sizes?.length ? (
                                  <div className="env-size-pills" role="group" aria-label={`${item.name} 可选参数规格`}>
                                    {item.sizes.map((size) => (
                                      <button
                                        key={size}
                                        type="button"
                                        className={`env-size-pill${chosenSize === size ? ' is-selected' : ''}`}
                                        aria-pressed={chosenSize === size}
                                        onClick={() => setSelectedSizes((prev) => ({ ...prev, [item.name]: size }))}
                                      >
                                        {size}
                                      </button>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                              {alreadyInstalled ? (
                                <span className="env-badge is-ok">已安装</span>
                              ) : (
                                <button
                                  type="button"
                                  className="settings-control-button env-compact-btn"
                                  disabled={!localStatus.running || modelBusy}
                                  onClick={() => runModelAction('pull', fullTarget)}
                                >
                                  <IconDownload size={14} /> 下载 {chosenSize || ''}
                                </button>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    ) : (
                      <p className="env-subnote">未在 Ollama 模型库搜到匹配项，可尝试换个关键词，或直接输入完整模型名 / Hugging Face 地址下载。</p>
                    )
                  ) : null}
                </div>
              </details>
            </>
          )}
        </div>
      </section>

      <section className="settings-model" aria-label="运行环境检测与安装">
        <div className="env-section-head">
          <div>
            <h3 className="settings-model__title">运行环境与依赖</h3>
          </div>
          <button
            type="button"
            className="settings-control-button"
            onClick={() => { void refreshEnvironment() }}
            disabled={envActionBusy}
          >
            <IconRefresh size={14} /> 重新检测
          </button>
        </div>

        <div className="settings-model__card env-card">
          {envError ? (
            <p className="field-error" role="alert">{envError}</p>
          ) : !envStatus ? (
            <p className="env-subnote" role="status">正在检测运行环境…</p>
          ) : (
            <>
              <div className="env-deps term ink">
                <div className="term__head">
                  <span className="term__name">{PLATFORM_LABELS[envStatus.platform] || envStatus.platform} {envStatus.arch}</span>
                  <span className="term__tags"><span data-on={envStatus.uvAvailable || undefined}>{envStatus.uvAvailable ? 'uv 可用' : '未检测到 uv'}</span></span>
                </div>
                <ul className="term__log">
                  {envStatus.items.map((item) => item.id === 'qwen_asr' && QWEN_STATUS[item.status] ? (
                    <QwenDependency key={`${item.id}-${item.runtime}-${item.status}-${item.modelDownloads}`} item={item} job={envJob}
                      busy={envActionBusy || envJobRunning} onInstall={runEnvInstall} focusQwen={focusQwen} />
                  ) : (
                    <Dependency key={item.id} label={item.label} purpose={item.purpose}
                      state={item.installed ? (item.updateAvailable ? 'now' : 'done') : item.optional ? undefined : 'failed'}
                      status={item.installed
                        ? (item.updateAvailable
                          ? `可升级 · v${item.version} → v${item.latestVersion}`
                          : (item.version ? `已就绪 · v${item.version}` : '已就绪'))
                        : item.optional ? '可选 · 未安装' : '未安装'}
                      command={(!item.installed && !item.installable) || (item.updateAvailable && item.managed === false) ? item.manualHint : ''}
                      action={((!item.installed && item.installable) || (item.updateAvailable && item.installable && item.managed !== false)) ? (
                        <button type="button" className="term__word" disabled={envActionBusy || envJobRunning}
                          aria-label={`${item.updateAvailable ? '升级' : '安装'} ${item.label}`}
                          onClick={() => runEnvInstall(item.id)}>{item.updateAvailable ? '升级' : '安装'}</button>
                      ) : null} />
                  ))}
                  {judgeEnv ? (
                    <Dependency label="编程题沙箱（Docker）" purpose="在隔离容器中安全运行编程练习代码并核对输出"
                      state={judgeEnv.docker?.imageReady ? 'done' : judgeBuilding ? 'now' : undefined}
                      status={judgeEnv.docker?.imageReady ? '镜像已就绪' : judgeEnv.docker?.available ? '未构建镜像' : '可选 · 未启用 Docker'}
                      action={judgeEnv.docker?.available && !judgeEnv.docker?.imageReady ? (
                        <button type="button" className="term__word" disabled={judgeBusy || judgeBuilding}
                          onClick={buildJudgeSandbox}>{judgeBuilding ? '构建中…' : '构建镜像'}</button>
                      ) : null} />
                  ) : null}
                </ul>
                {envJob ? (
                  <div className="env-deps__job" data-status={envJob.status} role="status">
                    <p>{envJob.message}</p>
                    {envJob.log?.length ? <pre>{envJob.log.slice(-4).join('\n')}</pre> : null}
                    {envJobRunning ? <div className="term__bar" aria-hidden="true"><span /></div> : null}
                  </div>
                ) : null}
              </div>

              {envActionError ? <p className="field-error" role="alert">{envActionError}</p> : null}
              {judgeError ? <p className="field-error" role="alert">{judgeError}</p> : null}
            </>
          )}
        </div>
      </section>
    </div>
  )
}
