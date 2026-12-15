import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { captureWindowOrigin } from '../lib/window-motion'
import {
  DOCKED_SIDEBAR,
  DRAWER_WORKBENCH,
  GUIDE_SEEN,
  SIDEBAR_PREFERENCE,
  readSettingsTab,
  rememberConversation,
  resolveWorkspaceView,
} from '../lib/workspaceNav'

export {
  DOCKED_SIDEBAR,
  DRAWER_WORKBENCH,
  GUIDE_SEEN,
  SIDEBAR_PREFERENCE,
  readSettingsTab,
  rememberConversation,
  resolveWorkspaceView,
}

export default function useWorkspaceNavigation({ onWorkbenchClose } = {}) {
  const [studyView, setStudyView] = useState(null)
  const [studyMounted, setStudyMounted] = useState(false)
  const quizOpenerRef = useRef(null)
  const pendingQuizRef = useRef(null)

  useEffect(() => {
    if (studyView && studyView !== 'library') setStudyMounted(true)
  }, [studyView])

  const flushPendingQuiz = useCallback(() => {
    const pending = pendingQuizRef.current
    if (!pending || !quizOpenerRef.current) return
    pendingQuizRef.current = null
    Promise.resolve(quizOpenerRef.current(pending.quiz)).then(pending.resolve, pending.reject)
  }, [])

  const openStudyQuiz = useCallback((quiz) => {
    if (quizOpenerRef.current) return quizOpenerRef.current(quiz)
    return new Promise((resolve, reject) => {
      pendingQuizRef.current = { quiz, resolve, reject }
      setStudyMounted(true)
    })
  }, [])

  const [historyOpen, setHistoryOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [envSetupOpen, setEnvSetupOpen] = useState(false)

  const [dockedSidebar, setDockedSidebar] = useState(() => window.matchMedia(DOCKED_SIDEBAR).matches)
  const [sidebarPinned, setSidebarPinned] = useState(() => {
    try { return localStorage.getItem(SIDEBAR_PREFERENCE) !== '0' } catch { return true }
  })
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false)
  const sidebarToggleRef = useRef(null)
  const sidebarOpen = dockedSidebar ? sidebarPinned : sidebarDrawerOpen

  useEffect(() => {
    const media = window.matchMedia(DOCKED_SIDEBAR)
    const onChange = () => {
      setDockedSidebar(media.matches)
      setSidebarDrawerOpen(false)
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  const [settingsTab, setSettingsTab] = useState(() => readSettingsTab())
  const [settingsVersion, setSettingsVersion] = useState(0)
  const [settingsFocus, setSettingsFocus] = useState(null)
  const [settingsEntranceOrigin, setSettingsEntranceOrigin] = useState(null)
  const settingsReturnFocus = useRef(null)

  const openSettings = useCallback((tab = 'model', focus = null, control = document.activeElement) => {
    settingsReturnFocus.current = control?.closest?.('.more-menu')?.querySelector('.btn--more') || control
    setSettingsEntranceOrigin(captureWindowOrigin(control))
    setSettingsFocus(focus)
    window.history.pushState({ ...window.history.state, frameSeekSettingsFromWorkspace: true }, '', `#/settings/${tab}`)
    setSettingsTab(tab)
  }, [])

  const changeSettingsTab = useCallback((tab) => {
    window.history.replaceState(window.history.state, '', `#/settings/${tab}`)
    setSettingsTab(tab)
  }, [])

  const closeSettings = useCallback(() => {
    if (window.history.state?.frameSeekSettingsFromWorkspace) window.history.back()
    else {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
      setSettingsEntranceOrigin(null)
      setSettingsTab(null)
    }
  }, [])

  useEffect(() => {
    const sync = () => {
      setSettingsTab(readSettingsTab())
      setSettingsFocus(null)
      setSettingsEntranceOrigin(null)
    }
    window.addEventListener('popstate', sync)
    window.addEventListener('hashchange', sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener('hashchange', sync)
    }
  }, [])

  useLayoutEffect(() => {
    if (settingsTab || !settingsReturnFocus.current) return
    const target = settingsReturnFocus.current
    settingsReturnFocus.current = null
    if (target.isConnected && target.getClientRects().length) target.focus({ preventScroll: true })
    if (document.activeElement !== target) document.querySelector('.workspace-rail__settings, .btn--more')?.focus({ preventScroll: true })
  }, [settingsTab])

  const [memberDialog, setMemberDialog] = useState(null)
  const [guideDialog, setGuideDialog] = useState(null)
  const [docsDialog, setDocsDialog] = useState(null)
  const [picker, setPicker] = useState(null)
  const [profileOpen, setProfileOpen] = useState(false)

  const closeGuide = useCallback(() => {
    setGuideDialog(null)
    try { localStorage.setItem(GUIDE_SEEN, '1') } catch { /* private mode: it shows again next time */ }
  }, [])

  const [workbenchOpen, setWorkbenchOpenState] = useState(false)
  const [workbenchBusy, setWorkbenchBusy] = useState(false)

  const setWorkbenchOpen = useCallback((open) => {
    setWorkbenchOpenState(open)
    if (open) setSidebarDrawerOpen(false)
    else onWorkbenchClose?.()
  }, [onWorkbenchClose])

  const setSidebarOpen = useCallback((open) => {
    if (dockedSidebar) {
      setSidebarPinned(open)
      try { localStorage.setItem(SIDEBAR_PREFERENCE, open ? '1' : '0') } catch { /* private mode */ }
    } else {
      setSidebarDrawerOpen(open)
      if (open) setWorkbenchOpen(false)
    }
  }, [dockedSidebar, setWorkbenchOpen])

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.isComposing || e.altKey || e.shiftKey) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((open) => !open)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return {
    studyView,
    setStudyView,
    studyMounted,
    setStudyMounted,
    quizOpenerRef,
    openStudyQuiz,
    flushPendingQuiz,
    historyOpen,
    setHistoryOpen,
    paletteOpen,
    setPaletteOpen,
    envSetupOpen,
    setEnvSetupOpen,
    dockedSidebar,
    sidebarDrawerOpen,
    setSidebarDrawerOpen,
    sidebarToggleRef,
    sidebarOpen,
    setSidebarOpen,
    settingsTab,
    settingsVersion,
    setSettingsVersion,
    settingsFocus,
    settingsEntranceOrigin,
    openSettings,
    changeSettingsTab,
    closeSettings,
    memberDialog,
    setMemberDialog,
    guideDialog,
    setGuideDialog,
    docsDialog,
    setDocsDialog,
    picker,
    setPicker,
    profileOpen,
    setProfileOpen,
    closeGuide,
    workbenchOpen,
    setWorkbenchOpen,
    workbenchBusy,
    setWorkbenchBusy,
  }
}
