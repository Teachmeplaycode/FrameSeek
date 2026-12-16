export const GUIDE_SEEN = 'zhenxun.guide.v1'
export const DOCKED_SIDEBAR = '(min-width: 1100px)'
export const DRAWER_WORKBENCH = '(max-width: 1179px)'
export const SIDEBAR_PREFERENCE = 'frameseek.desktop-sidebar'

export const STUDY_LABELS = { knowledge: '个人知识库', practice: '学习练习', mistakes: '错题本' }

const destinations = [
  { id: 'home', label: '首页', glyph: 'compass',
    subtitle: '导入新视频或链接', keywords: 'home import 导入 新建' },
  { id: 'chat', label: '对话', glyph: 'twirl',
    subtitle: '进入视频分析与对话工作区', keywords: 'chat conversation 对话 视频' },
  { id: 'library', label: '笔记', glyph: 'lily',
    subtitle: '浏览、搜索和编辑文件夹中的笔记', keywords: 'library notes 文件夹 Markdown' },
  { id: 'knowledge', label: STUDY_LABELS.knowledge, shortLabel: '知识库', glyph: 'clover',
    subtitle: '浏览笔记与知识卡片', keywords: 'knowledge notes 知识库 笔记' },
  { id: 'practice', label: STUDY_LABELS.practice, shortLabel: '练习', glyph: 'burst',
    subtitle: '导入题库，按章节与知识点刷题巩固', keywords: 'practice quiz 学习 练习 刷题 测验 题库练习 导入' },
  { id: 'mistakes', label: STUDY_LABELS.mistakes, glyph: 'swirl',
    subtitle: '复习薄弱知识点与错题解析', keywords: 'mistakes review 错题本 错题 复习' },
]
const sharedDestinations = destinations.filter(item => item.id !== 'library')

export function workspaceDestinations(hasLibrary = false) {
  return hasLibrary ? destinations : sharedDestinations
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
