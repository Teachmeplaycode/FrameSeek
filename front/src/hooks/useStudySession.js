import { useEffect } from 'react'
import { getHealth } from '../api/client'
import { rememberConversation } from '../lib/workspaceNav'

const MEMBER_CHANNEL = 'frameseek-member'

function memberChannel() {
  try { return new BroadcastChannel(MEMBER_CHANNEL) }
  catch { return null } // Private browsing may restrict channels. Focus still rechecks identity.
}

export function studyScope(health) {
  const scope = health?.study_scope
  return typeof scope === 'string' && /^[\x21-\x7e]+$/.test(scope) ? scope : null
}

/** Tell the other tabs that someone signed in or out. */
export function announceMemberChange() {
  const channel = memberChannel()
  channel?.postMessage({ type: 'changed' })
  channel?.close()
}

// Keep only the destination across an account change. Never carry over a
// previous account's conversation, study set, draft or in-flight frame request.
export function reloadForMemberChange(view, announce = true) {
  rememberConversation(null)
  if (view) window.history.replaceState({ ...window.history.state, frameSeekStudyView: view }, '')
  if (announce) announceMemberChange()
  window.location.reload()
}

export function resumeStudyView() {
  const { frameSeekStudyView, ...rest } = window.history.state || {}
  if (!frameSeekStudyView) return null
  window.history.replaceState(rest, '')
  return ['knowledge', 'practice', 'mistakes'].includes(frameSeekStudyView) ? frameSeekStudyView : null
}

export default function useStudySession(member, view, mounted, switchMember) {
  useEffect(() => {
    if (!member || !mounted) return
    let check = 0
    const refresh = async () => {
      const current = ++check
      const health = await getHealth().catch(() => null)
      if (current !== check || !health?.public) return
      if (studyScope(health) !== member.studyScope || Boolean(health.user) !== Boolean(member.user)
          || health.user?.name !== member.user?.name) {
        switchMember(view, false)
      }
    }
    const channel = memberChannel()
    if (channel) channel.onmessage = ({ data }) => { if (data?.type === 'changed') void refresh() }
    const visible = () => { if (!document.hidden) void refresh() }
    window.addEventListener('focus', visible)
    window.addEventListener('pageshow', visible)
    document.addEventListener('visibilitychange', visible)
    // The account may have changed since the main page was first opened.
    if (view) void refresh()
    return () => {
      check++
      channel?.close()
      window.removeEventListener('focus', visible)
      window.removeEventListener('pageshow', visible)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [member, view, mounted, switchMember])
}
