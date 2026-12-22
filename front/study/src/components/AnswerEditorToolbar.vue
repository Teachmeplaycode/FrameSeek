<script lang="ts">
export type EditorFormatCommand =
  | 'bold'
  | 'italic'
  | 'inlineCode'
  | 'codeBlock'
  | 'heading'
  | 'quote'
  | 'orderedList'
  | 'bulletList'
  | 'inlineMath'
  | 'blockMath'
  | 'table'
  | 'rule'
  | 'indent'
  | 'outdent'
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, useId, watch, type Component } from 'vue'
import {
  Bold, Check, ChevronDown, Code, Copy, Eraser, Eye, FileCode2, Heading3, ImagePlus, IndentDecrease, IndentIncrease, Italic, List, SquareTerminal,
  ListOrdered, Maximize2, Minimize2, Minus, PencilLine, PenLine, Plus, Quote, Redo2, RotateCcw, Sigma, SquareFunction,
  Table2, Undo2,
} from 'lucide-vue-next'

const props = defineProps<{
  title?: string
  requirement?: string
  hideTitle?: boolean
  disabled?: boolean
  readonly?: boolean
  compact?: boolean
  hasContent?: boolean
  canUndo?: boolean
  canRedo?: boolean
  canRestoreClear?: boolean
  showHistory?: boolean
  showFormat?: boolean
  showSymbols?: boolean
  symbolsOpen?: boolean
  showCalculator?: boolean
  showImage?: boolean
  hasImage?: boolean
  showPreview?: boolean
  previewMode?: boolean
  showExpand?: boolean
  expanded?: boolean
  showCopy?: boolean
  showClear?: boolean
  copied?: boolean
}>()

const emit = defineEmits<{
  command: [command: EditorFormatCommand]
  undo: []
  redo: []
  toggleSymbols: []
  insertCode: []
  insertImage: []
  togglePreview: []
  toggleExpand: []
  copy: []
  clear: []
  restoreClear: []
}>()

defineSlots<{
  /** Plain buttons; they pick up the toolbar's button style. */
  'math-tools'?: (scope: { disabled: boolean }) => unknown
  extra?: () => unknown
}>()

type Tool = { command: EditorFormatCommand; name: string; icon: Component; hint?: string }

const INLINE_TOOLS: Tool[] = [
  { command: 'bold', name: '加粗', icon: Bold },
  { command: 'italic', name: '斜体', icon: Italic },
]
const LIST_TOOLS: Tool[] = [
  { command: 'orderedList', name: '有序分点', icon: ListOrdered },
  { command: 'bulletList', name: '无序要点', icon: List },
]
const MORE_TOOLS: Tool[][] = [
  [
    { command: 'heading', name: '三级小标题', icon: Heading3, hint: '###' },
    { command: 'quote', name: '引用块', icon: Quote, hint: '>' },
    { command: 'inlineCode', name: '行内代码', icon: Code, hint: '`x`' },
    { command: 'codeBlock', name: '代码块', icon: FileCode2, hint: '```' },
    { command: 'blockMath', name: '块级公式', icon: SquareFunction, hint: '$$' },
    { command: 'table', name: '插入表格', icon: Table2 },
    { command: 'rule', name: '分隔线', icon: Minus, hint: '---' },
  ],
  [
    { command: 'indent', name: '增加缩进', icon: IndentIncrease },
    { command: 'outdent', name: '减少缩进', icon: IndentDecrease },
  ],
]
const COPIED_MS = 1500

const bar = ref<HTMLElement>()
const menu = ref<HTMLElement>()
const moreButton = ref<HTMLButtonElement>()
const menuId = useId()
const moreMenuOpen = ref(false)
const copiedVisible = ref(false)

