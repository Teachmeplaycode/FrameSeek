import assert from 'node:assert/strict'
import test from 'node:test'
import { persist, sendParts, timeLeft } from '../src/api/uploadParts.js'

const MB = 1 << 20
const upload = (size, have = [], partSize = 4 * MB) => ({ part_size: partSize, parts: Math.ceil(size / partSize), have })
const lost = () => new Error('网络连接中断')
const refused = () => Object.assign(new Error('今天的次数已用完'), { final: true })

test('sends every part once, a few at a time, and ends at 100%', async () => {
  const size = 21 * MB
  const sent = []
  const shares = []
  let open = 0
  let most = 0
  await sendParts(upload(size), size, {
    pause: async () => assert.fail('nothing broke'),
    onProgress: (share) => shares.push(share),
    send: async (index, from, to, { onProgress }) => {
      open += 1
      most = Math.max(most, open)
      onProgress((to - from) / 2)
      await new Promise((resolve) => setTimeout(resolve, 5))
      open -= 1
      sent.push([index, from / MB, to / MB])
    },
  })
  assert.deepEqual(sent.sort((a, b) => a[0] - b[0]), [[0, 0, 4], [1, 4, 8], [2, 8, 12], [3, 12, 16], [4, 16, 20], [5, 20, 21]])
  assert.equal(most, 3)
  assert.equal(shares[0], 0)
  assert.equal(shares.at(-1), 1)
  assert.ok(shares.every((share, i) => i === 0 || share >= shares[i - 1]), 'the bar never goes back')
})

test('goes on after a break with the parts the server does not have', async () => {
  const size = 20 * MB
  const sent = []
  const shares = []
  await sendParts(upload(size, [0, 1, 3]), size, {
    pause: async () => {},
    onProgress: (share) => shares.push(share),
    send: async (index) => { sent.push(index) },
  })
  assert.deepEqual(sent, [2, 4])
  assert.equal(shares[0], 0.6)
})

test('a lost line costs a part: it waits, tries that part again and does not lower the bar', async () => {
  const size = 8 * MB
  const tries = [0, 0]
  const pauses = []
  const shares = []
  let waits = 0
  await sendParts(upload(size), size, {
    pause: async (seconds) => { pauses.push(seconds) },
    onWait: () => { waits += 1 },
    onProgress: (share) => shares.push(share),
    send: async (index, from, to, { onProgress }) => {
      tries[index] += 1
      onProgress(3 * MB)
      if (index === 1 && tries[1] < 4) throw lost()
    },
  })
  assert.deepEqual(tries, [1, 4])
  assert.deepEqual(pauses, [1, 2, 4])
  assert.equal(waits, 3)
  assert.ok(shares.every((share, i) => i === 0 || share >= shares[i - 1]))
})

test('gives up after a minute and a half, and a refusal is final at once', async () => {
  const pauses = []
  const pause = async (seconds) => { pauses.push(seconds) }
  await assert.rejects(sendParts(upload(MB), MB, { pause, send: async () => { throw lost() } }), /网络连接中断/)
  assert.equal(pauses.reduce((sum, seconds) => sum + seconds), 90)
  pauses.length = 0
  await assert.rejects(persist(async () => { throw refused() }, { pause }), /次数已用完/)
  assert.equal(pauses.length, 0)
})

test('one refused part stops the others, and so does the visitor', async () => {
  const size = 40 * MB
  const stopped = []
  const hang = (index, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => {
    stopped.push(index)
    reject(new DOMException('aborted', 'AbortError'))
  }))
  await assert.rejects(sendParts(upload(size), size, {
    pause: async () => {},
    send: (index, from, to, { signal }) => (index === 1 ? Promise.reject(refused()) : hang(index, signal)),
  }), /次数已用完/)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(stopped.sort(), [0, 2])

  stopped.length = 0
  const visitor = new AbortController()
  const running = sendParts(upload(size), size, {
    pause: async () => assert.fail('a cancelled upload does not wait'),
    signal: visitor.signal,
    send: (index, from, to, { signal }) => hang(index, signal),
  })
  setTimeout(() => visitor.abort(), 5)
  await assert.rejects(running, { name: 'AbortError' })
  assert.deepEqual(stopped.sort(), [0, 1, 2])
})

test('says how long is left from the last seconds, not from the start', () => {
  let time = 0
  const left = timeLeft({ now: () => time })
  assert.equal(left(0), null)
  time = 1000
  assert.equal(left(0.01), null) // too early to say
  time = 10_000
  assert.equal(Math.round(left(0.1)), 90)
  for (time = 11_000; time <= 60_000; time += 1000) left(0.1 + (time - 10_000) / 100_000 / 2) // half as fast from here
  time = 60_000
  assert.equal(Math.round(left(0.35)), 130)
  assert.equal(left(0.35), left(0.35))
})
