export const GUIDE_SEEN = 'zhenxun.guide.v1'
export const DOCKED_SIDEBAR = '(min-width: 1100px)'
export const DRAWER_WORKBENCH = '(max-width: 1179px)'
export const SIDEBAR_PREFERENCE = 'frameseek.desktop-sidebar'
export const STUDY_NAV_PREFERENCE = 'frameseek.study-nav-enabled'
export const STUDY_NAV_EVENT = 'frameseek:study-nav-changed'

export const STUDY_LABELS = { knowledge: '个人知识库', practice: '学习练习', mistakes: '错题本' }
export const STUDY_VIEWS = ['practice', 'knowledge', 'mistakes']

const CORE_DESTINATIONS = [
  { id: 'home', label: '首页', glyph: 'compass',
    subtitle: '导入新视频或链接', keywords: 'home import 导入 新建' },
  { id: 'chat', label: '对话', glyph: 'twirl',
    subtitle: '进入视频分析与对话工作区', keywords: 'chat conversation 对话 视频 找东西 定位' },
]

const LIBRARY_DESTINATION = {
  id: 'library',
  label: '笔记',
  glyph: 'lily',
  subtitle: '浏览、搜索和编辑文件夹中的笔记',
  keywords: 'library notes 文件夹 Markdown 笔记',
}

const STUDY_DESTINATION = {
  id: 'practice',
  label: '学习巩固',
  shortLabel: '学习',
  glyph: 'burst',
  subtitle: '题库练习、个人知识库与错题本',
  keywords: 'study practice quiz knowledge mistakes 学习 练习 刷题 测验 题库练习 导入 知识库 错题本 复习',
}

export function isStudyView(view) {
  return STUDY_VIEWS.includes(view)
}

export function resolveRailActive(view) {
  return isStudyView(view) ? STUDY_DESTINATION.id : view
}

export function loadStudyNavEnabled(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    return storage?.getItem?.(STUDY_NAV_PREFERENCE) === '1'
  } catch {
    return false
  }
}

export function saveStudyNavEnabled(enabled, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const next = Boolean(enabled)
  try {
    storage?.setItem?.(STUDY_NAV_PREFERENCE, next ? '1' : '0')
  } catch { /* private mode */ }
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent(STUDY_NAV_EVENT, { detail: next }))
  }
  return next
}

export function workspaceDestinations(hasLibrary = false, { includeStudy = true } = {}) {
  return [
    ...CORE_DESTINATIONS,
    ...(hasLibrary ? [LIBRARY_DESTINATION] : []),
    ...(includeStudy ? [STUDY_DESTINATION] : []),
  ]
}

export function readSettingsTab(hash = typeof window !== 'undefined' ? window.location.hash : '') {
  const match = /^#\/settings(?:\/(model|routing|quiz|env|accounts|runtime|storage))?\/?$/.exec(hash || '')
  if (!match) return null
  return match[1] === 'quiz' ? 'routing' : (match[1] || 'model')
}

export function resolveWorkspaceView({ studyView, inConversation, chatLobby }) {
  return studyView || (inConversation || chatLobby ? 'chat' : 'home')
}

export function rememberConversation(conversation) {
  if (typeof window === 'undefined') return
  const state = { ...window.history.state }
  if (conversation) state.frameSeekConversation = conversation
  else delete state.frameSeekConversation
  window.history.replaceState(state, '')
}
