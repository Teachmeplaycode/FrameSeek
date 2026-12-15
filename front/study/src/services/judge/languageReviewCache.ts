import type { LanguageReview } from '../../types'
import { readLocal, writeLocal } from '../db/browserStorage'

const STORAGE_KEY = 'review.language-review-cache.v1'
const MAX_ENTRIES = 400

type CacheEntry = {
  key: string
  review: LanguageReview
  updatedAt: number
}

const memoryCache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<LanguageReview>>()
let hydrated = false

function fnv1a(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function hydrate() {
  if (hydrated) return
  hydrated = true
  try {
    const raw = readLocal(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as CacheEntry[]
    if (!Array.isArray(parsed)) return
    for (const item of parsed) {
      if (item && typeof item.key === 'string' && item.review && typeof item.review.score === 'number') {
        memoryCache.set(item.key, item)
      }
    }
  } catch {
    // Ignore malformed local storage entries.
  }
}

function persist() {
  try {
    const entries = [...memoryCache.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_ENTRIES)
    memoryCache.clear()
    for (const entry of entries) memoryCache.set(entry.key, entry)
    writeLocal(STORAGE_KEY, JSON.stringify(entries))
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
}

export function buildLanguageReviewCacheKey(payload: Record<string, unknown>): string {
  const normalized = JSON.stringify({
    type: payload.type ?? '',
    answerLanguage: payload.answerLanguage ?? '',
    stem: payload.stem ?? '',
    passage: payload.passage ?? '',
    answer: payload.answer ?? '',
    image: typeof payload.image === 'string' ? fnv1a(payload.image) : '',
    problemImage: typeof payload.problemImage === 'string' ? fnv1a(payload.problemImage) : '',
    rubric: payload.rubric ?? '',
    options: payload.options ?? null,
    submittedBlanks: payload.submittedBlanks ?? null,
    expectedBlanks: payload.expectedBlanks ?? null,
    authoritativeScore: payload.authoritativeScore ?? null,
    reference: payload.reference ?? '',
  })
  return `lr_${fnv1a(normalized)}_${normalized.length.toString(36)}`
}

export function getCachedLanguageReview(key: string): LanguageReview | undefined {
  hydrate()
  const entry = memoryCache.get(key)
  if (!entry) return undefined
  entry.updatedAt = Date.now()
  return { ...entry.review, issues: entry.review.issues.map((issue) => ({ ...issue })) }
}

export function setCachedLanguageReview(key: string, review: LanguageReview): void {
  hydrate()
  memoryCache.set(key, {
    key,
    review: { ...review, issues: review.issues.map((issue) => ({ ...issue })) },
    updatedAt: Date.now(),
  })
  persist()
}

export function getInFlightLanguageReview(key: string): Promise<LanguageReview> | undefined {
  return inFlight.get(key)
}

export function trackInFlightLanguageReview(key: string, promise: Promise<LanguageReview>): Promise<LanguageReview> {
  // Share the cleanup chain so a rejection reaches the caller only once.
  const tracked = promise.finally(() => {
    if (inFlight.get(key) === tracked) inFlight.delete(key)
  })
  inFlight.set(key, tracked)
  return tracked
}

export function clearLanguageReviewCache(): void {
  memoryCache.clear()
  inFlight.clear()
  hydrated = true
  try {
    writeLocal(STORAGE_KEY, '[]')
  } catch {
    // Ignore storage errors during reset.
  }
}
