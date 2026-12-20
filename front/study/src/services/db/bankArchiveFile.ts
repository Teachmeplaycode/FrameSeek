// File selection shouldn't load the full package parser on the practice screen.
export const MAX_BANK_ARCHIVE_BYTES = 50 * 1024 * 1024

export function isBankArchiveFileName(fileName: string): boolean {
  return /\.json$/i.test(String(fileName || '').trim())
}
