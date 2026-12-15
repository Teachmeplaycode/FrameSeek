import { afterEach, expect, it, vi } from 'vitest'
import { recommendations, validCard } from './recommendations'
import { getStudyScope } from '../studyIdentity'

vi.mock('../studyIdentity', () => ({ getStudyScope: vi.fn(() => '') }))
const platform = {
  source: 'web', evidence_type: 'metadata', title: 'LRU', url: 'https://www.youtube.com/watch?v=abcdefg1234',
  evidence: '来自标题', reason: '未确认片段', platform: 'youtube',
} as const
const clip = { ...platform, source: 'library', evidence_type: 'speech', seconds: 0, video_id: 'j1' } as const

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('rejects ambiguous platform links and missing or non-finite local clip times', () => {
  expect(validCard(clip)).toBe(true)
  expect(validCard(platform)).toBe(true)
  for (const url of ['javascript:alert(1)', platform.url + '&t=90', 'https://www.youtube.com.other.test/watch?v=abcdefg1234']) {
    expect(validCard({ ...platform, url })).toBe(false)
  }
  expect(validCard({ ...clip, video_id: '../other' })).toBe(false)
  for (const seconds of [-1, NaN, Infinity]) expect(validCard({ ...clip, seconds })).toBe(false)
})

it('never contacts learning endpoints in public mode and retries a deleted source locally without enabling web', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce({ status: 404, ok: false })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ diagnosis: { reason: '步骤' }, videos: [platform, clip] }) })
  vi.stubGlobal('fetch', fetch)
  const location = { pathname: '/prefix/study/', origin: 'https://example.test' }
  vi.stubGlobal('window', { parent: { get location() { throw new Error('cross-origin') } }, location })
  const load = () => recommendations({ topic: 'LRU' }, 'old', false, new AbortController().signal)
  await expect(load()).rejects.toThrow('仅在本机可用')
  vi.stubGlobal('window', { parent: { location }, location })
  vi.mocked(getStudyScope).mockReturnValueOnce('public-42')
  await expect(load()).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
  expect((await load()).videos).toEqual([clip])
  expect(fetch.mock.calls[0][0]).toBe('/prefix/api/study/recommendations')
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
    { attempt: { topic: 'LRU' }, session_id: 'old', include_library: true, allow_web: false },
    { attempt: { topic: 'LRU' }, include_library: true, allow_web: false },
  ])
})
