import React, { useRef } from 'react'
import { IconCheck, IconChevron, IconLink } from './Icons'

const marks = import.meta.glob('../assets/providers/*.svg', { eager: true, import: 'default', query: '?url' })
const LOCAL_PROVIDERS = new Set(['ollama', 'vllm', 'lmstudio'])
const MONOCHROME = new Set(['openai', 'moonshot', 'openrouter', 'lmstudio', 'ollama'])

export const OLLAMA_PROFILE = { url: 'http://localhost:11434', model: 'qwen3.5:9b' }

export function modelService(prefix, form, fields, savedValues = {}) {
  const provider = fields.find((field) => field.name === `${prefix}_PROVIDER`)
  const preset = fields.find((field) => field.name === `${prefix}_PRESET`)
  const protocol = form[provider?.name]?.trim().toLowerCase() || provider?.default
  const hasExplicitUrl = Boolean(form[`${prefix}_BASE_URL`]?.trim())
  const presetId = form[preset?.name]?.trim().toLowerCase()
    || (prefix === 'LLM' && protocol === 'deepseek' ? 'deepseek'
      : hasExplicitUrl ? 'custom' : preset?.default)
  const id = protocol === 'ollama' ? 'ollama' : presetId
  const profile = id === 'ollama' ? OLLAMA_PROFILE : preset?.presets?.[id]
  const endpointName = `${prefix}_BASE_URL`
  let origin = ''
  try {
    const address = form[endpointName]?.trim() || (savedValues[endpointName]?.redacted ? '' : profile?.url)
    const url = new URL(address)
    if (url.protocol === 'https:' || url.protocol === 'http:') origin = url.origin
  } catch { /* A service address being edited may be incomplete. */ }
  return { id, origin, preset, profile, provider }
}

function ProviderMark({ id }) {
  const mark = id === 'qwen' || id === 'qwen-token-plan' ? 'dashscope' : id
  const url = marks[`../assets/providers/${mark}.svg`]
  return (
    <span className="settings-provider__mark" aria-hidden="true">
      {!url ? <IconLink size={18} /> : MONOCHROME.has(id) ? (
        <span className="settings-provider__glyph" style={{ maskImage: `url("${url}")` }} />
      ) : <img src={url} alt="" width="18" height="18" />}
    </span>
  )
}

export default function SettingsProvider({ service, title, disabled, onChoose, layout = 'chips' }) {
  const details = useRef(null)
  const summary = useRef(null)
  const { id, preset, provider } = service
  const options = [...(preset?.options || [])]
  const ollama = provider?.options?.find((option) => option.value === 'ollama')
  if (ollama && !options.some((option) => option.value === 'ollama')) options.push(ollama)
  const choice = options.find((option) => option.value === id)
  if (!options.length) return null

  if (layout === 'chips') {
    return (
      <div className="settings-stack-field settings-provider-chips" id={`set-${preset?.name || provider?.name}`}>
        <span className="settings-stack-field__label">服务</span>
        <div className="settings-chips" role="group" aria-label={`${title}服务商`}>
          {options.map((option) => (
            <button
              type="button"
              key={option.value}
              className="settings-chip"
              disabled={disabled}
              aria-pressed={option.value === id}
              onClick={() => { if (option.value !== id) onChoose(option.value) }}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
    )
  }

  const categories = [
    { label: '云端服务', options: options.filter(({ value }) => !LOCAL_PROVIDERS.has(value) && value !== 'custom') },
    { label: '本地服务', options: options.filter(({ value }) => LOCAL_PROVIDERS.has(value)) },
    { label: '自定义', options: options.filter(({ value }) => value === 'custom') },
  ]
  const close = () => {
    details.current.open = false
    summary.current.focus()
  }
  return (
    <li className="settings-provider">
      <span className="settings-field__label">服务商</span>
      <details ref={details} onKeyDown={(event) => {
        if (event.key === 'Escape' && details.current.open) {
          event.preventDefault()
          close()
        }
      }}>
        <summary ref={summary} id={`set-${preset?.name || provider?.name}`} aria-disabled={disabled}
          aria-label={`${title}服务商：${choice?.label || '请选择'}`}
          onClick={(event) => { if (disabled) event.preventDefault() }}>
          <ProviderMark id={id} />
          <span>{choice?.label || '请选择服务商'}</span>
          <IconChevron className="settings-provider__chevron" />
        </summary>
        <div className="settings-provider__options">
          {categories.filter((category) => category.options.length).map((category) => (
            <div className="settings-provider__group" role="group" aria-label={category.label} key={category.label}>
              <p>{category.label}</p>
              <div>
                {category.options.map((option) => (
                  <button type="button" key={option.value} disabled={disabled} aria-pressed={option.value === id}
                    onClick={() => { if (option.value !== id) onChoose(option.value); close() }}>
                    <ProviderMark id={option.value} />
                    <span>{option.label}</span>
                    {option.value === id ? <IconCheck size={14} /> : null}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </details>
    </li>
  )
}
