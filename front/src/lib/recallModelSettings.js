// Recall merges partial updates. Never replay an old settings snapshot over role preferences.
export function effectiveVisionMode(form, profile) {
  if (form.VISION_MODE) return form.VISION_MODE
  const textOnly = form.LLM_PRESET === 'huawei-maas' && form.LLM_PROVIDER !== 'ollama'
    && (!form.LLM_MODEL?.trim() || form.LLM_MODEL.trim() === profile?.model)
  return textOnly ? 'off' : 'same'
}

export function recallModelPatch(values, fields, changes) {
  const saved = Object.fromEntries(Object.entries(values).map(([name, meta]) => [name, String(meta.value ?? '').trim()]))
  const field = (name) => fields.find((item) => item.name === name)
  const changed = (...names) => names.some((name) => changes.has(name))
  const provider = saved.LLM_PROVIDER || field('LLM_PROVIDER')?.default
  const preset = saved.LLM_PRESET || (provider === 'deepseek' ? 'deepseek' :
    saved.LLM_BASE_URL ? 'custom' : field('LLM_PRESET')?.default)
  const profile = field('LLM_PRESET')?.presets?.[preset]
  const model = saved.LLM_MODEL || profile?.model
  const patch = {}
  const connectionChanged = changed('LLM_PROVIDER', 'LLM_PRESET', 'LLM_BASE_URL', 'LLM_API_KEY')
  if (provider === 'ollama') {
    if (changed('LLM_MODEL') && saved.LLM_MODEL) patch.ollamaModel = saved.LLM_MODEL
  } else {
    const url = (saved.LLM_BASE_URL || profile?.url || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
    if (connectionChanged) {
      patch.provider = preset === 'deepseek' || url.includes('deepseek.com') ? 'deepseek' : 'openai'
      if (url && !values.LLM_BASE_URL?.redacted) patch.baseUrl = url
      // Inherit the active main connection in SettingsStore, including future key rotations.
      if (changed('LLM_API_KEY') || preset === 'huawei-maas') patch.apiKey = ''
    }
    if (model && (connectionChanged || changed('LLM_MODEL'))) patch.model = model
    if (changed('VISION_MODE', 'VISION_MODEL', 'VISION_PRESET', 'LLM_PRESET', 'LLM_PROVIDER')
        || (preset === 'qwen' && changed('LLM_MODEL'))) {
      const mode = effectiveVisionMode(saved, profile)
      const vision = field('VISION_PRESET')?.presets?.[saved.VISION_PRESET]
      if (mode === 'separate') patch.visionReviewApiModel = saved.VISION_MODEL || vision?.model || ''
      else patch.visionReviewApiModel = mode === 'same' && preset === 'qwen' ? model || '' : ''
    }
  }
  if (changed('LOCAL_LLM_MODEL') && saved.LOCAL_LLM_MODEL) patch.ollamaModel = saved.LOCAL_LLM_MODEL
  if (changed('ROUTE_QUIZ') && ['cloud', 'local'].includes(saved.ROUTE_QUIZ)) {
    const target = saved.ROUTE_QUIZ === 'local' ? 'ollama' : 'api'
    Object.assign(patch, { generator: target, codeReviewer: target, assistProvider: target })
  }
  return patch
}
