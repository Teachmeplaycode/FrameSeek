// The words and links in the import box, kept for the way back when a sign-in has to leave the page
// (GitHub, Google). A chosen file cannot come along; the sign-in dialog says so.

const KEY = 'frameseek.importDraft'

export function keepImportDraft({ task = '', links = null } = {}) {
  const text = [...(links || []), task].filter(Boolean).join(' ')
  try {
    if (text) sessionStorage.setItem(KEY, text)
  } catch { /* private browsing: it is typed again */ }
}

export function readImportDraft() {
  try {
    return sessionStorage.getItem(KEY) || ''
  } catch {
    return ''
  }
}

export function forgetImportDraft() {
  try {
    sessionStorage.removeItem(KEY)
  } catch { /* nothing was kept */ }
}