const editable = computed(() => !props.readonly)
// Formatting acts on the editor's selection, which does not exist while the preview is showing.
const formatLocked = computed(() => Boolean(props.disabled || props.previewMode))
const formatTools = computed(() => (props.compact ? LIST_TOOLS : [...INLINE_TOOLS, ...LIST_TOOLS]))
const hasMoreMenu = computed(() => Boolean(editable.value && props.showFormat && !props.compact))
// Compact bars drop these two, unless that would leave no way back.
const previewVisible = computed(() => Boolean(props.showPreview && (!props.compact || props.previewMode)))
const expandVisible = computed(() => Boolean(props.showExpand && (!props.compact || props.expanded)))
const restoreVisible = computed(() => Boolean(props.canRestoreClear && !props.hasContent))

// ---------- Copied state ----------

let copiedTimer: ReturnType<typeof setTimeout> | undefined
function flashCopied() {
  clearTimeout(copiedTimer)
  copiedVisible.value = Boolean(props.copied)
  if (props.copied) copiedTimer = setTimeout(() => { copiedVisible.value = false }, COPIED_MS)
}
// The host reports whether copying worked; a repeat click restarts the notice even if it never reset the flag.
watch(() => props.copied, flashCopied, { immediate: true })
function copy() {
  emit('copy')
  if (props.copied) flashCopied()
}

// ---------- Toolbar keyboard navigation (one Tab stop, arrows inside) ----------

let tabStop: HTMLButtonElement | undefined
const barButtons = () => [...(bar.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]

function syncTabStops() {
  const buttons = barButtons()
  if (!tabStop || !buttons.includes(tabStop)) tabStop = buttons[0]
  for (const button of buttons) button.tabIndex = button === tabStop ? 0 : -1
}

function onBarFocus(event: FocusEvent) {
  const button = (event.target as Element).closest('button')
  if (!button || button === tabStop) return
  tabStop = button
  syncTabStops()
}

function nextIndex(key: string, index: number, count: number, back: string, forward: string) {
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key === forward) return (index + 1) % count
  if (key === back) return index < 0 ? count - 1 : (index - 1 + count) % count
  return -1
}

function onBarKeydown(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  const button = (event.target as Element).closest('button')
  if (!button) return
  if (button === moreButton.value && event.key === 'ArrowDown') {
    event.preventDefault()
    void openMenu(true)
    return
  }
  const buttons = barButtons()
  const next = buttons[nextIndex(event.key, buttons.indexOf(button), buttons.length, 'ArrowLeft', 'ArrowRight')]
  if (!next) return
  event.preventDefault()
  next.focus()
}

// A press anywhere on the bar, including on a disabled button, keeps the editor's focus and selection.
function keepEditorFocus(event: MouseEvent) {
  if (!(event.target as Element).closest('input, select, textarea')) event.preventDefault()
}

// ---------- More menu ----------

const menuItems = () => [...(menu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])]

function placeMenu() {
  const el = menu.value
  const anchor = moreButton.value?.getBoundingClientRect()
  if (!el || !anchor) return
  const gap = 4
  const edge = 8
  el.style.maxHeight = ''
  const below = window.innerHeight - anchor.bottom - gap - edge
  const above = anchor.top - gap - edge
  const up = el.offsetHeight > below && above > below
  const height = Math.min(el.offsetHeight, Math.max(up ? above : below, 120))
  el.style.maxHeight = `${height}px`
  el.style.top = `${up ? anchor.top - gap - height : anchor.bottom + gap}px`
  el.style.left = `${Math.max(edge, Math.min(anchor.left, window.innerWidth - el.offsetWidth - edge))}px`
}

function onViewportMove(event: Event) {
  // Scrolling inside the menu itself moves nothing.
  if (event.target !== menu.value) placeMenu()
}

async function openMenu(focusFirst = false) {
  if (formatLocked.value) return
  moreMenuOpen.value = true
  await nextTick()
  const el = menu.value
  if (!el) return
  // The editors clip their overflow, so the menu goes to the browser's top layer.
  if (!el.hasAttribute('popover')) {
    el.setAttribute('popover', 'manual')
    el.showPopover?.()
  }
  placeMenu()
  if (focusFirst) menuItems()[0]?.focus({ preventScroll: true })
}

