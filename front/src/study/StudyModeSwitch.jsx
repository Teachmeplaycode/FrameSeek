import React from 'react'
import Glyph from '../components/Glyph'
import './study-mode-switch.css'

const MODES = [
  { id: 'practice', label: '练习', glyph: 'burst' },
  { id: 'knowledge', label: '知识库', glyph: 'clover' },
  { id: 'mistakes', label: '错题本', glyph: 'swirl' },
]

export default function StudyModeSwitch({ active, onChange, disabled = false }) {
  if (!onChange) return null
  return (
    <nav className="study-mode-switch" aria-label="学习模块切换">
      {MODES.map((item) => {
        const current = active === item.id
        return (
          <button
            key={item.id}
            type="button"
            className="study-mode-switch__btn"
            aria-current={current ? 'page' : undefined}
            disabled={disabled}
            onClick={() => onChange(item.id)}
          >
            <Glyph className="study-mode-switch__glyph" name={item.glyph} />
            <span>{item.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
