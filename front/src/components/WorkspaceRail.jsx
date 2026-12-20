import React, { useEffect, useRef, useState } from 'react'
import Glyph from './Glyph'
import LiquidIndicator from './LiquidIndicator'
import { IconBook, IconSearch, IconSettings, IconTheme } from './Icons'
import { THEME_LABEL } from '../lib/theme'
import { formatShortcut } from '../lib/platform'
import '../styles/workspace-rail.css'

const MOBILE_RAIL_QUERY = '(max-width: 760px)'

export default function WorkspaceRail({
  active,
  onNavigate,
  destinations,
  settingsOpen = false,
  onOpenSettings,
  themeChoice = 'system',
  onCycleTheme,
  onOpenDocs,
  onOpenSearch,
}) {
  const railRef = useRef(null)
  const navRef = useRef(null)
  const [mobile, setMobile] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(MOBILE_RAIL_QUERY).matches
      : false
  ))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia(MOBILE_RAIL_QUERY)
    const update = () => setMobile(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  const themeLabel = `主题：${THEME_LABEL[themeChoice] || '跟随系统'}`
  const activeKnown = destinations.some((item) => item.id === active)
  const liquidKey = `${active}:${destinations.map((d) => d.id).join(',')}:${mobile ? (settingsOpen ? 'settings' : 'nav') : 'desk'}`

  return (
    <nav ref={railRef} className="workspace-rail" aria-label="工作区导航">
      <div className="workspace-rail__nav" ref={navRef}>
        {activeKnown || (mobile && settingsOpen) ? (
          <LiquidIndicator
            scopeSelector={mobile ? '.workspace-rail' : '.workspace-rail__nav'}
            boundsSelector={mobile ? '.workspace-rail' : '.workspace-rail__nav'}
            activeKey={liquidKey}
            selector={mobile && settingsOpen ? '.workspace-rail__settings' : '.workspace-rail__nav [aria-current="page"]'}
            axis={mobile ? 'horizontal' : 'vertical'}
            blur={mobile ? 4.8 : 5.5}
            radius="var(--radius-lg)"
            className="workspace-rail__liquid"
          />
        ) : null}
        {destinations.map(({ id, label, shortLabel, glyph }) => (
          <button
            key={id}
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
