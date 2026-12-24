import type { StudyAsset } from '../../types'

/** A file as the database holds it. A private window on Apple devices refuses Blobs ("Error preparing Blob/File
 *  data to be stored in object store") but takes their bytes: there a file is kept as bytes and made a Blob again
 *  when it is read. */
type AssetBytes = Omit<StudyAsset, 'blob'> & { bytes: ArrayBuffer; bytesType: string }
export type StoredAsset = StudyAsset | AssetBytes

let blobsKept: Promise<boolean> | undefined

function keepsBlobs() {
  return blobsKept ??= new Promise<boolean>((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(true)
    const name = 'frameseek-blob-check'
    const open = indexedDB.open(name, 1)
    open.onupgradeneeded = () => open.result.createObjectStore('files')
    open.onerror = () => resolve(true) // The real database reports what is wrong.
    open.onsuccess = () => {
      const answer = (kept: boolean) => {
        open.result.close()
        indexedDB.deleteDatabase(name)
        resolve(kept)
      }
      const check = open.result.transaction('files', 'readwrite')
      check.oncomplete = () => answer(true)
      check.onabort = () => answer(false)
      try {
        check.objectStore('files').put(new Blob(['x']), 'x')
      } catch {
        answer(false)
      }
    }
  })
}

/** Ready to be written. Call it before the transaction is opened: reading a Blob would let it close. */
export async function packAssets(assets: readonly StudyAsset[]): Promise<StoredAsset[]> {
  if (!assets.length || await keepsBlobs()) return [...assets]
  return Promise.all(assets.map(async ({ blob, ...asset }) => ({ ...asset, bytes: await blob.arrayBuffer(), bytesType: blob.type })))
}

export function unpackAsset(saved: StoredAsset): StudyAsset {
  if (!('bytes' in saved)) return saved
  const { bytes, bytesType, ...asset } = saved
  return { ...asset, blob: new Blob([bytes], { type: bytesType }) }
}

export const assetSize = (saved: StoredAsset) => 'bytes' in saved ? saved.bytes.byteLength : saved.blob.size
