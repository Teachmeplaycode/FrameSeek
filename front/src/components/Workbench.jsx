import React, { useEffect, useRef, useState } from 'react'
import { IconChevron, IconClose } from './Icons'
import LiquidIndicator from './LiquidIndicator'
import { useEscape } from '../lib/useEscape'
import '../styles/workbench-drawer.css'

// The workbench: a sidebar on the right of the chat that holds the per-video tools, one tab each.
// A handle on its left edge (a small triangle) pulls it out and pushes it back. Panels stay mounted
// while hidden, so a fact-check or a note still being generated keeps running when another tab shows.
// panels: { key: element } in tab order; labels: { key: '章节' }; badges: { key: '3' } (optional);
// a badge 'busy' is a pulsing dot on the tab and on the handle, so a job running out of sight shows.
export const BENCH_TABS = [
  { key: 'pictures', label: '图文' },
  { key: 'frames', label: '画面' }, // phones only: the frame grid instead of the timeline
  { key: 'monitor', label: '监看' },
  { key: 'steps', label: '步骤' },
  { key: 'chapters', label: '章节' },
  { key: 'transcript', label: '转写' },
  { key: 'notes', label: '笔记' },
  // 反诈 and 科普 are skills the agent runs in an answer (modules/agent/skills.py); 对照 retired in favor of 监看.
]

export const workbenchOverlayQuery = (desktopLayout) => desktopLayout ? '(max-width: 1179px)' : '(max-width: 900px)'

// hide: tab keys that don't apply (a picture set has no chapters).
export default function Workbench({
  open, onOpenChange, tab, onTab, panels, badges = {}, hide = [],
  desktopLayout = false, hideClosedHandle = false, evidence = null,
}) {
  const tabsRef = useRef(null)
  const closeRef = useRef(null)
  const returnFocusRef = useRef(null)
  const query = workbenchOverlayQuery(desktopLayout)
  const [overlay, setOverlay] = useState(() => window.matchMedia(query).matches)
  const [verticalTabs, setVerticalTabs] = useState(() => window.matchMedia('(min-width: 761px)').matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = () => setOverlay(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [query])
  useEffect(() => {
    const media = window.matchMedia('(min-width: 761px)')
    const update = () => setVerticalTabs(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const desktopOverlay = desktopLayout && overlay
  const close = () => {
    onOpenChange(false)
    if (desktopOverlay) {
      const previous = returnFocusRef.current
      requestAnimationFrame(() => {
        const trigger = previous?.isConnected && previous !== document.body
          ? previous : document.querySelector('button[aria-controls="bench-body"]')
        trigger?.focus()
      })
    }
  }
  useEscape(close, open && overlay)
  useEffect(() => {
    if (!open || !desktopOverlay) return
    returnFocusRef.current = document.activeElement
    closeRef.current?.focus()
  }, [open, desktopOverlay])
  const tabs = BENCH_TABS.filter((t) => !hide.includes(t.key))
  const shown = tabs.some((t) => t.key === tab) ? tab : tabs[0].key
  useEffect(() => {
    if (!open) return
    tabsRef.current?.querySelector(`[data-tab="${shown}"]`)?.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' })
  }, [open, shown])
  // Arrow keys move between tabs (WAI-ARIA tabs pattern); supports both vertical rail and horizontal strip.
  const onKeyDown = (e) => {
    const i = tabs.findIndex((t) => t.key === shown)
    const step = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1
      : (e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -1 : 0
    if (!step) return
    e.preventDefault()
    const next = tabs[(i + step + tabs.length) % tabs.length].key
    onTab(next)
    requestAnimationFrame(() => tabsRef.current?.querySelector(`[data-tab="${next}"]`)?.focus())
  }
  const keepFocusInOverlay = (e) => {
    if (!desktopOverlay || e.key !== 'Tab') return
    const focusable = [...e.currentTarget.querySelectorAll('button, input, select, textarea, a[href], video[controls], [tabindex]')]
      .filter((item) => !item.disabled && item.tabIndex >= 0 && item.getClientRects().length)
    const first = focusable[0]
    const last = focusable.at(-1)
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus() }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus() }
  }
  const tabList = (
    <div ref={tabsRef} className="bench__tabs" role="tablist" aria-label="工作台功能"
      aria-orientation={verticalTabs ? 'vertical' : 'horizontal'} onKeyDown={onKeyDown}>
      <LiquidIndicator
        containerRef={tabsRef}
        activeKey={`${shown}:${tabs.length}:${open ? 'open' : 'closed'}:${verticalTabs ? 'v' : 'h'}`}
        axis={verticalTabs ? 'vertical' : 'horizontal'}
        blur={3.8}
        radius="var(--radius-sm)"
        className="bench__liquid"
      />
      {tabs.map((t) => (
        <button key={t.key} type="button" role="tab" data-tab={t.key} id={`bench-tab-${t.key}`}
          aria-selected={shown === t.key} aria-controls={`bench-panel-${t.key}`} tabIndex={shown === t.key ? 0 : -1}
          className="bench__tab" onClick={() => onTab(t.key)}>
          <span className="bench__tab-label">{t.label}</span>
          {badges[t.key] === 'busy' ? <span className="bench__busy" aria-label="正在处理" />
            : badges[t.key] ? <span className="bench__badge mono-sm">{badges[t.key]}</span> : null}
        </button>
      ))}
    </div>
  )

  return (
    <>
      {open && overlay ? <div className="bench__backdrop" onClick={close} aria-hidden="true" /> : null}
      <aside className="bench" data-open={open || undefined} aria-label="工作台" aria-hidden={desktopLayout && !open || undefined}
        role={open && desktopOverlay ? 'dialog' : undefined} aria-modal={open && desktopOverlay || undefined}
        onKeyDown={keepFocusInOverlay}>
        {!desktopLayout && (!hideClosedHandle || open) ? <button type="button" className="bench__handle" onClick={() => onOpenChange(!open)}
          aria-expanded={open} aria-controls="bench-body" aria-label={open ? '收起工作台' : '展开工作台'} title={open ? '收起工作台' : '展开工作台'}>
          <IconChevron size={14} />
          <span className="bench__handle-label">工作台</span>
          {Object.values(badges).includes('busy') ? <span className="bench__busy" aria-label="工作台里有任务正在处理" /> : null}
        </button> : null}
        <div className="bench__body" id="bench-body" hidden={!open}>
          <div className="bench__content">
            {desktopLayout && open && evidence ? <div className="bench__evidence">{evidence}</div> : null}
            {tabs.map((t) => (
              <section key={t.key} id={`bench-panel-${t.key}`} role="tabpanel" aria-labelledby={`bench-tab-${t.key}`}
                className="bench__panel" hidden={shown !== t.key}>
                {panels[t.key]}
              </section>
            ))}
          </div>
          {desktopOverlay ? <div className="bench__tabbar">
            <button ref={closeRef} type="button" className="icon-btn bench__close" onClick={close} aria-label="收起工作台">
              <IconClose size={16} />
            </button>
            {tabList}
          </div> : tabList}
        </div>
      </aside>
    </>
  )
}
