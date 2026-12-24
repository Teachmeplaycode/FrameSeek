<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Ellipsis } from 'lucide-vue-next'

/** What a phone has no room for, behind three dots. It closes by itself: on a choice, on a tap beside it, on Escape. */
withDefaults(defineProps<{ label?: string; disabled?: boolean }>(), { label: '更多操作' })
const root = shallowRef<HTMLElement>()
const menu = shallowRef<HTMLElement>()
const trigger = shallowRef<HTMLButtonElement>()
const open = ref(false)
const up = ref(false)

function close() {
  if (!open.value) return
  open.value = false
  trigger.value?.focus({ preventScroll: true })
}
// The choice has done its work by the time the press arrives here. A list of choices inside the menu
// (StudyFilter) opens beside it and is still part of it.
function pressed(event: MouseEvent) {
  if ((event.target as HTMLElement).closest('button:not([role=combobox])')) close()
}
function outside(event: PointerEvent) {
  const target = event.target as HTMLElement
  if (!root.value?.contains(target) && !target.closest?.('[role=listbox]')) open.value = false
}

watch(open, async (shown) => {
  document.removeEventListener('pointerdown', outside, true)
  if (!shown) return
  document.addEventListener('pointerdown', outside, true)
  up.value = false
  await nextTick()
  const box = menu.value?.getBoundingClientRect(), from = trigger.value?.getBoundingClientRect()
  up.value = Boolean(box && from && box.bottom > window.innerHeight - 8 && from.top > box.height + 8)
})
onBeforeUnmount(() => document.removeEventListener('pointerdown', outside, true))
</script>

<template>
  <div ref="root" class="menu-wrap" @keydown.esc.stop="close">
    <button ref="trigger" type="button" class="icon-btn" :aria-label="label" :title="label" aria-haspopup="true" :aria-expanded="open" :disabled="disabled" @click="open = !open">
      <Ellipsis :size="20" aria-hidden="true" />
    </button>
    <div v-if="open" ref="menu" class="menu" :class="{ 'menu--up': up }" @click="pressed"><slot :close="close" /></div>
  </div>
</template>
