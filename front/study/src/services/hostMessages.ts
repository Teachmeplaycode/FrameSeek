import type { ImportMode } from '../types'
import { frameSeekBase } from './recallApi'
import { getStudyScope } from './studyIdentity'

// What this page says to the one around it (front/src/study/StudyWorkspace.jsx). A message always carries
// the scope of the study space it comes from; without a confirmed one nothing is said.
export const CHANNEL = 'frameseek-study'

export function postStudyMessage(message: Record<string, unknown>) {
  const scope = getStudyScope()
  if (window.parent === window || scope === undefined) return
  window.parent.postMessage({ channel: CHANNEL, ...message, ...(scope && { study_scope: scope }) }, window.location.origin)
}

export function requestStudyLogin() {
  if (!getStudyScope()) return
  if (window.parent !== window) postStudyMessage({ type: 'request-login' })
  else window.location.assign(`${frameSeekBase()}/?login=study`)
}

/** What a visitor chose needs an account. Signing in puts the account's study space in place of this page,
 *  so the page around it keeps the files and hands them to the new one (`open-import`). `banks`: whether
 *  the visitor has banks of their own, which stay behind in this browser. */
export function requestStudyImport(files: File[], mode: ImportMode, banks: boolean) {
  if (!getStudyScope() || window.parent === window) return requestStudyLogin()
  postStudyMessage({ type: 'request-login', files, mode, banks })
}
