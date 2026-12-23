import React from 'react'
import { IconBook, IconSearch, IconTheme } from './Icons'
import { THEME_LABEL } from '../lib/theme'
import { formatShortcut } from '../lib/platform'
import '../styles/top-tools.css'

// Search, docs and the theme, at the right end of every page's top bar. Phones find them in the settings.
export default function TopTools({ themeChoice = 'system', onCycleTheme, onOpenDocs, onOpenSearch }) {
  const theme = `主题：${THEME_LABEL[themeChoice] || '跟随系统'}`
  return (
    <div className="top-tools" role="group" aria-label="常用工具">
      <button type="button" className="icon-btn top-tools__search" title={`快捷搜索 (${formatShortcut('K')})`} aria-label="快捷搜索" onClick={onOpenSearch}>
        <IconSearch size={18} />
      </button>
      <button type="button" className="icon-btn top-tools__docs" title="使用文档" aria-label="使用文档" aria-haspopup="dialog" onClick={(e) => onOpenDocs(e.currentTarget)}>
        <IconBook size={18} />
      </button>
      <button type="button" className="icon-btn top-tools__theme btn--theme" title={`${theme}（点击切换）`} aria-label={theme} onClick={(e) => onCycleTheme(e.currentTarget)}>
        <IconTheme size={18} />
      </button>
    </div>
  )
}
