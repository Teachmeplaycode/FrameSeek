import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import { CommandIcon, IconClose, IconSlashCommand } from './Icons'
import { prefersReducedMotion } from '../lib/motion'
import { COMMANDS, commandFor, QUIZ_COMMAND } from '../lib/commands'
import { videoOnly } from '../lib/taskIntent'
import '../styles/command-menu.css'
import '../styles/chat-composer.css'

function SelectedCommand({ command, onRemove }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  return (
    <section className="composer__command" data-command={command.key} aria-label="已选任务">
      <div className="composer__command-head">
        <span className="command-chip">
          <CommandIcon name={command.icon} size={14} />
          <span className="command-chip__kind">{command.kind === 'skill' ? '技能' : '任务'}</span>
          <strong>/{command.key}</strong>
          <button type="button" className="command-chip__remove" aria-label="移除任务" title={`移除${command.key}`} onClick={onRemove}>
            <IconClose size={13} />
          </button>
        </span>
        <button type="button" className="composer__instruction-toggle" aria-expanded={expanded} aria-controls={id}
          onClick={() => setExpanded((value) => !value)}>{expanded ? '收起指令' : '查看指令'}</button>
      </div>
      {expanded ? <div id={id} className="composer__instruction"><span>内置指令</span><p>{command.text}</p>
        {['细看', '慢放'].includes(command.key) ? <small>补充的时间范围会替代默认范围。</small> : null}
      </div> : null}
    </section>
  )
}

// Both composers keep the media and the user's text outside the task selection.
export function useCommandMenu({ id, inputRef, draft, command, onChange, clearTrigger, pictures, canGenerateQuiz, enabled = true }) {
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [manual, setManual] = useState(false)
  const list = useRef(null)
  const trigger = useRef(null)
  const composing = useRef(false)
  const selected = commandFor(command)
  const slash = /^\/(\S*)$/.exec(draft.trimStart())
  const query = manual ? '' : slash?.[1].toLowerCase() || ''
  const matches = COMMANDS.filter(c => c.key.toLowerCase().includes(query)
    && (c.key !== QUIZ_COMMAND || canGenerateQuiz) && (!pictures || !videoOnly(c.key)))
  const open = enabled && (manual || Boolean(slash)) && matches.length > 0 && !dismissed
  const index = Math.min(active, matches.length - 1)
  const close = () => { setDismissed(true); setManual(false) }
  const edit = () => { setActive(0); setDismissed(false); setManual(false) }
  const focus = () => inputRef.current?.focus({ preventScroll: true })
  const choose = (item) => {
    onChange(item?.key || null)
    if (item && slash && !manual) clearTrigger()
    close()
    requestAnimationFrame(focus)
  }
  const onKeyDown = (event) => {
    if (event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return false
    if (event.key === 'Backspace' && !draft && selected && !open) choose(null)
    else if (!open) return false
    else if (event.key === 'ArrowDown') setActive((index + 1) % matches.length)
    else if (event.key === 'ArrowUp') setActive((index + matches.length - 1) % matches.length)
    else if (event.key === 'Tab' || event.key === 'Enter') choose(matches[index])
    else if (event.key === 'Escape') close()
    else return false
    event.preventDefault()
    return true
  }

  useEffect(() => {
    if (!open) return
    const outside = event => {
      if (![list, trigger, inputRef].some(ref => ref.current?.contains(event.target))) close()
    }
    const escape = event => { if (event.key === 'Escape') close() }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open, inputRef])

  useLayoutEffect(() => {
    if (!open) return
    const node = list.current
    // Home wraps the list below a title bar. Measure the box that actually anchors the absolute menu.
    const panel = node.offsetParent || node.parentElement
    const viewport = window.visualViewport
    const layer = panel.closest('.layer')
    const place = () => {
      const { top, bottom } = panel.getBoundingClientRect()
      const offset = viewport?.offsetTop || 0
      const bounds = layer?.getBoundingClientRect()
      const above = top - Math.max(offset, bounds?.top ?? 0) - 16
      const below = Math.min(offset + (viewport?.height || innerHeight), bounds?.bottom ?? Infinity) - bottom - 16
      // On the home page the input may be in the upper half of the screen.
      node.toggleAttribute('data-below', above < 220 && below > above)
      node.style.maxHeight = Math.max(96, Math.min(420, node.hasAttribute('data-below') ? below : above)) + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(panel)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    if (!prefersReducedMotion()) gsap.fromTo(node, { opacity: 0, y: 6, scale: 0.98 }, { opacity: 1, y: 0, scale: 1, duration: 0.16, ease: 'power2.out' })
    return () => {
      observer.disconnect()
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])
  useLayoutEffect(() => {
    if (open) list.current.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' })
  }, [open, index, query])

  return {
    open, manual, selected, edit, close, onKeyDown,
    composing,
    inputProps: {
      'aria-controls': open ? id : undefined,
      'aria-autocomplete': 'list',
      'aria-activedescendant': open ? id + '-' + index : undefined,
      onCompositionStart: () => { composing.current = true },
      onCompositionEnd: () => { composing.current = false },
      onBlur: () => { composing.current = false },
    },
    button: <button type="button" ref={trigger} className={id === 'composer-task-menu' ? 'chip-btn chip-btn--ghost' : 'home-composer__tool home-composer__command'}
      aria-label="常用任务" aria-expanded={open} aria-haspopup="listbox" aria-controls={id}
      onMouseDown={event => {
        // Blurring the home input mid-tap can bring bottom navigation back over the button before mouseup.
        if (id === 'import-task-menu' && document.activeElement === inputRef.current) event.preventDefault()
      }}
      onClick={() => {
        setManual(!open)
        setDismissed(open)
        setActive(0)
        if (window.matchMedia('(pointer: fine)').matches) focus()
        else if (id === 'import-task-menu') inputRef.current?.blur()
      }} title="常用任务">
      <IconSlashCommand size={15} /><span className={id === 'composer-task-menu' ? undefined : 'home-composer__tool-label'}>命令</span>
    </button>,
    menu: open && (
      <ul ref={list} id={id} className="slash-menu" role="listbox" aria-label="常用任务">
        {matches.map((item, i) => (
          <li key={item.key} id={id + '-' + i} role="option" aria-selected={i === index}>
            <button type="button" className="slash-menu__item" data-active={i === index || undefined}
              onPointerMove={() => setActive(i)} onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
              <span className="slash-menu__key mono-sm"><CommandIcon name={item.icon} size={14} />/{item.key}</span>
              <span className="slash-menu__hint">{item.hint}</span>
            </button>
          </li>
        ))}
      </ul>
    ),
    token: selected && <SelectedCommand key={selected.key} command={selected} onRemove={() => choose(null)} />,
  }
}
