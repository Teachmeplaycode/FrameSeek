import { studyStorageKey } from '../studyIdentity'

export function readLocal(key: string): string | null {
  try {
    return window.localStorage.getItem(studyStorageKey(key))
  } catch {
    return null
  }
}

export function writeLocal(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(studyStorageKey(key), value)
    return true
  } catch {
    return false
  }
}

export function removeLocal(key: string) {
  try {
    window.localStorage.removeItem(studyStorageKey(key))
  } catch {
    // Browsers may disable storage for the current origin.
  }
}
