<script setup lang="ts">
// The window every tool of professional software opens in: a block of ink, the tool, and a line
// at the foot that says what to do next (docs/generative-ui.md).
defineProps<{ status: string; problem?: boolean }>()
</script>

<template>
  <div class="tool ink pixel">
    <slot />
    <footer>
      <span role="status" :class="{ problem }">{{ status }}</span>
      <slot name="actions" />
    </footer>
  </div>
</template>

<style scoped>
.tool { min-width: 0; overflow: clip; }
footer { display: flex; flex-wrap: wrap; align-items: center; gap: 0 22px; min-height: 48px; padding: 6px 22px; border-top: 1px solid var(--line); color: var(--muted); }
footer > span { flex: 1 1 14em; overflow-wrap: anywhere; }
footer .problem { color: var(--amber); }
footer :slotted(button) { min-height: 34px; padding: 0; border: 0; background: none; color: var(--muted); }
footer :slotted(button:not(:disabled):hover) { color: var(--ink); text-decoration: underline; text-underline-offset: 5px; }
:global(:root[data-frameseek-theme='dark'] .tool) { box-shadow: 0 0 0 1px var(--line); }
@media (max-width: 600px) { footer { padding-inline: 16px; } }
</style>
