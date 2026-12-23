import React from 'react'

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

export default function SettingsProvider({ service, title, disabled, onChoose }) {
  const { id, preset, provider } = service
  const options = [...(preset?.options || [])]
  const ollama = provider?.options?.find((option) => option.value === 'ollama')
  if (ollama && !options.some((option) => option.value === 'ollama')) options.push(ollama)
  if (!options.length) return null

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
