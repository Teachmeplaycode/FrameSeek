import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { openDB } = vi.hoisted(() => ({ openDB: vi.fn() }))
vi.mock('idb', () => ({ openDB }))

const health = vi.fn()
const guest = { public: true, user: null, study_scope: 'guest-A' }
const member = { public: true, user: { name: 'sample' }, study_scope: 'member-B' }
const storage = new Map<string, string>()
const read = vi.fn((key: string) => storage.get(key) ?? null)
let announce: () => void
const post = vi.fn()

beforeEach(() => {
  vi.resetModules()
  history.replaceState(null, '', '/demo/study/index.html')
  storage.clear()
  read.mockClear()
  post.mockClear()
  openDB.mockReset().mockResolvedValue({ get: vi.fn() })
  vi.stubGlobal('fetch', health.mockReset())
  vi.stubGlobal('localStorage', {
    getItem: read,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  vi.stubGlobal('BroadcastChannel', class {
    constructor(name: string) {
      if (name === 'frameseek-member') announce = () => this.onmessage({ data: { type: 'changed' } })
    }
    onmessage = (_event: unknown) => {}
    postMessage = post
    close() {}
  })
})

afterEach(() => {
  history.replaceState(null, '', '/')
  document.body.inert = false
  document.body.style.visibility = ''
  vi.unstubAllGlobals()
})

it.each([
  ['/study/', '/api/health'],
  ['/study', '/api/health'],
  ['/demo/study/index.html', '/demo/api/health'],
  ['/demo/study/', '/demo/api/health'],
])('checks the host identity before opening either database at %s', async (path, url) => {
  history.replaceState(null, '', path)
  health.mockResolvedValueOnce(Response.json(guest))
  const identity = await import('./studyIdentity')
  const { readLocal } = await import('./db/browserStorage')
  const { getStoredStudySet } = await import('./db/indexedDb')
  const { readQuizDraft } = await import('./quiz/draft')
  expect(readLocal('review.pending-ai-import')).toBeNull()
  await expect(getStoredStudySet('saved')).rejects.toThrow()
  expect(await readQuizDraft()).toBeNull()
  expect(read).not.toHaveBeenCalled()
  expect(openDB).not.toHaveBeenCalled()
  expect(identity.studyRequestHeaders).toThrow()
  await identity.verifyStudyIdentity()
  expect(health).toHaveBeenCalledWith(url, expect.objectContaining({ cache: 'no-store', credentials: 'same-origin' }))
  expect(identity.publicStudyMode()).toBe(true)
  expect(identity.publicStudySignedIn()).toBe(false)
  expect(identity.studyRequestHeaders()).toEqual({ 'X-Study-Scope': guest.study_scope })
  await getStoredStudySet('saved')
  await readQuizDraft()
  expect(openDB.mock.calls.map(([name]) => name)).toEqual([
    identity.studyStorageKey('review-slide-tool'), identity.studyStorageKey('review-practice-drafts'),
  ])
})

it('isolates legacy storage, guest and member data even when users have identical display names', async () => {
  const key = 'review.pending-ai-import'
  storage.set(key, 'local')
  const dbNames: string[] = []
  for (const account of [guest, member, { ...member, study_scope: 'member-C' }, guest]) {
    vi.resetModules()
    health.mockResolvedValueOnce(Response.json(account))
    const identity = await import('./studyIdentity')
    const browser = await import('./db/browserStorage')
    await identity.verifyStudyIdentity()
    expect(identity.publicStudySignedIn()).toBe(Boolean(account.user))
    expect(browser.readLocal(key)).toBe(dbNames.length === 3 ? 'guest-A' : null)
    if (dbNames.length === 3) browser.removeLocal(key)
    else browser.writeLocal(key, account.study_scope)
    dbNames.push(identity.studyStorageKey('review-slide-tool'))
  }
  expect(new Set(dbNames).size).toBe(3)
  expect(dbNames[3]).toBe(dbNames[0])
  expect([...storage.values()]).toEqual(['local', 'member-B', 'member-C'])
})

it.each(['/', '/study/index.html'])('preserves the original offline store and draft names at %s', async path => {
  history.replaceState(null, '', path)
  health.mockResolvedValueOnce(Response.json({ public: false }))
  const identity = await import('./studyIdentity')
  await identity.verifyStudyIdentity()
  expect(health).toHaveBeenCalledTimes(path === '/' ? 0 : 1)
  expect(identity.studyRequestHeaders()).toEqual({})
  for (const key of ['review-slide-tool', 'review-practice-drafts', 'review.ui-prefs']) {
    expect(identity.studyStorageKey(key)).toBe(key)
  }
})

it.each([{}, { public: true, user: null }, { ...member, study_scope: ' ' }, { ...guest, user: 1 }])(
  'does not mount when health is incomplete (%j)', async payload => {
    health.mockResolvedValueOnce(Response.json(payload))
    const { startStudySession, studyStorageKey } = await import('./studyIdentity')
    const mount = vi.fn()
    const failed = vi.fn()
    await startStudySession(mount, failed)
    expect(mount).not.toHaveBeenCalled()
    expect(failed).toHaveBeenCalledOnce()
    expect(() => studyStorageKey('review.quiz-draft')).toThrow()
  },
)

it('does not mount a stale page when the member changes during the initial health request', async () => {
  let resolve!: (value: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  health.mockReturnValueOnce(pending).mockResolvedValueOnce(Response.json(member))
  const identity = await import('./studyIdentity')
  const mount = vi.fn()
  const reload = vi.fn()
  const startup = identity.startStudySession(mount, vi.fn(), reload)
  announce()
  resolve(Response.json(guest))
  await startup
  expect(mount).not.toHaveBeenCalled()
  expect(reload).toHaveBeenCalledOnce()
  expect(post).not.toHaveBeenCalled()
  expect(identity.getStudyScope()).toBeUndefined()
})

it('rechecks restored standalone pages and informs the host only after a change', async () => {
  health.mockResolvedValueOnce(Response.json(member)).mockResolvedValueOnce(Response.json(guest))
  const identity = await import('./studyIdentity')
  const reload = vi.fn()
  await identity.startStudySession(() => vi.fn(), vi.fn(), reload)
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  expect(document.body.inert).toBe(true)
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'changed' })
  expect(identity.getStudyScope()).toBeUndefined()
})

it('shows a recoverable error and prevents writes on a failed health recheck', async () => {
  health.mockResolvedValueOnce(Response.json(member)).mockRejectedValueOnce(new Error('offline'))
  const identity = await import('./studyIdentity')
  const failed = vi.fn()
  const unmount = vi.fn()
  await identity.startStudySession(() => unmount, failed)
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  expect(unmount).toHaveBeenCalledOnce()
  expect(identity.studyRequestHeaders).toThrow()
  expect(document.body.inert).toBe(false)
})

it('drops the old app and blocks delayed writes, even through a cached IndexedDB handle', async () => {
  health.mockResolvedValueOnce(Response.json(member)).mockResolvedValueOnce(Response.json(guest))
  const identity = await import('./studyIdentity')
  const { writeLocal } = await import('./db/browserStorage')
  const { getStoredStudySet } = await import('./db/indexedDb')
  const unmount = vi.fn()
  const reload = vi.fn()
  await identity.startStudySession(() => unmount, vi.fn(), reload)
  await getStoredStudySet('bank')
  announce()
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
  expect(unmount).toHaveBeenCalledOnce()
  expect(post).not.toHaveBeenCalled()
  expect(identity.studyRequestHeaders).toThrow()
  expect(writeLocal('review.quiz-draft', 'late')).toBe(false)
  await expect(getStoredStudySet('bank')).rejects.toThrow()
  expect(openDB).toHaveBeenCalledOnce()
  expect(storage.size).toBe(0)
})
