import React, { useEffect, useRef, useState } from 'react'
import LiquidIndicator from './LiquidIndicator'
import { IconSettings, Icon } from './Icons'
import '../styles/workspace-rail.css'

const MOBILE_RAIL_QUERY = '(max-width: 760px)'

export default function WorkspaceRail({
  active,
  onNavigate,
  destinations,
  settingsOpen = false,
  onOpenSettings,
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
            className="workspace-rail__liquid"
          />
        ) : null}
        {destinations.map(({ id, label, shortLabel, icon }) => (
          <button
            key={id}
            type="button"
            className="workspace-rail__button"
            title={label}
            aria-label={label}
            aria-current={active === id ? 'page' : undefined}
            onClick={() => onNavigate(id)}
          >
            <Icon className="workspace-rail__glyph" name={icon} size={24} />
            <span className="workspace-rail__label">{shortLabel || label}</span>
          </button>
        ))}
      </div>
      <div className="workspace-rail__footer">
        <button
          type="button"
          className="workspace-rail__button workspace-rail__settings"
          title="设置"
          aria-label="设置"
          aria-haspopup="dialog"
          aria-current={settingsOpen ? 'page' : undefined}
          onClick={(e) => onOpenSettings?.('model', e.currentTarget)}
        >
          <IconSettings size={24} className="workspace-rail__icon" />
          <span className="workspace-rail__label">设置</span>
        </button>
      </div>
    </nav>
  )
}
