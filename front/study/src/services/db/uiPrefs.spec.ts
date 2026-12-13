import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readUiPrefs, resolveQuizNav, writeUiPrefs } from './uiPrefs'

const key = 'review.ui-prefs'
beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('migrates the legacy strip to a list once without resetting other preferences', () => {
  const stored = { quizNav: 'strip', autoAdvance: false, gradingMode: 'instant', other: 'preserve' }
  window.localStorage.setItem(key, JSON.stringify(stored))
  const write = vi.spyOn(window.localStorage, 'setItem')
  const prefs = readUiPrefs()
  expect(prefs).toEqual({ quizNav: 'list', autoAdvance: false, gradingMode: 'instant' })
  expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual({ ...stored, quizNav: 'list' })
  expect(readUiPrefs()).toEqual(prefs)
  expect(write).toHaveBeenCalledOnce()
})

it('still presents a list when a browser denies the migration write', () => {
  window.localStorage.setItem(key, JSON.stringify({ quizNav: 'strip' }))
  vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable') })
  expect(readUiPrefs().quizNav).toBe('list')
})

it.each(['auto', 'numbers', 'list'] as const)('round-trips the %s view', (quizNav) => {
  const prefs = { quizNav, autoAdvance: false, gradingMode: 'submit' as const }
  writeUiPrefs(prefs)
  expect(readUiPrefs()).toEqual(prefs)
})

it('defaults to auto when storage is absent, malformed or contains an unknown view', () => {
  expect(readUiPrefs().quizNav).toBe('auto')
  window.localStorage.setItem(key, '{')
  expect(readUiPrefs().quizNav).toBe('auto')
  window.localStorage.setItem(key, JSON.stringify({ quizNav: 'unrecognized', autoAdvance: false }))
  expect(readUiPrefs()).toEqual({ quizNav: 'auto', autoAdvance: false, gradingMode: 'submit' })
})

it('automatically switches above 12 questions and honors an explicit view at any size', () => {
  expect(resolveQuizNav('auto', 12)).toBe('list')
  expect(resolveQuizNav('auto', 13)).toBe('numbers')
  expect(resolveQuizNav('list', 250)).toBe('list')
  expect(resolveQuizNav('numbers', 1)).toBe('numbers')
})
