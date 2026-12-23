<script setup lang="ts" generic="T extends string | number">
import { computed, nextTick, ref, shallowRef, useId, watch } from 'vue'
import { Check, ChevronDown } from 'lucide-vue-next'

defineOptions({ inheritAttrs: false })
const props = defineProps<{
  label: string
  placeholder?: string
  disabled?: boolean
  compact?: boolean
  options: readonly { value: T; label: string }[]
}>()
const model = defineModel<T>({ required: true })
const id = useId()
const trigger = ref<HTMLButtonElement>()
const menu = ref<HTMLElement>()
const open = ref(false)
const portal = shallowRef<HTMLElement>()
const hasPopover = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function'
const active = ref(0)
const selected = computed(() => props.options.findIndex((option) => option.value === model.value))
const menuStyle = ref({ top: '0px', left: '0px', minWidth: '0px', maxHeight: '18rem' })
let prefix = ''
let lastTyped = 0

function positionMenu() {
  if (!trigger.value || !menu.value) return
  const anchor = trigger.value.getBoundingClientRect()
  if (anchor.bottom <= 0 || anchor.top >= window.innerHeight) {
    open.value = false
    return
  }
  const gutter = 8
  const gap = 5
  const below = window.innerHeight - anchor.bottom - gutter - gap
  const above = anchor.top - gutter - gap
  const height = Math.min(menu.value.scrollHeight + 2, 300)
  const flip = height > below && above > below
  const maxHeight = Math.max(0, Math.min(300, flip ? above : below))
  const width = Math.max(anchor.width, menu.value.offsetWidth)
  const left = Math.max(gutter, Math.min(anchor.right - width, document.documentElement.clientWidth - width - gutter))
  menuStyle.value = {
    top: (flip ? anchor.top - gap - Math.min(height, maxHeight) : anchor.bottom + gap) + 'px',
    left: left + 'px', minWidth: anchor.width + 'px', maxHeight: maxHeight + 'px',
  }
}

function outside(event: PointerEvent) {
  const node = event.target as Node
  if (!trigger.value?.contains(node) && !menu.value?.contains(node)) open.value = false
}

watch([open, () => props.disabled], async ([shown, disabled], _, onCleanup) => {
  prefix = ''
  if (!shown) return
  if (disabled) { open.value = false; return }
  const repositionOnScroll = (event: Event) => {
    if (event.target !== menu.value) positionMenu()
  }
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('scroll', repositionOnScroll, true)
  window.addEventListener('resize', positionMenu)
  onCleanup(() => {
    document.removeEventListener('pointerdown', outside, true)
    document.removeEventListener('scroll', repositionOnScroll, true)
    window.removeEventListener('resize', positionMenu)
  })
  await nextTick()
  if (!open.value) return
  menu.value?.showPopover?.()
  positionMenu()
  scrollActive()
})

function scrollActive() {
  void nextTick(() => menu.value?.children[active.value]?.scrollIntoView?.({ block: 'nearest' }))
}

function show() {
  if (props.disabled || !props.options.length) return
  const dialog = trigger.value?.closest<HTMLElement>('dialog, [role="dialog"]')
  portal.value = hasPopover || dialog?.tagName === 'DIALOG' ? dialog ?? document.body : document.body
  active.value = Math.max(0, selected.value)
  trigger.value?.focus({ preventScroll: true })
  open.value = true
}

function choose(index: number) {
  const item = props.options[index]
  if (item && !props.disabled) model.value = item.value
  open.value = false
}