function closeMenu(returnFocus = false) {
  if (!moreMenuOpen.value) return
  // Pointer users still have the caret in the editor; only move focus that would vanish with the menu.
  if (returnFocus && menu.value?.contains(document.activeElement)) moreButton.value?.focus({ preventScroll: true })
  moreMenuOpen.value = false
}

function toggleMenu(event: MouseEvent) {
  if (moreMenuOpen.value) closeMenu()
  // Keyboard activation reports no click count.
  else void openMenu(event.detail === 0)
}

function runFromMenu(command: EditorFormatCommand) {
  closeMenu(true)
  emit('command', command)
}

function onMenuKeydown(event: KeyboardEvent) {
  if (event.key === 'Tab') {
    closeMenu(true)
    return
  }
  const items = menuItems()
  const index = items.indexOf(document.activeElement as HTMLButtonElement)
  const next = items[nextIndex(event.key, index, items.length, 'ArrowUp', 'ArrowDown')]
  if (!next) return
  event.preventDefault()
  next.focus()
}

function onOutsidePointer(event: Event) {
  const target = event.target as Node
  if (!menu.value?.contains(target) && !moreButton.value?.contains(target)) closeMenu()
}

// Captured so that Escape closes only the menu, not an enlarged editor around it.
function onEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  closeMenu(true)
}

function listen(on: boolean) {
  const method = on ? 'addEventListener' : 'removeEventListener'
  document[method]('pointerdown', onOutsidePointer, true)
  document[method]('keydown', onEscape as EventListener, true)
  window[method]('scroll', onViewportMove, true)
  window[method]('resize', onViewportMove)
}

watch(moreMenuOpen, listen)
watch(() => hasMoreMenu.value && !formatLocked.value, (available) => { if (!available) closeMenu() })

onMounted(syncTabStops)
onUpdated(syncTabStops)
onBeforeUnmount(() => {
  clearTimeout(copiedTimer)
  listen(false)
})
</script>

