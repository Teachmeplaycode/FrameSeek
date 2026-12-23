<script lang="ts">
export interface MathSymbolItem {
  id: string
  name: string
  symbol: string
  latexInput: string
  textBefore: string
  textAfter?: string
  keywords?: string[]
}

export interface MathSymbolGroup {
  id: string
  label: string
  items: MathSymbolItem[]
}
</script>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { Search, X } from 'lucide-vue-next'
import LiquidPill from './LiquidPill.vue'

const props = withDefaults(defineProps<{
  groups: MathSymbolGroup[]
  disabled?: boolean
  searchable?: boolean
  activeGroupId?: string
}>(), {
  searchable: true,
  activeGroupId: '',
})

const emit = defineEmits<{
  select: [item: MathSymbolItem]
  close: []
}>()

const id = useId()
const query = ref('')
const pickedGroupId = ref(props.activeGroupId)
watch(() => props.activeGroupId, (next) => { pickedGroupId.value = next })

const activeGroup = computed(() => props.groups.find((group) => group.id === pickedGroupId.value) ?? props.groups[0])
const needle = computed(() => query.value.trim().toLowerCase())
const searching = computed(() => props.searchable && needle.value.length > 0)

/** Lower is better; -1 means no match. */
function rank(item: MathSymbolItem, group: MathSymbolGroup, term: string) {
  const words = [item.name, item.symbol, ...(item.keywords ?? [])].map((word) => word.toLowerCase())
  if (words.includes(term)) return 0
  if (words.some((word) => word.startsWith(term))) return 1
  if (words.some((word) => word.includes(term))) return 2
  // Compare command names only, so that “a” does not match every \frac.
  const commands = item.latexInput.toLowerCase().match(/\\[a-z]+/g) ?? []
  if (commands.some((command) => command.startsWith(term.startsWith('\\') ? term : `\\${term}`))) return 3
  return group.label.toLowerCase().startsWith(term) ? 4 : -1
}

const visibleItems = computed<MathSymbolItem[]>(() => {
  if (!searching.value) return activeGroup.value?.items ?? []
  const seen = new Set<string>()
  return props.groups
    .flatMap((group) => group.items.map((item) => ({ item, score: rank(item, group, needle.value) })))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score)
    .filter(({ item }) => {
      // The same symbol may sit in a “common” group and in its own.
      const key = `${item.name}\n${item.symbol}`
      return !seen.has(key) && seen.add(key)
    })
    .map((entry) => entry.item)
})

function select(item: MathSymbolItem) {
  if (!props.disabled) emit('select', item)
}

function showGroup(groupId: string) {
  query.value = ''
  pickedGroupId.value = groupId
}

