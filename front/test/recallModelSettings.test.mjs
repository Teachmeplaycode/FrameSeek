import assert from 'node:assert/strict'
import test from 'node:test'
import { effectiveVisionMode, recallModelPatch } from '../src/lib/recallModelSettings.js'

const maas = { model: 'DeepSeek-V3', url: 'https://maas.example/v1' }
const fields = [
  { name: 'LLM_PRESET', presets: { 'huawei-maas': maas, qwen: { model: 'qwen-vl' } } },
  { name: 'VISION_PRESET', presets: { 'huawei-maas': { model: 'vision' } } },
]
function patch(saved, changes) {
  const values = Object.fromEntries(Object.entries(saved).map(([name, value]) => [name, { value }]))
  return recallModelPatch(values, fields, new Set(changes))
}

test('MaaS defaults come from each role, with explicit modes and custom models respected', () => {
  const text = { LLM_PRESET: 'huawei-maas', LLM_MODEL: ' ', LLM_BASE_URL: '' }
  assert.equal(effectiveVisionMode(text, maas), 'off')
  assert.equal(effectiveVisionMode({ ...text, LLM_MODEL: 'regional-vl' }, maas), 'same')
  assert.equal(effectiveVisionMode({ ...text, VISION_MODE: 'same' }, maas), 'same')
  assert.equal(effectiveVisionMode({ ...text, LLM_PROVIDER: 'ollama' }, maas), 'same')
  assert.deepEqual(patch(text, ['LLM_PRESET']), {
    provider: 'openai', baseUrl: maas.url, model: maas.model, apiKey: '', visionReviewApiModel: '',
  })
  assert.deepEqual(patch({ ...text, VISION_PRESET: 'huawei-maas', VISION_MODE: 'separate' }, ['VISION_MODE']),
    { visionReviewApiModel: 'vision' })
})

test('use the saved endpoint and let Recall inherit the main key without replaying other roles', () => {
  const saved = { LLM_PRESET: 'huawei-maas', LLM_BASE_URL: 'https://region.example/v1/chat/completions/', LLM_MODEL: 'regional' }
  assert.deepEqual(patch(saved, ['LLM_API_KEY']), {
    provider: 'openai', baseUrl: 'https://region.example/v1', model: 'regional', apiKey: '',
  })
  assert.deepEqual(patch(saved, ['LLM_MODEL']), { model: 'regional' })
  assert.deepEqual(patch(saved, ['ASR_BACKEND']), {})
})

test('quiz routing, local model edits and Qwen keep independent settings intact', () => {
  const local = { LLM_PROVIDER: 'ollama', LLM_MODEL: 'main', LOCAL_LLM_MODEL: 'local', ROUTE_QUIZ: 'local' }
  assert.deepEqual(patch(local, ['LLM_MODEL']), { ollamaModel: 'main' })
  assert.deepEqual(patch(local, ['ROUTE_QUIZ', 'LOCAL_LLM_MODEL']), {
    generator: 'ollama', codeReviewer: 'ollama', assistProvider: 'ollama', ollamaModel: 'local',
  })
  assert.deepEqual(patch({ LLM_PRESET: 'qwen', VISION_MODE: 'same' }, ['LLM_MODEL']),
    { model: 'qwen-vl', visionReviewApiModel: 'qwen-vl' })
})
