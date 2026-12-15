import React, { useLayoutEffect, useRef, useState } from 'react'
import Glyph from './Glyph'
import { IconBook, IconSearch, IconSettings, IconTheme } from './Icons'
import { THEME_LABEL } from '../lib/theme'
import { formatShortcut } from '../lib/platform'
import '../styles/workspace-rail.css'

const DESTINATIONS = [
  { id: 'home', label: '首页', glyph: 'compass' },
  { id: 'chat', label: '对话', glyph: 'twirl' },
  { id: 'library', label: '笔记', glyph: 'lily' },
  { id: 'knowledge', label: '个人知识库', shortLabel: '知识库', glyph: 'clover' },
  { id: 'practice', label: '学习练习', shortLabel: '练习', glyph: 'burst' },
  { id: 'mistakes', label: '错题本', glyph: 'swirl' },
]

export default function WorkspaceRail({
  active,
  onNavigate,
  hideHome = false,
  hasLibrary = false,
  settingsOpen = false,
  onOpenSettings,
  themeChoice = 'system',
  onCycleTheme,
  onOpenDocs,
  onOpenSearch,
  publicDemo = false,
}) {
  const destinations = DESTINATIONS.filter((item) => !(hideHome && item.id === 'home') && (hasLibrary || item.id !== 'library'))
    .map(item => publicDemo && item.id === 'practice' ? { ...item, label: '题库练习', shortLabel: '题库' } : item)
  const [indicator, setIndicator] = useState({ top: 0, height: 50 })
  const [ready, setReady] = useState(false)
  const navRef = useRef(null)
  const itemRefs = useRef({})
  const hasMountedRef = useRef(false)

  useLayoutEffect(() => {
    const navEl = navRef.current
    const activeEl = itemRefs.current[active]
    if (!navEl || !activeEl) return undefined

    const measure = () => {
      const top = activeEl.offsetTop
      const height = activeEl.offsetHeight || 50
      setIndicator((prev) => (prev.top === top && prev.height === height ? prev : { top, height }))
      if (!hasMountedRef.current) {
        hasMountedRef.current = true
        requestAnimationFrame(() => setReady(true))
      }
    }

    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    observer?.observe(navEl)
    observer?.observe(activeEl)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [active])

  const themeLabel = `主题：${THEME_LABEL[themeChoice] || '跟随系统'}`
  const activeKnown = destinations.some((item) => item.id === active)
  return (
    <nav className="workspace-rail" aria-label="工作区导航">
      <svg className="workspace-rail__goo-defs" aria-hidden="true" focusable="false">
        <defs>
          <filter id="workspace-rail-goo">
            <feGaussianBlur in="SourceGraphic" stdDeviation="5.5" result="blur" />
            <feColorMatrix
              in="blur"
              mode="matrix"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9"
              result="goo"
            />
          </filter>
        </defs>
      </svg>
      <div className="workspace-rail__nav" ref={navRef}>
        {activeKnown ? (
          <div
            className="workspace-rail__liquid"
            aria-hidden="true"
            data-ready={ready || undefined}
            style={{ '--pill-y': `${indicator.top}px`, '--pill-h': `${indicator.height}px` }}
          >
            <span className="workspace-rail__blob workspace-rail__blob--trail" />
            <span className="workspace-rail__blob workspace-rail__blob--mid" />
            <span className="workspace-rail__blob workspace-rail__blob--lead" />
          </div>
        ) : null}
        {destinations.map(({ id, label, shortLabel, glyph }) => (
          <button
            key={id}
            ref={(el) => {
              if (el) itemRefs.current[id] = el
              else delete itemRefs.current[id]
            }}
            type="button"
            className="workspace-rail__button"
            title={label}
            aria-label={label}
            aria-current={active === id ? 'page' : undefined}
            onClick={() => onNavigate(id)}
          >
            <Glyph className="workspace-rail__glyph" name={glyph} />
            <span className="workspace-rail__label">{shortLabel || label}</span>
          </button>
        ))}
      </div>
      <div className="workspace-rail__footer">
        {onOpenSearch ? (
          <button
            type="button"
            className="workspace-rail__button workspace-rail__search"
            title={`快捷搜索 (${formatShortcut('K')})`}
            aria-label="快捷搜索"
            onClick={onOpenSearch}
          >
            <IconSearch size={19} className="workspace-rail__icon" />
            <span className="workspace-rail__label">搜索</span>
          </button>
        ) : null}
        {onOpenDocs ? (
          <button
            type="button"
            className="workspace-rail__button workspace-rail__docs"
            title="使用文档"
            aria-label="使用文档"
            aria-haspopup="dialog"
            onClick={(e) => onOpenDocs(e.currentTarget)}
          >
            <IconBook size={19} className="workspace-rail__icon" />
            <span className="workspace-rail__label">文档</span>
          </button>
        ) : null}
        {onCycleTheme ? (
          <button
            type="button"
            className="workspace-rail__button workspace-rail__theme btn--theme"
            title={`${themeLabel}（点击切换）`}
            aria-label={themeLabel}
            onClick={(e) => onCycleTheme(e.currentTarget)}
          >
            <IconTheme size={19} className="workspace-rail__icon" />
            <span className="workspace-rail__label">{THEME_LABEL[themeChoice] || '主题'}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="workspace-rail__button workspace-rail__settings"
          title="设置"
          aria-label="设置"
          aria-haspopup="dialog"
          aria-current={settingsOpen ? 'page' : undefined}
          onClick={(e) => onOpenSettings?.('model', e.currentTarget)}
        >
          <IconSettings size={20} className="workspace-rail__icon" />
          <span className="workspace-rail__label">设置</span>
        </button>
      </div>
    </nav>
  )
}