function onTabKeydown(event: KeyboardEvent) {
  const count = props.groups.length
  const index = props.groups.findIndex((group) => group.id === activeGroup.value?.id)
  const next = event.key === 'ArrowRight' ? (index + 1) % count
    : event.key === 'ArrowLeft' ? (index - 1 + count) % count
      : event.key === 'Home' ? 0
        : event.key === 'End' ? count - 1 : -1
  const group = props.groups[next]
  if (!group) return
  event.preventDefault()
  showGroup(group.id)
  ;(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
}

function onSearchEnter(event: KeyboardEvent) {
  // Enter also confirms a candidate while a Chinese input method is composing.
  if (event.isComposing) return
  event.preventDefault()
  const first = visibleItems.value[0]
  if (searching.value && first) select(first)
}

function onEscape(event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  if (event.target instanceof HTMLInputElement && query.value) query.value = ''
  else emit('close')
}
</script>

<template>
  <section class="math-palette" aria-label="符号与公式面板" @keydown.esc="onEscape">
    <div class="math-palette__head">
      <div class="math-palette__tabs" role="tablist" aria-label="符号分类" @keydown="onTabKeydown">
        <LiquidPill :watch="searching ? '' : activeGroup?.id" radius="999px" :blur="3.8" />
        <button
          v-for="group in groups"
          :id="`${id}-${group.id}`"
          :key="group.id"
          type="button"
          role="tab"
          class="math-palette__tab"
          :aria-selected="!searching && activeGroup?.id === group.id"
          :aria-controls="`${id}-panel`"
          :tabindex="activeGroup?.id === group.id ? 0 : -1"
          @mousedown.prevent
          @click="showGroup(group.id)"
        >
          {{ group.label }}
        </button>
      </div>
      <label v-if="searchable" class="math-palette__search">
        <Search :size="13" aria-hidden="true" />
        <input
          v-model="query"
          class="math-palette__input"
          type="text"
          role="searchbox"
          aria-label="搜索符号"
          placeholder="搜索，如 积分、alpha"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          @keydown.enter="onSearchEnter"
        >
      </label>
      <button
        type="button"
        class="math-palette__close"
        aria-label="关闭符号面板"
        title="关闭符号面板"
        @mousedown.prevent
        @click="emit('close')"
      >
        <X :size="15" aria-hidden="true" />
      </button>
    </div>

    <div
      :id="`${id}-panel`"
      class="math-palette__panel"
      role="tabpanel"
      :aria-label="searching ? '搜索结果' : undefined"
      :aria-labelledby="!searching && activeGroup ? `${id}-${activeGroup.id}` : undefined"
    >
      <div v-if="visibleItems.length" class="math-palette__grid" :class="{ 'math-palette__grid--named': searching }">
        <button
          v-for="item in visibleItems"
          :key="`${item.id}:${item.name}`"
          type="button"
          class="math-palette__item"
          :aria-label="'插入' + item.name"
          :title="item.name"
          :disabled="disabled"
          @mousedown.prevent
          @click="select(item)"
        >
          <span v-if="item.symbol === 'fraction'" class="math-palette__fraction" aria-hidden="true"><i>a</i><i>b</i></span>
          <span v-else class="math-palette__symbol" aria-hidden="true">{{ item.symbol }}</span>
          <small v-if="searching" class="math-palette__name" aria-hidden="true">{{ item.name }}</small>
        </button>
      </div>
      <p v-else-if="searching" class="math-palette__empty">未找到匹配符号，换个名称试试</p>
    </div>
    <span class="math-palette__live" role="status">{{
      !searching ? '' : visibleItems.length ? `找到 ${visibleItems.length} 个符号` : '未找到匹配符号'
    }}</span>
  </section>
</template>

<style scoped>
@keyframes palette-in {
  from { opacity: 0; transform: translateY(-4px); }
}

.math-palette {
  animation: palette-in 180ms var(--study-ease);
  --mp-size: 34px;
  --mp-accent: var(--study-accent, var(--ink));
  --mp-edge: var(--study-control-edge, var(--mp-accent));
  --mp-hover: var(--study-hover, var(--blue-wash));
  position: relative;
  min-width: 0;
  container: math-palette / inline-size;
  border-bottom: 1px solid var(--line);
  background: var(--panel-solid);
  color: var(--ink);
}

.math-palette__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  padding: 8px 10px 0 12px;
}

.math-palette__tabs {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  gap: 2px;
  min-width: 0;
}

.math-palette__tabs > :deep(.study-liquid) {
  --study-liquid-bg: var(--mp-accent);
  --study-liquid-radius: 999px;
}

.math-palette__tab,
.math-palette__close {
  position: relative;
  z-index: 1;
  height: 28px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  transition: background-color 140ms ease, color 160ms ease, transform 150ms cubic-bezier(0.22, 1.2, 0.36, 1);
}

.math-palette__tab:active {
  transform: scale(0.95);
}

