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

it.each(['blocked', 'error', 'throw', 'missing store'])('uses bytes if the probe is unavailable (%s)', async reason => {
  const open = () => {
    if (reason === 'throw') throw new DOMException('Access denied', 'SecurityError')
    const request: Record<string, any> = {
      result: { close: vi.fn(), transaction: () => { throw new DOMException('No files store', 'NotFoundError') } },
    }
    queueMicrotask(() => request[reason === 'missing store' ? 'onsuccess' : 'on' + reason]())
    return request
  }
  vi.stubGlobal('indexedDB', { open, deleteDatabase: vi.fn() })
  const { packAssets } = await import('./storedAsset')
  expect((await packAssets([asset]))[0]).toHaveProperty('bytes')
})

it('retries a rejected batch once, then remembers the byte format alongside older Blob records', async () => {
  fakeDatabase(true)
  const { writeAssetBatch, unpackAsset, packAssets } = await import('./storedAsset')
  const next = { ...asset, id: 'b', blob: new Blob([new Uint8Array([0, 255, 127])], { type: 'image/jpeg' }) }
  const write = vi.fn<Parameters<typeof writeAssetBatch>[1]>()
    .mockRejectedValueOnce(new DOMException('Cannot clone the File', 'DataCloneError')).mockResolvedValue(undefined)
  await writeAssetBatch([asset, next], write)
  expect(write).toHaveBeenCalledTimes(2)
  const [old, saved] = write.mock.calls.map(([batch]) => batch)
  expect(old).toEqual([asset, next])
  expect(saved.map(file => 'blob' in file)).toEqual([false, false])
  expect(unpackAsset(old[0])).toBe(asset)
  const { blob } = unpackAsset(saved[1])
  expect(blob.type).toBe(next.blob.type)
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([0, 255, 127]))
  expect((await packAssets([next]))[0]).toHaveProperty('bytes')
})

it.each(['AbortError', 'QuotaExceededError', 'ConstraintError', 'UnknownError'])('does not replay %s', async name => {
  fakeDatabase(true)
  const { writeAssetBatch, packAssets } = await import('./storedAsset')
  const error = new DOMException(name === 'UnknownError' ? 'Database offline' : 'Error preparing Blob/File data', name)
  const write = vi.fn().mockRejectedValue(error)
  await expect(writeAssetBatch([asset], write)).rejects.toBe(error)
  expect(write).toHaveBeenCalledTimes(1)
  expect((await packAssets([asset]))[0]).toBe(asset)
})

it('reports the second failure and never writes a third time', async () => {
  fakeDatabase(true)
  const { writeAssetBatch } = await import('./storedAsset')
  const error = new DOMException('No room', 'QuotaExceededError')
  const write = vi.fn().mockRejectedValueOnce(new DOMException('Cannot clone', 'DataCloneError')).mockRejectedValue(error)
  await expect(writeAssetBatch([asset], write)).rejects.toBe(error)
  expect(write).toHaveBeenCalledTimes(2)
})

it('stops before reading a second file or starting any transaction when cancelled during conversion', async () => {
  fakeDatabase(false)
  const { writeAssetBatch } = await import('./storedAsset')
  const controller = new AbortController()
  const first = new Blob(['a'])
  const second = new Blob(['b'])
  vi.spyOn(first, 'arrayBuffer').mockImplementation(async () => { controller.abort(); return new ArrayBuffer(1) })
  const read = vi.spyOn(second, 'arrayBuffer')
  const write = vi.fn()
  await expect(writeAssetBatch([{ ...asset, blob: first }, { ...asset, id: 'b', blob: second }], write, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(read).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
})
