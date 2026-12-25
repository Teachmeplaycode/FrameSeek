// Shared by the import and chat forms without loading the entire chat composer on the home screen.
export const MAX_IMAGES = 4
export const STUCK = '我跟着做卡在这一步了，帮我看看我现在在视频的哪一步、哪里不一样、下一步该怎么做？'
export const SWITCHES_EVENT = 'composer:switches'
const SWITCHES_KEY = 'composer.switches'

export const loadSwitches = () => {
  try {
    return { web: true, papers: true, ...JSON.parse(localStorage.getItem(SWITCHES_KEY) || '{}') }
  } catch {
    return { web: true, papers: true }
  }
}

export function saveSwitches(next) {
  try {
    localStorage.setItem(SWITCHES_KEY, JSON.stringify(next))
  } catch {
    // private mode: the switch still works for this session
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SWITCHES_EVENT, { detail: next }))
  }
  return next
}

export function setComposerSwitch(key, value) {
  return saveSwitches({ ...loadSwitches(), [key]: value })
}

export function syncDefaultSwarm(agentMode) {
  if (!agentMode) return
  try {
    const raw = JSON.parse(localStorage.getItem(SWITCHES_KEY) || '{}')
    if (typeof raw.swarm === 'boolean') return
  } catch {
    // proceed with runtime broadcast
  }
  if (agentMode === 'swarm') setComposerSwitch('swarm', true)
}
