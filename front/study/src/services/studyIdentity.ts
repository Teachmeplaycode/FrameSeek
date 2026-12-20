import { frameSeekBase } from './recallApi'

type Identity = { scope: string; signedIn: boolean; bankSync?: boolean }
const local: Identity = { scope: '', signedIn: false }
const base = frameSeekBase()
// Pin one identity per document. An old async operation must never adopt a new user's scope.
let identity = base === undefined ? local : undefined
let expired = false

export function getStudyScope() { return expired ? undefined : identity?.scope }
export function publicStudyMode() { return Boolean(identity?.scope) }
export function publicStudySignedIn() { return !expired && identity?.signedIn === true }
export function accountBanksEnabled() { return publicStudySignedIn() && identity?.bankSync === true }

function requireScope() {
  const scope = getStudyScope()
  if (scope === undefined) throw new Error('学习账号尚未确认或已切换，请刷新页面。')
  return scope
}

export function studyStorageKey(key: string): string {
  const scope = requireScope()
  return scope ? `study:${encodeURIComponent(base ?? '')}:${encodeURIComponent(scope)}:${key}` : key
}

export function studyRequestHeaders(): Record<string, string> {
  const scope = requireScope()
  return scope ? { 'X-Study-Scope': scope } : {}
}

function parseIdentity(data: { public?: unknown; study_scope?: unknown; user?: unknown; study_bank_sync?: unknown }): Identity {
  if (data?.public === false) return local
  const scope = data?.study_scope
  if (data?.public !== true || typeof scope !== 'string' || !/^[\x21-\x7e]+$/.test(scope) ||
    (data.user !== null && (typeof data.user !== 'object' || Array.isArray(data.user)))) {
    throw new Error('无法确认学习账号。')
  }
  return { scope, signedIn: data.user !== null, bankSync: data.study_bank_sync === true }
}

/** False means the old page must be torn down, including Pinia and in-memory caches. */
export async function verifyStudyIdentity(): Promise<boolean> {
  if (expired) return false
  if (base === undefined) return true
  const response = await fetch(`${base}/api/health`, {
    cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error('无法确认学习账号。')
  const next = parseIdentity(await response.json())
  if (!identity) identity = next
  if (identity.scope !== next.scope || identity.signedIn !== next.signedIn || identity.bankSync !== next.bankSync) expired = true
  return !expired
}

/** Subscribe before the first health check so an account change during startup cannot get lost. */
export async function startStudySession(
  mount: () => () => void,
  unavailable: () => void,
  reload = () => window.location.reload(),
) {
  if (base === undefined) { mount(); return }
  const listeners = new AbortController()
  const { signal } = listeners
  let members: BroadcastChannel | undefined
  let unmount: (() => void) | undefined
  let checking = false
  let checkAgain = false
  const stop = () => {
    listeners.abort()
    members?.close()
  }
  const conceal = (hidden: boolean) => {
    // Cover dialogs teleported outside #app as well as the current quiz.
    document.body.inert = hidden
    document.body.style.visibility = hidden ? 'hidden' : ''
  }
  const refresh = async (accountEvent = false) => {
    if (signal.aborted) return
    if (checking) {
      checkAgain ||= accountEvent
      return
    }
    checking = true
    if (unmount) conceal(true)
    try {
      do {
        checkAgain = false
        if (!await verifyStudyIdentity()) {
          if (!accountEvent && !checkAgain) members?.postMessage({ type: 'changed' })
          stop()
          unmount?.()
          reload()
          return
        }
        accountEvent ||= checkAgain
      } while (checkAgain)
    } catch {
      expired = true
      stop()
      unmount?.()
      conceal(false)
      unavailable()
      return
    } finally {
      checking = false
    }
    unmount ??= mount()
    if (!publicStudyMode()) stop()
    conceal(publicStudyMode() && document.hidden)
  }
  try {
    members = new BroadcastChannel('frameseek-member')
    members.onmessage = event => { if (event.data?.type === 'changed') void refresh(true) }
  } catch { /* Restricted browsers still recheck on focus and page restoration. */ }
  const resume = () => { if (!document.hidden) void refresh() }
  window.addEventListener('focus', resume, { signal })
  window.addEventListener('pageshow', event => { if (event.persisted) resume() }, { signal })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) conceal(true)
    else resume()
  }, { signal })
  await refresh()
}
