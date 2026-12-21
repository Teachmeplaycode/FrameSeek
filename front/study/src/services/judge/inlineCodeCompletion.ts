import { recallApiUrl } from '../recallApi'
import { publicStudyMode } from '../studyIdentity'
import { Prec, StateEffect, StateField, Transaction } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap } from '@codemirror/view'
import { completionStatus } from '@codemirror/autocomplete'
import type { CodeLanguage } from '../../types'

export type AssistStatus = { phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error'; message?: string }
type Suggestion = { position: number; text: string }

class GhostText extends WidgetType {
  readonly text: string

  constructor(text: string) {
    super()
    this.text = text
  }

  toDOM() {
    const ghost = document.createElement('span')
    ghost.className = 'code-ghost-text'
    ghost.textContent = this.text.replace(/^\n/, ' ↵ ')
    ghost.setAttribute('aria-hidden', 'true')
    return ghost
  }

  eq(other: GhostText) {
    return this.text === other.text
  }
}

const setSuggestion = StateEffect.define<Suggestion | null>()
const suggestionField = StateField.define<Suggestion | null>({
  create: () => null,
  update(current, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setSuggestion)) return effect.value
    }
    return transaction.docChanged || transaction.selection ? null : current
  },
  provide: (field) => EditorView.decorations.from(field, (suggestion) => suggestion
    ? Decoration.set(Decoration.widget({ widget: new GhostText(suggestion.text), side: 1 }).range(suggestion.position))
    : Decoration.none),
})

export function createInlineCodeCompletion(options: {
  enabled: () => boolean
  language: () => CodeLanguage
  problem: () => string
  onStatus: (status: AssistStatus) => void
}) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: AbortController | undefined
  let retryAfter = 0
  const enabled = () => !publicStudyMode() && options.enabled()

  function cancelPending() {
    clearTimeout(timer)
    timer = undefined
    active?.abort()
    active = undefined
  }

  function dismiss(view: EditorView) {
    const hadWork = Boolean(timer || active || view.state.field(suggestionField))
    cancelPending()
    if (view.state.field(suggestionField)) view.dispatch({ effects: setSuggestion.of(null) })
    options.onStatus({ phase: 'idle' })
    return hadWork
  }

  function accept(view: EditorView) {
    const suggestion = view.state.field(suggestionField)
    if (!suggestion || !enabled() || view.state.readOnly || view.composing) return false
    dismiss(view)
    view.dispatch({
      changes: { from: suggestion.position, insert: suggestion.text },
      selection: { anchor: suggestion.position + suggestion.text.length },
      annotations: Transaction.userEvent.of('input.complete'),
      scrollIntoView: true,
    })
    return true
  }

  async function request(view: EditorView) {
    if (!enabled() || view.state.readOnly || view.composing || !view.state.selection.main.empty) return false
    dismiss(view)
    const { doc, selection } = view.state
    const position = selection.main.head
    const controller = new AbortController()
    active = controller
    options.onStatus({ phase: 'loading' })
    try {
      const response = await fetch(recallApiUrl('/api/judge/complete'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          language: options.language(),
          problem: options.problem().slice(0, 1200),
          prefix: doc.sliceString(Math.max(0, position - 3600), position),
          suffix: doc.sliceString(position, Math.min(doc.length, position + 900)),
        }),
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || typeof data?.suggestion !== 'string') {
        throw new Error(typeof data?.detail === 'string' ? data.detail : '补全服务暂时不可用')
      }
      if (active !== controller || !enabled() || view.state.doc !== doc || !view.state.selection.eq(selection)) return false
      if (!data.suggestion) {
        options.onStatus({ phase: 'empty' })
        return false
      }
      view.dispatch({ effects: setSuggestion.of({ position, text: data.suggestion }) })
      options.onStatus({ phase: 'ready', message: data.suggestion })
      retryAfter = 0
      return true
    } catch (cause) {
      if (active === controller) {
        retryAfter = Date.now() + 6000
        options.onStatus({ phase: 'error', message: cause instanceof Error ? cause.message : '补全失败' })
      }
      return false
    } finally {
      if (active === controller) active = undefined
    }
  }

  const extension = [
    suggestionField,
    Prec.highest(keymap.of([
      { key: 'Tab', run: view => !completionStatus(view.state) && accept(view) },
      { key: 'Escape', run: view => !completionStatus(view.state) && dismiss(view) },
      { key: 'Ctrl-Shift-Space', run: (view) => {
        if (!enabled() || view.state.readOnly) return false
        void request(view)
        return true
      } },
    ])),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged && !update.selectionSet) return
      cancelPending()
      const mayRequest = enabled() && !update.state.readOnly && Date.now() >= retryAfter
      if (mayRequest) options.onStatus({ phase: 'idle' })
      const typed = update.transactions.some((transaction) =>
        (transaction.isUserEvent('input') || transaction.isUserEvent('delete')) && !transaction.isUserEvent('input.complete'),
      )
      const cursor = update.state.selection.main
      if (mayRequest && typed && cursor.empty && update.state.doc.sliceString(0, cursor.head).trim().length >= 3) {
        timer = setTimeout(() => { void request(update.view) }, 650)
      }
    }),
  ]
  return { extension, request, accept, dismiss, cancelPending }
}
