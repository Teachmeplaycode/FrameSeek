import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createOcrStarter } from '../src/lib/clientOcr.js'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('defer OCR until needed and ignore a superseded or aborted import while the chunk loads', async () => {
  const started = [], stopped = []
  let loads = 0, ready
  const start = createOcrStarter(() => {
    loads++
    return new Promise(resolve => { ready = resolve })
  })
  const controller = new AbortController()
  start('remote', { mode: 'server' })()
  start('already-cancelled', { signal: AbortSignal.abort() })()
  assert.equal(loads, 0)
  start('old')()
  start('aborted', { signal: controller.signal })
  const stop = start('current', { mode: 'local' })
  controller.abort()
  assert.equal(loads, 1)
  ready({ start(job, options) {
    started.push([job, options.mode])
    return () => stopped.push(job)
  } })
  await tick()
  assert.deepEqual(started, [['current', 'local']])
  stop()
  stop()
  const finish = start('next', { mode: 'hybrid' })
  assert.equal(loads, 1)
  assert.deepEqual(started.at(-1), ['next', 'hybrid'])
  finish()
  assert.deepEqual(stopped, ['current', 'next'])
})

test('a lost OCR chunk reports only active jobs and a later import can recover', async () => {
  let attempt = 0
  const errors = [], started = []
  const start = createOcrStarter(async () => {
    if (!attempt++) throw new Error('chunk unavailable')
    return { start(id) { started.push(id); return () => {} } }
  }, id => errors.push(id))
  start('cancelled')()
  start('still-here')
  await tick()
  assert.deepEqual(errors, ['still-here'])
  const stop = start('retry')
  await tick()
  assert.deepEqual(started, ['retry'])
  assert.equal(attempt, 2)
  stop()
})
