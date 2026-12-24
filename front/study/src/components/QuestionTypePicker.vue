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
      <span class="type-picker-trigger__label">{{ heading }}</span>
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
.question-type-picker { min-width: 0; }
.type-picker-trigger { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 16px; width: 100%; min-height: 58px; padding: 0; border: 0; background: none; text-align: left; }
.type-picker-trigger__label { font-size: 15px; font-weight: 600; }
.type-picker-trigger__summary { display: flex; align-items: baseline; justify-content: flex-end; gap: 10px; min-width: 0; font-size: 14px; }
.type-picker-trigger__names { overflow: hidden; color: var(--muted); text-overflow: ellipsis; white-space: nowrap; }
.type-picker-trigger__count { flex: none; }
.type-picker-trigger:not(:disabled):hover .type-picker-trigger__count { text-decoration: underline; text-underline-offset: 5px; }
.setup-block .type-picker-trigger { grid-template-columns: 150px minmax(0, 1fr) auto; gap: 24px; min-height: 40px; }
.setup-block .type-picker-trigger__summary { justify-content: flex-start; }
.type-picker-dialog { width: min(640px, calc(100vw - 32px)); max-height: min(720px, calc(100dvh - 32px)); padding: 0; overflow: hidden; }
.type-picker-dialog__body { display: flex; flex-direction: column; max-height: min(720px, calc(100dvh - 32px)); }
.type-picker-dialog__header { display: grid; flex: none; gap: 8px; padding: 26px 30px 0; }
:is(.type-picker-dialog__title, .type-picker-dialog__bulk, .type-picker-dialog__footer) { display: flex; align-items: center; gap: 22px; }
.type-picker-dialog__title h2 { flex: 1; }
.type-picker-dialog__close { width: 36px; margin-right: -8px; }
.type-picker-search svg { display: none; }
:is(.type-picker-dialog__bulk, .type-picker-dialog__footer) > span { flex: 1; }
.type-picker-options { min-height: 0; padding: 6px 30px 20px; overflow-y: auto; overscroll-behavior: contain; }
.type-picker-group + .type-picker-group { margin-top: 22px; }
.type-picker-group h3 { padding-bottom: 6px; border-bottom: 1px solid var(--ink); font-size: 14px; }
.type-picker-group__rows { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 28px; }
.type-picker-option { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 12px; min-height: 44px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 15px; cursor: pointer; }
.type-picker-option:is(:hover, :has(input:checked)) { color: var(--ink); }
.type-picker-option:has(input:checked) { border-bottom-color: var(--ink); }
.type-picker-option > span { overflow-wrap: anywhere; }
.type-picker-option__count { color: var(--faint); font-size: 13px; white-space: nowrap; }
.type-picker-options__empty { padding: 20px 0; color: var(--muted); }
.type-picker-dialog__footer { flex: none; padding: 14px 30px; border-top: 1px solid var(--line); color: var(--muted); }
.type-picker-dialog__footer .btn-outline { text-decoration: none; }
@media (max-width: 640px) { .setup-block .type-picker-trigger { grid-template-columns: auto minmax(0, 1fr) auto; } .setup-block .type-picker-trigger__summary { justify-content: flex-end; } }
@media (max-width: 540px) {
  .type-picker-dialog { position: fixed; inset: auto 0 0; width: 100%; max-height: calc(100dvh - 16px); margin: 0; border-end-start-radius: 0; border-end-end-radius: 0; }
  .type-picker-dialog__body { max-height: calc(100dvh - 18px); }
  :is(.type-picker-dialog__header, .type-picker-options, .type-picker-dialog__footer) { padding-inline: 18px; }
  .type-picker-dialog__footer { padding-bottom: max(14px, env(safe-area-inset-bottom)); }
}
@media (max-width: 360px) { .type-picker-group__rows { grid-template-columns: minmax(0, 1fr); } }
</style>