<template>
  <div class="ae-toolbar" :class="{ 'ae-toolbar--compact': compact }">
    <div class="ae-toolbar__bar">
      <div v-if="(title && !hideTitle) || requirement" class="ae-toolbar__heading">
        <span v-if="title && !hideTitle" class="ae-toolbar__title">
          <PenLine :size="14" aria-hidden="true" />
          {{ title }}
        </span>
        <span v-if="requirement" class="ae-toolbar__requirement">题干要求：{{ requirement }}</span>
      </div>

      <div
        ref="bar"
        class="ae-toolbar__tools"
        role="toolbar"
        :aria-label="title ? `${title}：编辑工具` : '编辑工具'"
        @mousedown="keepEditorFocus"
        @focusin="onBarFocus"
        @keydown="onBarKeydown"
      >
        <div v-if="editable" class="ae-toolbar__edit">
          <div v-if="showHistory" class="ae-toolbar__group" role="group" aria-label="编辑历史">
            <button
              type="button"
              class="ae-btn"
              aria-label="撤销"
              title="撤销（⌘Z / Ctrl+Z）"
              :disabled="!canUndo || disabled"
              @mousedown.prevent
              @click="emit('undo')"
            >
              <Undo2 :size="15" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="ae-btn"
              aria-label="重做"
              title="重做（⌘⇧Z / Ctrl+Y）"
              :disabled="!canRedo || disabled"
              @mousedown.prevent
              @click="emit('redo')"
            >
              <Redo2 :size="15" aria-hidden="true" />
            </button>
          </div>

          <template v-if="showFormat">
            <span class="ae-toolbar__sep" aria-hidden="true" />
            <div class="ae-toolbar__group" role="group" aria-label="格式与结构">
              <button
                v-for="tool in formatTools"
                :key="tool.command"
                type="button"
                class="ae-btn"
                :aria-label="tool.name"
                :title="tool.name"
                :disabled="formatLocked"
                @mousedown.prevent
                @click="emit('command', tool.command)"
              >
                <component :is="tool.icon" :size="15" aria-hidden="true" />
              </button>
              <button
                v-if="showSymbols && !compact"
                type="button"
                class="ae-btn"
                aria-label="行内公式"
                title="行内公式（$…$）"
                :disabled="formatLocked"
                @mousedown.prevent
                @click="emit('command', 'inlineMath')"
              >
                <span class="ae-toolbar__tex" aria-hidden="true">$<i>x</i>$</span>
              </button>
              <button
                v-if="hasMoreMenu"
                ref="moreButton"
                type="button"
                class="ae-btn ae-btn--text"
                aria-label="更多插入"
                title="更多插入：小标题、引用、代码、表格…"
                aria-haspopup="menu"
                :aria-expanded="moreMenuOpen"
                :aria-controls="moreMenuOpen ? menuId : undefined"
                :disabled="formatLocked"
                @mousedown.prevent
                @click="toggleMenu"
              >
                <Plus :size="15" aria-hidden="true" />
                <span class="ae-btn__label">插入</span>
                <ChevronDown :size="12" class="ae-toolbar__chevron" aria-hidden="true" />
              </button>
            </div>
          </template>

          <template v-if="$slots['math-tools']">
            <span class="ae-toolbar__sep" aria-hidden="true" />
            <div class="ae-toolbar__group ae-toolbar__group--math" role="group" aria-label="公式工具">
              <slot name="math-tools" :disabled="formatLocked" />
            </div>
          </template>

          <template v-if="showSymbols">
            <span class="ae-toolbar__sep" aria-hidden="true" />
            <div class="ae-toolbar__group">
              <button
                type="button"
                class="ae-btn ae-btn--text"
                aria-label="常用符号与公式"
                :title="symbolsOpen ? '收起符号与公式面板' : '展开符号与公式面板'"
                :aria-expanded="Boolean(symbolsOpen)"
                :disabled="formatLocked"
                @mousedown.prevent
                @click="emit('toggleSymbols')"
              >
                <Sigma :size="14" aria-hidden="true" />
                <span class="ae-btn__label">符号</span>
              </button>
            </div>
          </template>
        </div>

        <div class="ae-toolbar__utilities">
          <slot name="extra" />
          <button v-if="editable && showCalculator" class="ae-btn ae-btn--text ae-btn--calc" type="button"
            aria-label="插入代码块" title="在光标处插入可运行的代码块" :disabled="formatLocked"
            @mousedown.prevent @click="emit('insertCode')">
            <SquareTerminal :size="15" aria-hidden="true" />代码块
          </button>
          <button v-if="editable && showImage" class="ae-btn" type="button"
            :aria-label="hasImage ? '更换作答图片' : '插入图片'" :title="hasImage ? '更换作答图片' : '在光标处插入图片，也可粘贴或拖入'"
            :disabled="formatLocked" @mousedown.prevent @click="emit('insertImage')">
            <ImagePlus :size="15" aria-hidden="true" />
          </button>
          <button
            v-if="previewVisible"
            type="button"
            class="ae-btn ae-btn--text"
            :aria-label="previewMode ? '返回编辑' : '预览效果'"
            :title="previewMode ? '返回编辑' : '预览公式与排版效果'"
            :aria-pressed="Boolean(previewMode)"
            @mousedown.prevent
            @click="emit('togglePreview')"
          >
            <component :is="previewMode ? PencilLine : Eye" :size="15" aria-hidden="true" />
            <span class="ae-btn__label">{{ previewMode ? '返回编辑' : '预览效果' }}</span>
          </button>
          <button
            v-if="expandVisible"
            type="button"
            class="ae-btn"
            :aria-label="expanded ? '退出放大' : '专注放大'"
            :title="expanded ? '退出放大' : '专注放大'"
            :aria-pressed="Boolean(expanded)"
            @mousedown.prevent
            @click="emit('toggleExpand')"
          >
            <component :is="expanded ? Minimize2 : Maximize2" :size="14" aria-hidden="true" />
          </button>
          <button
            v-if="showCopy && hasContent"
            type="button"
            class="ae-btn"
            :class="{ 'ae-btn--done': copiedVisible }"
            :aria-label="copiedVisible ? '已复制' : '复制内容'"
            :title="copiedVisible ? '已复制' : '复制全部内容'"
            @mousedown.prevent
            @click="copy"
          >
            <component :is="copiedVisible ? Check : Copy" :size="14" aria-hidden="true" />
          </button>
          <template v-if="showClear && editable">
            <button
              v-if="restoreVisible"
              type="button"
              class="ae-btn ae-btn--text ae-btn--restore"
              aria-label="撤销清空"
              title="恢复刚才清空的内容"
              :disabled="disabled"
              @mousedown.prevent
              @click="emit('restoreClear')"
            >
              <RotateCcw :size="13" aria-hidden="true" />
              <span>撤销清空</span>
            </button>
            <button
              v-else
              type="button"
              class="ae-btn"
              aria-label="清空内容"
              title="清空当前内容（可撤销）"
              :disabled="!hasContent || disabled"
              @mousedown.prevent
              @click="emit('clear')"
            >
              <Eraser :size="14" aria-hidden="true" />
            </button>
          </template>
        </div>
      </div>
    </div>

    <span class="ae-toolbar__live" role="status">{{ copiedVisible ? '已复制' : '' }}</span>

    <div
      v-if="moreMenuOpen"
      :id="menuId"
      ref="menu"
      class="ae-menu"
      role="menu"
      aria-label="更多插入"
      @mousedown.prevent
      @keydown="onMenuKeydown"
    >
      <div v-for="(group, index) in MORE_TOOLS" :key="index" class="ae-menu__group" role="group">
        <button v-if="index === 0 && showImage" type="button" class="ae-menu__item" role="menuitem" tabindex="-1"
          @mousedown.prevent @click="closeMenu(true); emit('insertImage')">
          <ImagePlus :size="15" aria-hidden="true" /><span>{{ hasImage ? '更换作答图片' : '插入图片' }}</span>
        </button>
        <button
          v-for="tool in group"
          :key="tool.command"
          type="button"
          class="ae-menu__item"
          role="menuitem"
          tabindex="-1"
          :aria-label="tool.name"
          @mousedown.prevent
          @click="runFromMenu(tool.command)"
        >
          <component :is="tool.icon" :size="15" aria-hidden="true" />
          <span>{{ tool.name }}</span>
          <kbd v-if="tool.hint" class="ae-menu__hint" aria-hidden="true">{{ tool.command === 'codeBlock' && showCalculator ? '可运行' : tool.hint }}</kbd>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ae-toolbar {
  --ae-size: 28px;
  --ae-accent: var(--study-accent, var(--ink));
  --ae-accent-ink: var(--study-accent-ink, var(--paper));
  --ae-edge: var(--study-control-edge, var(--ae-accent));
  --ae-hover: var(--study-hover, var(--blue-wash));
  position: relative;
  min-width: 0;
  container: ae-toolbar / inline-size;
  border-bottom: 1px solid var(--line);
  background: var(--soft);
  color: var(--ink);
}

