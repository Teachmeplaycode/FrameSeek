<script setup lang="ts" generic="T extends string">
import { ChevronDown, Search, X } from 'lucide-vue-next'
import { computed, nextTick, ref, shallowRef, useId } from 'vue'

type Option = {
  value: T
  label: string
  group: string
  count?: number
  keywords?: string[]
}

const props = withDefaults(defineProps<{
  modelValue: T[]
  options: Option[]
  heading?: string
  triggerLabel?: string
  required?: boolean
}>(), { heading: '题型', required: false })

const emit = defineEmits<{ 'update:modelValue': [value: T[]] }>()
const id = useId()
const trigger = ref<HTMLButtonElement | null>(null)
const dialog = ref<HTMLDialogElement | null>(null)
const search = ref<HTMLInputElement | null>(null)
const open = ref(false)
const query = ref('')
const draft = shallowRef<T[]>([])

const available = computed(() => props.options.filter((option) => option.count !== 0))
const selected = computed(() => available.value.filter((option) => props.modelValue.includes(option.value)))
const summary = computed(() => {
  const labels = selected.value.slice(0, 3).map((option) => option.label)
  return labels.join('、') + (selected.value.length > labels.length ? '等' : '')
})
const draftValues = computed(() => available.value.filter((option) => draft.value.includes(option.value)).map((option) => option.value))

function searchKey(text: string) {
  return text.normalize('NFKC').toLowerCase()
}

const searchTerms = computed(() => searchKey(query.value).trim().split(/\s+/).filter(Boolean))
const matches = computed(() => available.value.filter((option) => {
  const searchable = searchKey([option.label, option.group, ...(option.keywords ?? [])].join(' '))
  return searchTerms.value.every((term) => searchable.includes(term))
}))
const groups = computed(() => {
  const grouped = new Map<string, Option[]>()
  for (const option of matches.value) {
    const options = grouped.get(option.group)
    if (options) options.push(option)
    else grouped.set(option.group, [option])
  }
  return grouped
})
const canSelectMatches = computed(() => matches.value.some((option) => !draft.value.includes(option.value)))
const canClearMatches = computed(() => matches.value.some((option) => draft.value.includes(option.value)))

async function openPicker() {
  if (!dialog.value || dialog.value.open) return
  draft.value = selected.value.map((option) => option.value)
  query.value = ''
  dialog.value.showModal()
  open.value = true
  await nextTick()
  if (open.value && !window.matchMedia('(pointer: coarse)').matches) search.value?.focus()
}

function closePicker() {
  dialog.value?.close()
}

function restoreFocus() {
  open.value = false
  trigger.value?.focus({ preventScroll: true })
}

function selectMatches() {
  draft.value = Array.from(new Set([...draft.value, ...matches.value.map((option) => option.value)]))
}

function clearMatches() {
  const visible = new Set(matches.value.map((option) => option.value))
  draft.value = draft.value.filter((value) => !visible.has(value))
}

function apply() {
  if (props.required && !draftValues.value.length) return
  emit('update:modelValue', draftValues.value)
  closePicker()
}
</script>

<template>
  <div class="question-type-picker">
    <button
      ref="trigger"
      class="type-picker-trigger"
      type="button"
      :aria-label="`选择${heading}`"
      :aria-describedby="`${id}-summary`"
      aria-haspopup="dialog"
      :aria-expanded="open"
      :aria-controls="id"
      :disabled="!available.length"
      @click="openPicker"
    >
      <span class="type-picker-trigger__label">{{ triggerLabel ?? heading }}</span>
      <span :id="`${id}-summary`" class="type-picker-trigger__summary">
        <span v-if="summary" class="type-picker-trigger__names">{{ summary }}</span>
        <span class="type-picker-trigger__count">{{ available.length ? `已选 ${selected.length} 种` : '暂无可选' }}</span>
      </span>
      <ChevronDown :size="16" aria-hidden="true" />
    </button>

    <dialog
      :id="id"
      ref="dialog"
      class="type-picker-dialog"
      :aria-labelledby="`${id}-title`"
      @close="restoreFocus"
      @click.self="closePicker"
      @keydown.esc.capture.prevent.stop="closePicker"
    >
      <div class="type-picker-dialog__body">
        <header class="type-picker-dialog__header">
          <div class="type-picker-dialog__title">
            <h2 :id="`${id}-title`">{{ heading === '题型' ? '选择题型' : heading }}</h2>
            <button class="btn-ghost type-picker-dialog__close" type="button" aria-label="关闭题型选择" @click="closePicker">
              <X :size="18" aria-hidden="true" />
            </button>
          </div>
          <label class="type-picker-search">
            <Search :size="17" aria-hidden="true" />
            <input ref="search" v-model="query" type="search" placeholder="搜索题型" aria-label="搜索题型" />
          </label>
          <div class="type-picker-dialog__bulk">
            <span class="muted small">{{ matches.length }} 种{{ searchTerms.length ? '匹配题型' : '可选题型' }}</span>
            <button class="btn-ghost" type="button" :disabled="!canSelectMatches" @click="selectMatches">
              {{ searchTerms.length ? '全选结果' : '全选' }}
            </button>
            <button class="btn-ghost" type="button" :disabled="!canClearMatches" @click="clearMatches">
              {{ searchTerms.length ? '清空结果' : '清空' }}
            </button>
          </div>
        </header>

        <div class="type-picker-options">
          <section v-for="[group, options] in groups" :key="group" class="type-picker-group">
            <h3>{{ group }}</h3>
            <div class="type-picker-group__rows">
              <label v-for="option in options" :key="option.value" class="type-picker-option">
                <input v-model="draft" type="checkbox" :value="option.value" :aria-label="option.label" />
                <span>{{ option.label }}</span>
                <span v-if="option.count !== undefined" class="type-picker-option__count">{{ option.count }} 题</span>
              </label>
            </div>
          </section>
          <p v-if="!matches.length" class="type-picker-options__empty">没有匹配的题型</p>
        </div>

        <footer class="type-picker-dialog__footer">
          <span class="small" aria-live="polite">
            {{ required && !draftValues.length ? '至少选择一种题型' : `已选 ${draftValues.length} 种` }}
          </span>
          <button class="btn-outline" type="button" @click="closePicker">取消</button>
          <button class="btn-dark" type="button" :disabled="required && !draftValues.length" @click="apply">确认</button>
        </footer>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.question-type-picker {
  min-width: 0;
}