.math-palette__tab {
  padding: 0 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.math-palette__tab[aria-selected='true'] {
  border-color: var(--mp-edge);
  background: var(--mp-accent);
  color: var(--study-accent-ink, var(--paper));
}

.math-palette__tabs:has(> .study-liquid) .math-palette__tab[aria-selected='true'] {
  border-color: transparent;
  background: transparent;
}

.math-palette__close {
  display: grid;
  flex: none;
  width: 28px;
  padding: 0;
  place-items: center;
  border-radius: 6px;
}

.math-palette__tab:not([aria-selected='true']):hover,
.math-palette__close:hover {
  background: var(--mp-hover);
  color: var(--ink);
}

.math-palette__search {
  display: flex;
  flex: 0 1 180px;
  align-items: center;
  gap: 6px;
  min-width: 120px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--line-strong);
  border-radius: 7px;
  background: var(--panel-solid);
  color: var(--muted);
}

.math-palette__search:focus-within {
  border-color: var(--mp-edge);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--mp-edge) 18%, transparent);
}

.math-palette__search svg {
  flex: none;
}

/* Outranks the app-wide input styling; the frame belongs to the label. */
.math-palette .math-palette__search .math-palette__input {
  flex: 1;
  width: 100%;
  min-width: 0;
  height: 100%;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  outline: none;
  background: transparent;
  box-shadow: none;
  color: var(--ink);
  font-size: 12.5px;
}

.math-palette__panel {
  max-height: 196px;
  padding: 8px 12px 10px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.math-palette__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(48px, 1fr));
  gap: 4px;
}

.math-palette__grid--named {
  --mp-size: 48px;
  grid-template-columns: repeat(auto-fill, minmax(84px, 1fr));
}

.math-palette__item {
  display: grid;
  min-width: 0;
  height: var(--mp-size);
  padding: 2px 4px;
  place-content: center;
  justify-items: center;
  gap: 4px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--soft);
  color: var(--ink);
  transition: background-color 140ms ease, border-color 140ms ease, transform 140ms var(--study-ease);
}

@media (prefers-reduced-motion: no-preference) {
  .math-palette__item:enabled:active { transform: scale(.94); }
}

.math-palette__symbol {
  font: 500 15px/1.15 Georgia, 'Times New Roman', serif;
  white-space: nowrap;
}

.math-palette__name {
  max-width: 76px;
  overflow: hidden;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.math-palette__fraction {
  display: inline-grid;
  min-width: 13px;
  font: italic 12px/1.05 Georgia, 'Times New Roman', serif;
  text-align: center;
}

.math-palette__fraction i:first-child {
  border-bottom: 1px solid currentColor;
}

.math-palette__item:hover,
.math-palette__item:focus-visible {
  border-color: var(--mp-edge);
  background: var(--mp-hover);
}

.math-palette__item:focus-visible,
.math-palette__tab:focus-visible,
.math-palette__close:focus-visible {
  outline: 2px solid var(--mp-edge);
  outline-offset: 1px;
}

.math-palette__item:disabled {
  opacity: 0.38;
  pointer-events: none;
}

.math-palette__empty {
  margin: 0;
  padding: 14px 0;
  color: var(--muted);
  font-size: 12.5px;
  text-align: center;
}

.math-palette__live {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* Too narrow for one row: search and close first, categories underneath. */
@container math-palette (max-width: 600px) {
  .math-palette__tabs {
    flex-basis: 100%;
    order: 1;
  }

  .math-palette__search {
    flex: 1 1 0;
  }
}

@media (max-width: 640px) {
  .math-palette {
    --mp-size: 38px;
  }

  .math-palette__tab,
  .math-palette__close,
  .math-palette__search {
    height: 34px;
  }

  .math-palette__close {
    width: 34px;
  }
}

@media (pointer: coarse) {
  .math-palette {
    --mp-size: 40px;
  }

  .math-palette__close,
  .math-palette__search {
    height: 38px;
  }

  .math-palette__tab {
    height: 34px;
  }

  .math-palette__close {
    width: 38px;
  }

  /* Below 16px, iOS zooms the page when the field takes focus. */
  .math-palette .math-palette__search .math-palette__input {
    font-size: 16px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .math-palette__tab,
  .math-palette__close,
  .math-palette__item {
    transition: none;
  }
}
</style>
