import { expect, it } from 'vitest'
import type { LanguageReview } from '../../types'
import { getInFlightLanguageReview, trackInFlightLanguageReview } from './languageReviewCache'

it('propagates one failed request to its callers and frees the key for a retry', async () => {
  const failure = new Error('review unavailable')
  const pending = trackInFlightLanguageReview('offline', Promise.reject(failure))
  expect(getInFlightLanguageReview('offline')).toBe(pending)
  await expect(pending).rejects.toBe(failure)
  expect(getInFlightLanguageReview('offline')).toBeUndefined()

  const retry = trackInFlightLanguageReview('offline', Promise.resolve({ score: 50 } as LanguageReview))
  await expect(retry).resolves.toMatchObject({ score: 50 })
  expect(getInFlightLanguageReview('offline')).toBeUndefined()
})

it('keeps a replacement request when a superseded request fails', async () => {
  let resolve!: (review: LanguageReview) => void
  const old = trackInFlightLanguageReview('replace', Promise.reject(new Error('old')))
  const current = trackInFlightLanguageReview('replace', new Promise((done) => { resolve = done }))
  await expect(old).rejects.toThrow('old')
  expect(getInFlightLanguageReview('replace')).toBe(current)
  resolve({ score: 100 } as LanguageReview)
  await current
  expect(getInFlightLanguageReview('replace')).toBeUndefined()
})