.ae-toolbar__bar,
.ae-toolbar__tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
  min-width: 0;
}

.ae-toolbar__bar {
  padding: 6px 10px 6px 14px;
}

.ae-toolbar--compact .ae-toolbar__bar {
  padding: 4px 8px 4px 12px;
}

.ae-toolbar__tools {
  flex: 1 1 auto;
}

/* Without a title the first button lines up with the text below it. */
.ae-toolbar__tools:first-child {
  margin-left: -6px;
}

.ae-toolbar__heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-width: 0;
}

.ae-toolbar__title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 600;
}

.ae-toolbar__title svg {
  flex: none;
}

.ae-toolbar__requirement {
  padding: 1px 8px;
  border-radius: 10px;
  background: var(--blue-wash);
  color: var(--ink-soft);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.ae-toolbar__edit,
.ae-toolbar__group,
.ae-toolbar__utilities {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  min-width: 0;
}

.ae-toolbar__edit {
  gap: 2px 6px;
}

.ae-toolbar__utilities {
  margin-left: auto;
  justify-content: flex-end;
}

.ae-toolbar__sep {
  flex: none;
  width: 1px;
  height: 16px;
  background: var(--line-strong);
}

.ae-toolbar__sep:first-child {
  display: none;
}

.ae-btn,
.ae-toolbar__group--math :slotted(button) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: var(--ae-size);
  height: var(--ae-size);
  min-height: 0;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease, transform 140ms var(--study-ease);
}

