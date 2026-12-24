import { describe, expect, it } from 'vitest'
import { fillIn } from './oldBrowsers'

/** What a browser of 2023 has: the two are missing. */
const old: { any?: typeof AbortSignal.any, timeout?: typeof AbortSignal.timeout } = {}
fillIn(old)

describe('AbortSignal in a browser of 2023', () => {
  it('stops with the first of several signals, and says why', () => {
    const [one, two] = [new AbortController(), new AbortController()]
    const both = old.any!([one.signal, two.signal])
    expect(both.aborted).toBe(false)
    two.abort('left the page')
    one.abort('too late')
    expect([both.aborted, both.reason]).toEqual([true, 'left the page'])
    expect(old.any!([one.signal, new AbortController().signal]).reason).toBe('too late')
  })

  it('stops after a while', async () => {
    const late = old.timeout!(5)
    await new Promise((done) => late.addEventListener('abort', done))
    expect(late.reason.name).toBe('TimeoutError')
  })

  it('leaves a browser alone that has them', () => {
    const { any, timeout } = AbortSignal
    fillIn()
    expect([AbortSignal.any, AbortSignal.timeout]).toEqual([any, timeout])
  })
})
