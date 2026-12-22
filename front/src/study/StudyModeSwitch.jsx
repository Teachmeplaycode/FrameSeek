import React, { useRef } from 'react'
import { Icon } from '../components/Icons'
import LiquidIndicator from '../components/LiquidIndicator'
import './study-mode-switch.css'

const MODES = [
  { id: 'practice', label: '出题', icon: 'edit' },
  { id: 'quiz', label: '做题', icon: 'list-box' },
  { id: 'knowledge', label: '知识库', icon: 'library' },
  { id: 'mistakes', label: '错题本', icon: 'bookmark' },
]

export default function StudyModeSwitch({ active, onChange, disabled = false }) {
  const navRef = useRef(null)

  if (!onChange) return null
  return (
    <nav ref={navRef} className="study-mode-switch" aria-label="学习模块切换">
      <LiquidIndicator
        containerRef={navRef}
        group="study-mode-switch"
        activeKey={active}
        axis="horizontal"
        className="study-mode-switch__liquid"
      />
      {MODES.map((item) => {
        const current = active === item.id
        return (
          <button
            key={item.id}
            type="button"
            data-liquid-key={item.id}
            className="study-mode-switch__btn"
            aria-current={current ? 'page' : undefined}
            disabled={disabled}
            onClick={() => onChange(item.id)}
          >
            <Icon className="study-mode-switch__glyph" name={item.icon} />
            <span>{item.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