@media (prefers-reduced-motion: no-preference) {
  .ae-btn:enabled:active,
  .ae-toolbar__group--math :slotted(button:enabled:active) {
    transform: scale(.94);
  }
}

.ae-toolbar__group--math :slotted(button) {
  color: var(--ink);
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 15px;
}

.ae-btn svg {
  flex: none;
}

.ae-btn--text {
  padding: 0 8px;
}

.ae-btn:hover,
.ae-toolbar__group--math :slotted(button:hover) {
  background: var(--ae-hover);
  color: var(--ink);
}

.ae-btn:focus-visible,
.ae-menu__item:focus-visible,
.ae-toolbar__group--math :slotted(button:focus-visible) {
  outline: 2px solid var(--ae-edge);
  outline-offset: -2px;
  color: var(--ink);
}

/* A disabled button swallows the press and the browser then blurs the editor; let the bar handle it. */
.ae-btn:disabled,
.ae-toolbar__group--math :slotted(button:disabled) {
  opacity: 0.38;
  pointer-events: none;
}

.ae-btn[aria-expanded='true'],
.ae-btn[aria-pressed='true'] {
  border-color: var(--ae-edge);
  background: var(--ae-accent);
  color: var(--ae-accent-ink);
}

.ae-btn[aria-expanded='true']:focus-visible,
.ae-btn[aria-pressed='true']:focus-visible {
  outline-color: var(--ae-accent-ink);
  outline-offset: -4px;
}

.ae-btn--done,
.ae-btn--done:hover {
  color: var(--mint, var(--ink));
}

.ae-btn--done svg {
  animation: study-pop 220ms var(--study-ease);
}

.ae-btn--restore {
  border-color: var(--line-strong);
  color: var(--ink);
}

.ae-toolbar__chevron {
  margin-left: -2px;
  opacity: 0.7;
}

.ae-toolbar__tex {
  font: 500 13px/1 Georgia, 'Times New Roman', serif;
}

.ae-toolbar__live {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

@keyframes menu-in {
  from { opacity: 0; transform: translateY(-4px) scale(.98); }
}

/* position, inset and margin also undo the browser's default popover centring. */
.ae-menu {
  animation: menu-in 150ms var(--study-ease);
  transform-origin: top left;
  position: fixed;
  z-index: 60;
  inset: auto;
  width: 212px;
  margin: 0;
  padding: 4px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--line-strong);
  border-radius: 10px;
  background: var(--panel-solid);
  box-shadow: var(--shadow-lg);
  color: var(--ink);
}

.ae-menu__group + .ae-menu__group {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--line);
}

.ae-menu__item {
  display: flex;
  width: 100%;
  min-height: 32px;
  align-items: center;
  gap: 10px;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ink);
  font-size: 13px;
  line-height: 1.3;
  text-align: left;
}

.ae-menu__item svg {
  flex: none;
  color: var(--muted);
}

.ae-menu__item:hover,
.ae-menu__item:focus-visible {
  background: var(--ae-hover);
}

.ae-menu__hint {
  display: inline;
  min-width: 0;
  height: auto;
  margin: 0 0 0 auto;
  padding: 0;
  border: 0;
  background: none;
  color: var(--faint);
  font: 500 11.5px/1 var(--mono, monospace);
}

