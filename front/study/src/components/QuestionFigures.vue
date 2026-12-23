<script setup lang="ts">
import { Maximize2, X } from 'lucide-vue-next'
import { computed, nextTick, ref } from 'vue'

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

const selected = ref<{ url: string; label: string }>()
const viewer = ref<HTMLDialogElement>()

async function viewOriginal(url: string, index: number) {
  selected.value = { url, label: `${props.label} ${index + 1}` }
  await nextTick()
  viewer.value?.showModal()
}
</script>

<template>
  <div v-if="figures.length" class="question-figures" role="group" :aria-label="label">
    <template v-for="({ id, url }, index) in figures" :key="id">
      <button v-if="url" class="question-figure" type="button"
        :aria-label="`放大${label} ${index + 1}`" aria-haspopup="dialog" @click="viewOriginal(url, index)">
        <img :src="url" :alt="`${label} ${index + 1}`" loading="lazy" @error="failed.add(url)" />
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
        <button class="icon-btn" type="button" autofocus aria-label="关闭原图" @click="viewer?.close()">
          <X :size="18" aria-hidden="true" />
        </button>
      </div>
      <div class="figure-viewer__image" tabindex="0" :aria-label="`${selected.label}原图，可滚动查看`" role="region">
        <img :src="selected.url" :alt="selected.label" />
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.question-figures {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-block: 10px 14px;
  min-width: 0;
}

.question-figure {
  position: relative;
  display: block;
  max-width: min(100%, 26rem);
  padding: 0;
  border: 0;
  border-radius: 5px;
  overflow: hidden;
  background: transparent;
  cursor: zoom-in;
}

.question-figure img {
  display: block;
  max-width: 100%;
  max-height: clamp(9rem, 25dvh, 13rem);
  width: auto;
  height: auto;
}

@media (max-width: 40rem) {
  .question-figure img { max-height: clamp(8rem, 20dvh, 10.5rem); }
}

.question-figure__number {
  display: block;
  color: var(--muted);
  font-size: .8rem;
  line-height: 1.6;
}

.question-figure__expand {
  position: absolute;
  right: 6px;
  bottom: 6px;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 4px;
  color: white;
  background: rgb(0 0 0 / 72%);
  pointer-events: none;
}

@media (hover: hover) {
  .question-figure__expand { opacity: 0; transition: opacity 150ms ease; }
  .question-figure:is(:hover, :focus-visible) .question-figure__expand { opacity: 1; }
}

.figure-viewer {
  max-width: calc(100% - 24px);
  max-height: calc(100dvh - 24px);
  padding: 0;
  overflow: visible;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel-solid);
  color: var(--ink);
}

.figure-viewer[open] { animation: rise 150ms ease-out; }

.figure-viewer::backdrop { background: rgb(0 0 0 / 64%); }

.figure-viewer__panel { padding: 0 8px 8px; }

.figure-viewer__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding-left: 6px;
  color: var(--muted);
  font-size: .875rem;
}

.figure-viewer__image {
  max-height: calc(100dvh - 80px);
  overflow: auto;
  overscroll-behavior: contain;
}

.figure-viewer__image img {
  display: block;
  max-width: none;
  margin-inline: auto;
}
</style>
