import type { StudyAsset } from '../../types'

/** Some temporary WebKit stores reject Blob/File. Keep either the original or its bytes, never both. */
type AssetBytes = Omit<StudyAsset, 'blob'> & { bytes: ArrayBuffer; bytesType: string }
export type StoredAsset = StudyAsset | AssetBytes

let blobsKept: Promise<boolean> | undefined

function keepsBlobs() {
  return blobsKept ??= new Promise<boolean>((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(true)
    const name = 'frameseek-blob-check'
    const open = indexedDB.open(name, 1)
    open.onupgradeneeded = () => open.result.createObjectStore('files')
    open.onblocked = open.onerror = () => resolve(false)
    open.onsuccess = () => {
      const db = open.result
      const answer = (kept: boolean) => {
        resolve(kept)
        db.close()
        indexedDB.deleteDatabase(name)
      }
      try {
        const check = db.transaction('files', 'readwrite')
        check.objectStore('files').put(new Blob(['x']), 'x')
        check.oncomplete = () => answer(true)
        check.onabort = () => answer(false)
      } catch {
        answer(false)
      }
    }
  }).catch(() => false)
}

/** Read the bytes before opening the transaction, otherwise it can close during arrayBuffer(). */
export async function packAssets(assets: readonly StudyAsset[], signal?: AbortSignal): Promise<StoredAsset[]> {
  signal?.throwIfAborted()
  if (!assets.length || await keepsBlobs()) return [...assets]
  const files: AssetBytes[] = []
  for (const { blob, ...asset } of assets) {
    signal?.throwIfAborted()
    files.push({ ...asset, bytes: await blob.arrayBuffer(), bytesType: blob.type })
  }
  return files
}

/** A small Blob may work even when a File does not. Retry only a rolled-back, repeatable write. */
export async function writeAssetBatch(
  assets: readonly StudyAsset[], write: (files: StoredAsset[]) => Promise<void>, signal?: AbortSignal,
) {
  const files = await packAssets(assets, signal)
  signal?.throwIfAborted()
  try {
    await write(files)
  } catch (error) {
    signal?.throwIfAborted()
    const { name, message = '' } = (error ?? {}) as Partial<Error>
    const refused = name === 'DataCloneError' ||
      ((!name || name === 'UnknownError' || name === 'Error') && /Error preparing Blob\/File data/i.test(message))
    if (!refused || !files.some(file => 'blob' in file)) throw error
    blobsKept = Promise.resolve(false)
    const bytes = await packAssets(assets, signal)
    signal?.throwIfAborted()
    await write(bytes)
  }
}

export function unpackAsset(saved: StoredAsset): StudyAsset {
  if (!('bytes' in saved)) return saved
  const { bytes, bytesType, ...asset } = saved
  return { ...asset, blob: new Blob([bytes], { type: bytesType }) }
}

export const assetSize = (saved: StoredAsset) => 'bytes' in saved ? saved.bytes.byteLength : saved.blob.size