function onKey(event: KeyboardEvent) {
  if (props.disabled || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return
  const last = props.options.length - 1
  if (event.key === 'Tab') { open.value = false; return }
  if (last < 0) return
  switch (event.key) {
    case 'Enter':
    case ' ':
      if (open.value) choose(active.value)
      else show()
      break
    case 'ArrowDown':
    case 'ArrowUp':
      if (!open.value) show()
      else active.value = Math.max(0, Math.min(last, active.value + (event.key === 'ArrowDown' ? 1 : -1)))
      scrollActive()
      break
    case 'Home':
    case 'End':
      if (!open.value) show()
      active.value = event.key === 'Home' ? 0 : last
      scrollActive()
      break
    case 'Escape':
      if (!open.value) return
      open.value = false
      break
    default: {
      if (event.key.length !== 1) return
      if (!open.value) show()
      const now = performance.now()
      prefix = (now - lastTyped < 650 ? prefix : '') + event.key.toLocaleLowerCase()
      lastTyped = now
      const match = props.options.findIndex((option) => option.label.toLocaleLowerCase().startsWith(prefix))
      if (match >= 0) { active.value = match; scrollActive() }
    }
  }
  event.preventDefault()
  event.stopPropagation()
}
</script>

<template>
  <button v-bind="$attrs" ref="trigger" type="button" role="combobox" class="study-filter" :class="{ 'study-filter--compact': compact }" aria-haspopup="listbox"
    :aria-label="label" :aria-controls="open ? id : undefined" :aria-expanded="open"
    :aria-activedescendant="open ? id + '-' + active : undefined" :disabled="disabled || !options.length"
    @click="open ? open = false : show()" @keydown="onKey" @blur="open = false">
    <slot /><span class="study-filter__text">{{ options[selected]?.label ?? placeholder ?? label }}</span>
    <ChevronDown class="study-filter__chevron" :size="14" aria-hidden="true" />
  </button>
  <Teleport v-if="open && portal" :to="portal">
    <ul :popover="hasPopover ? 'manual' : undefined" :id="id" ref="menu" role="listbox" :aria-label="label" class="study-filter-menu" :style="menuStyle">
      <li v-for="(option, index) in options" :id="id + '-' + index" :key="option.value" role="option"
        :aria-selected="option.value === model" :data-active="active === index || undefined"
        @pointermove="active = index" @mousedown.prevent @click="choose(index)">
        <span>{{ option.label }}</span><Check v-if="option.value === model" :size="15" aria-hidden="true" />
      </li>
    </ul>
  </Teleport>
</template>

<style scoped>
.study-filter {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 42px;
  min-width: 0;
  max-width: min(17rem, 100%);
  padding: 0 12px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel-solid);
  color: var(--ink-soft);
  font-size: 14px;
  font-weight: 550;
  line-height: 1;
  cursor: pointer;
  transition: color 150ms, background 150ms, border-color 150ms;
}
.study-filter--compact { height: 34px; gap: 6px; padding-inline: 9px; font-size: 13px; }
.study-filter__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.study-filter__chevron { flex: none; margin-inline-start: auto; transition: transform 150ms; }
.study-filter[aria-expanded='true'] .study-filter__chevron { transform: rotate(180deg); }
.study-filter[aria-expanded='true'], .study-filter:focus-visible {
  border-color: var(--study-control-edge, var(--ink));
  background: var(--study-accent, var(--ink));
  color: var(--study-accent-ink, var(--paper));
}
@media (hover: hover) {
  .study-filter:not(:disabled):hover { border-color: var(--study-control-edge, var(--ink)); background: var(--study-accent, var(--ink)); color: var(--study-accent-ink, var(--paper)); }
}
.study-filter-menu {
  position: fixed;
  inset: auto;
  z-index: 100;
  width: max-content;
  max-width: min(22rem, calc(100vw - 16px));
  overflow: auto;
  overscroll-behavior: contain;
  margin: 0;
  padding: 5px;
  list-style: none;
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  background: var(--panel-solid);
  color: var(--ink);
  box-shadow: 0 12px 32px -12px rgb(0 0 0 / 28%);
  animation: filter-in 120ms ease-out;
}
.study-filter-menu li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 7px;
  overflow-wrap: anywhere;
  font-size: 14px;
  line-height: 1.45;
  cursor: pointer;
}
.study-filter-menu li > svg { flex: none; }
.study-filter-menu li[aria-selected='true'] { font-weight: 650; }
.study-filter-menu li[data-active] { color: var(--study-accent-ink, var(--paper)); background: var(--study-accent, var(--ink)); }
@keyframes filter-in { from { opacity: 0; transform: translateY(2px); } }
</style>