/* No room for one row: the title shares the first with the utilities, the editing tools take the second.
   Compact bars are short enough to wrap on their own. */
@container ae-toolbar (max-width: 620px) {
  .ae-toolbar:not(.ae-toolbar--compact) .ae-toolbar__heading {
    flex: 1 1 120px;
  }

  .ae-toolbar:not(.ae-toolbar--compact) .ae-toolbar__heading + .ae-toolbar__tools {
    display: contents;
  }

  .ae-toolbar:not(.ae-toolbar--compact) .ae-toolbar__heading + .ae-toolbar__tools .ae-toolbar__edit {
    flex: 1 0 100%;
    order: 1;
    margin-left: -6px;
  }
}

@container ae-toolbar (min-width: 621px) and (max-width: 790px) {
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-btn { padding-inline: 4px; }
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-toolbar__edit { gap: 2px; }
}
@container ae-toolbar (max-width: 560px) {
  .ae-btn__label {
    display: none;
  }

  .ae-btn--text:not(.ae-btn--restore) {
    padding: 0 6px;
  }

  .ae-toolbar__edit {
    gap: 2px 4px;
  }
}

/* Paired fields already have a heading. Keep code and image actions on the
   same line as formatting where a pointer-sized toolbar fits. */
@container ae-toolbar (min-width: 480px) and (max-width: 660px) {
  .ae-toolbar__tools:first-child:has(.ae-btn--calc) { column-gap: 6px; }
  .ae-toolbar__tools:first-child:has(.ae-btn--calc) .ae-toolbar__edit { gap: 2px; }
  .ae-toolbar__tools:first-child:has(.ae-btn--calc) .ae-btn { padding-inline: 4px; }
  .ae-toolbar__tools:first-child:has(.ae-btn--calc) .ae-toolbar__utilities .ae-btn__label { display: none; }
}
@container ae-toolbar (max-width: 460px) {
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-toolbar__heading { display: none; }
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-toolbar__utilities { gap: 2px; margin-inline: 0; flex: 1 0 100%; }
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-btn--calc { margin-right: auto; }
}

/* Phone width: let single buttons wrap instead of whole groups, and drop what could dangle at a line end. */
@container ae-toolbar (max-width: 400px) {
  .ae-toolbar__bar {
    padding-inline: 12px 4px;
    column-gap: 4px;
  }
  .ae-toolbar:not(.ae-toolbar--compact) .ae-toolbar__heading {
    flex: 0 1 auto;
  }

  .ae-toolbar__edit {
    gap: 2px 0;
  }

  .ae-toolbar__edit .ae-toolbar__group {
    display: contents;
  }

  .ae-toolbar__edit .ae-btn,
  .ae-toolbar__group--math :slotted(button) {
    min-width: 34px;
    padding: 0 2px;
  }

  .ae-toolbar__sep,
  .ae-toolbar__chevron {
    display: none;
  }
}

/* Fit the available tools into a single editing row on narrow phones.
   Keep their full touch height and share the width among visible actions. */
@container ae-toolbar (max-width: 322px) {
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-toolbar__edit {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
    flex: 1 0 100%;
  }
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-toolbar__edit .ae-btn,
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-toolbar__group--math :slotted(button) {
    min-width: 0;
    padding-inline: 1px;
  }
  .ae-toolbar__bar:has(.ae-btn--calc) .ae-toolbar__utilities .ae-btn:not(.ae-btn--calc) {
    min-width: min(34px, 11cqi);
    padding-inline: 3px;
  }
}

@media (max-width: 640px) {
  .ae-toolbar {
    --ae-size: 34px;
  }
}

@media (pointer: coarse) {
  .ae-toolbar {
    --ae-size: 38px;
  }

  .ae-menu__item {
    min-height: 40px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ae-btn,
  .ae-toolbar__group--math :slotted(button) {
    transition: none;
  }
}
</style>
