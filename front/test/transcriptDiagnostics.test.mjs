import test from 'node:test'
import assert from 'node:assert/strict'
import { asrAdvice, asrMessage, asrReason, engineNames } from '../src/lib/transcriptView.js'

test('display actual engines, never infer them from settings or a legacy message', () => {
  assert.equal(engineNames({ requested_engine: 'qwen-cloud', engines: { 'qwen-cloud': 45, mlx: 3 } }), '千问云端、Whisper (MLX)')
  assert.equal(engineNames({ requested_engine: 'qwen-cloud' }), '')
  assert.equal(engineNames({ engines: { 'private model path': 12 } }), '未知')
  assert.equal(asrReason({ error: 'timeout' }), '请求超时')
  assert.equal(asrReason({ error: 'private response', http_status: 'private payload' }), '未知')
  assert.equal(asrReason({ error: 'auth', http_status: 401 }), '鉴权失败 · HTTP 401')
  assert.equal(asrReason({ error: 'auth', http_status: 401, blocked: true }), '本块未发送，前序请求受限 · 鉴权失败 · HTTP 401')
})

test('recommend recovery for open failures and avoid treating recovered intervals as missing', () => {
  const auth = { error: 'auth', http_status: 403 }
  assert.match(asrAdvice({ chunks: [{ status: 'failed', error: 'unavailable', events: [auth] }] }), /模型权限/)
  assert.equal(asrAdvice({ chunks: [{ status: 'success', events: [auth] }] }), '')
  assert.match(asrAdvice({ chunks: [{ status: 'failed', error: 'rate_limit' }] }), /限流/)
  assert.equal(asrAdvice(), '')
  assert.match(asrAdvice({ chunks: [{ status: 'failed', ...auth }] }, true), /站点管理员/)
  assert.doesNotMatch(asrMessage({ status: 'unavailable', message: '请检查本机模型' }, true), /本机/)
  assert.equal(asrMessage({ status: 'failed', message: '读取音轨超时' }, true), '读取音轨超时')
})
