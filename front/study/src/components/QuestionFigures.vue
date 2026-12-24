<script setup lang="ts">
import { Maximize2, X } from 'lucide-vue-next'
import { computed, nextTick, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  assetIds?: string[]
  assetUrls?: Record<string, string>
  label?: string
}>(), { label: '题图' })

const failed = ref(new Set<string>())
const figures = computed(() => (props.assetIds ?? []).map((id) => {
  const url = props.assetUrls?.[id]
  return { id, url: url && !failed.value.has(url) ? url : undefined }
}))

const selected = ref<{ id: string; url: string; label: string }>()
const zoomed = ref(false)
const viewer = ref<HTMLDialogElement>()

watch(figures, current => {
  if (selected.value && !current.some(item => item.id === selected.value?.id && item.url === selected.value.url)) {
    viewer.value?.close()
    selected.value = undefined
  }
})

async function viewOriginal(id: string, url: string, index: number) {
  zoomed.value = false
  selected.value = { id, url, label: `${props.label} ${index + 1}` }
  await nextTick()
  viewer.value?.showModal()
}
</script>

<template>
  <div v-if="figures.length" class="question-figures" role="group" :aria-label="label">
    <template v-for="({ id, url }, index) in figures" :key="id">
      <button v-if="url" class="question-figure" type="button"
        :aria-label="`放大${label} ${index + 1}`" aria-haspopup="dialog" @click="viewOriginal(id, url, index)">
        <img :src="url" :alt="`${label} ${index + 1}`" @error="failed.add(url)" />
        <span v-if="figures.length > 1" class="question-figure__number" aria-hidden="true">{{ label }} {{ index + 1 }}</span>
        <span class="question-figure__expand" aria-hidden="true"><Maximize2 :size="13" /></span>
      </button>
      <span v-else class="question-figure__number" role="status">{{ label }} {{ index + 1 }} 暂未载入，请核对原件。</span>
    </template>
  </div>
  <dialog v-if="selected" ref="viewer" class="figure-viewer" :aria-label="`${selected.label}原图`"
    @close="selected = undefined" @click.self="viewer?.close()" @keydown.stop>
    <div class="figure-viewer__panel">
      <div class="figure-viewer__bar">
        <span>{{ selected.label }}</span>
        <button class="figure-viewer__zoom" type="button" @click="zoomed = !zoomed">
          {{ zoomed ? '适应屏幕' : '放大查看' }}
        </button>
        <button class="icon-btn" type="button" autofocus aria-label="关闭原图" @click="viewer?.close()">
          <X :size="18" aria-hidden="true" />
        </button>
      </div>
      <div class="figure-viewer__image" tabindex="0" :aria-label="`${selected.label}原图，可滚动查看`" role="region">
        <img :src="selected.url" :alt="selected.label" :class="{ zoomed }" @error="failed.add(selected.url)" />
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.question-figures { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px 16px; min-width: 0; margin-block: 12px 16px; }
.question-figure { position: relative; display: block; min-width: 0; max-width: min(100%, 26rem); padding: 0; overflow: hidden; border: 0; border-radius: var(--radius-xs); background: #fff; box-shadow: 0 0 0 1px var(--line-strong); cursor: zoom-in; }
.question-figure img { display: block; width: auto; max-width: 100%; height: auto; max-height: clamp(9rem, 25dvh, 13rem); }
@media (max-width: 40rem) { .question-figure img { max-height: clamp(8rem, 20dvh, 10.5rem); } }
.question-figure__number { display: block; color: var(--muted); font-size: 13px; line-height: 1.7; }
.question-figure .question-figure__number { color: #424842; }
.question-figure__expand { position: absolute; right: 8px; bottom: 8px; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: #0F1311; color: #F5F7F2; pointer-events: none; }
@media (hover: hover) {
  .question-figure__expand { opacity: 0; transition: opacity 0.15s; }
  .question-figure:is(:hover, :focus-visible) .question-figure__expand { opacity: 1; }
}
.figure-viewer { width: min(60rem, calc(100vw - 24px)); max-width: calc(100% - 24px); max-height: calc(100dvh - 24px); padding: 0; overflow: visible; border-radius: var(--radius); }
.figure-viewer__panel { padding: 0 12px 12px; }
.figure-viewer__bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding-left: 4px; color: var(--muted); font-size: 14px; }
.figure-viewer__zoom { margin-left: auto; padding: 8px; border: 0; background: none; color: var(--ink); }
.figure-viewer__image { max-height: calc(100dvh - 88px); overflow: auto; overscroll-behavior: contain; background: #fff; }
.figure-viewer__image img { display: block; width: 100%; max-height: calc(100dvh - 88px); object-fit: contain; }
.figure-viewer__image img.zoomed { width: auto; min-width: 200%; max-width: none; max-height: none; }
</style>
