import { afterEach, expect, it, vi } from 'vitest'
import type { StudyAsset } from '../../types'

const asset: StudyAsset = { id: 'a', studySetId: 'set', mimeType: 'application/pdf', width: 0, height: 0, createdAt: 1,
  blob: new Blob(['original'], { type: 'application/pdf' }) }

/** Just enough of a database to answer the check: a private window on Apple devices aborts when a Blob is written. */
function fakeDatabase(kept: boolean) {
  const deleteDatabase = vi.fn()
  const open = vi.fn(() => {
    const request: Record<string, any> = { result: { createObjectStore: vi.fn(), close: vi.fn(), transaction: () => {
      const check: Record<string, any> = { objectStore: () => ({ put: () => queueMicrotask(() => kept ? check.oncomplete() : check.onabort()) }) }
      return check
    } } }
    queueMicrotask(() => { request.onupgradeneeded(); request.onsuccess() })
    return request
  })
  vi.stubGlobal('indexedDB', { open, deleteDatabase })
  return { open, deleteDatabase }
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

it('keeps files as they are where the database takes them', async () => {
  const { open, deleteDatabase } = fakeDatabase(true)
  const { packAssets, unpackAsset, assetSize } = await import('./storedAsset')
  const [saved] = await packAssets([asset])
  expect(saved).toBe(asset)
  expect(unpackAsset(saved)).toBe(asset)
  expect(assetSize(saved)).toBe(8)
  await packAssets([asset])
  expect(open).toHaveBeenCalledTimes(1) // asked once for the page
  expect(deleteDatabase).toHaveBeenCalledTimes(1)
})

it('keeps the bytes where a private window refuses files, and gives the same file back', async () => {
  fakeDatabase(false)
  const { packAssets, unpackAsset, assetSize } = await import('./storedAsset')
  const [saved] = await packAssets([asset])
  expect(saved).not.toHaveProperty('blob')
  expect(assetSize(saved)).toBe(8)
  const { blob, ...rest } = unpackAsset(structuredClone(saved))
  expect(rest).toEqual({ id: 'a', studySetId: 'set', mimeType: 'application/pdf', width: 0, height: 0, createdAt: 1 })
  expect(blob.type).toBe('application/pdf')
  expect(await blob.text()).toBe('original')
})
