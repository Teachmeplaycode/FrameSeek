import { afterEach, describe, expect, it, vi } from 'vitest'
import * as identity from './studyIdentity'
import { studyFetch } from './studyFetch'

describe('studyFetch public grading serialization', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('serializes concurrent public /language/review requests behind one grading slot', async () => {
    vi.spyOn(identity, 'publicStudyMode').mockReturnValue(true)
    vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
    vi.spyOn(identity, 'studyRequestHeaders').mockReturnValue({ 'x-study-scope': 'user-1' })

    let inFlight = 0
    let maxInFlight = 0
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const tag = String(init?.body ?? '')
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      order.push(`start:${tag}`)
      if (tag === 'first') await firstGate
      order.push(`end:${tag}`)
      inFlight -= 1
      return new Response(JSON.stringify({ ok: true, tag }), { status: 200 })
    })

    const req1 = studyFetch('/language/review', { method: 'POST', body: 'first' })
    const req2 = studyFetch('/language/review', { method: 'POST', body: 'second' })

    await vi.waitFor(() => expect(order).toEqual(['start:first']))
    expect(maxInFlight).toBe(1)

    releaseFirst()
    const [res1, res2] = await Promise.all([req1, req2])
    expect([res1.status, res2.status]).toEqual([200, 200])
    expect(maxInFlight).toBe(1)
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second'])
  })
})