.type-picker-trigger {
  display: grid;
  width: 100%;
  min-height: 42px;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 9px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel-solid);
  color: var(--ink);
  font-size: 14px;
  text-align: left;
}

.type-picker-trigger:hover:not(:disabled) {
  border-color: var(--blue);
}

.type-picker-trigger__label {
  font-weight: 650;
}

.type-picker-trigger__summary {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  font-size: 12.5px;
}

.type-picker-trigger__names {
  overflow: hidden;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.type-picker-trigger__count {
  flex: none;
  color: var(--blue);
}

.type-picker-dialog {
  width: min(580px, calc(100vw - 32px));
  max-width: none;
  max-height: min(680px, calc(100dvh - 32px));
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel-solid);
  color: var(--ink);
  box-shadow: var(--shadow-lg);
}

.type-picker-dialog::backdrop {
  background: rgb(16 18 23 / 45%);
}

.type-picker-dialog__body {
  display: flex;
  max-height: min(680px, calc(100dvh - 34px));
  flex-direction: column;
}

.type-picker-dialog__header {
  display: grid;
  flex: none;
  gap: 10px;
  padding: 16px 20px 6px;
  border-bottom: 1px solid var(--line);
}

.type-picker-dialog__title,
.type-picker-dialog__bulk,
.type-picker-dialog__footer {
  display: flex;
  align-items: center;
  gap: 6px;
}

.type-picker-dialog__title h2 {
  flex: 1;
  margin: 0;
  font-size: 20px;
}

.type-picker-dialog__close {
  width: 34px;
  padding: 0;
}

.type-picker-search {
  position: relative;
  display: block;
}

.type-picker-search svg {
  position: absolute;
  top: 50%;
  left: 12px;
  transform: translateY(-50%);
  color: var(--muted);
  pointer-events: none;
}

.type-picker-search input {
  width: 100%;
  min-height: 40px;
  padding-inline-start: 36px;
  font-size: 16px;
}

.type-picker-dialog__bulk > span,
.type-picker-dialog__footer > span {
  flex: 1;
}

.type-picker-options {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 12px 16px 14px 20px;
}

.type-picker-group + .type-picker-group {
  margin-top: 14px;
}

.type-picker-group h3 {
  margin: 0 0 6px;
  color: var(--muted);
  font-size: 13px;
}

.type-picker-group__rows {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.type-picker-option {
  display: grid;
  min-height: 42px;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  font-size: 14px;
  cursor: pointer;
}

.type-picker-option:has(input:checked) {
  border-color: var(--blue-soft);
  background: var(--blue-wash);
}

.type-picker-option > span {
  overflow-wrap: anywhere;
}

.type-picker-option__count {
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
}

.type-picker-options__empty {
  margin: 0;
  padding: 18px 0;
  color: var(--muted);
  text-align: center;
}

.type-picker-dialog__footer {
  flex: none;
  padding: 12px 20px;
  border-top: 1px solid var(--line);
  color: var(--muted);
}

@media (max-width: 540px) {
  .type-picker-dialog {
    position: fixed;
    inset: auto 0 0;
    width: 100%;
    max-height: calc(100dvh - 16px);
    margin: 0;
    border-end-start-radius: 0;
    border-end-end-radius: 0;
  }

  .type-picker-dialog__body {
    max-height: calc(100dvh - 18px);
  }

  .type-picker-dialog__header,
  .type-picker-dialog__footer {
    padding-inline: 16px;
  }

  .type-picker-options {
    padding-inline: 16px 12px;
  }

  .type-picker-dialog__footer {
    padding-bottom: max(12px, env(safe-area-inset-bottom));
  }
}

@media (max-width: 360px) {
  .type-picker-group__rows {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
