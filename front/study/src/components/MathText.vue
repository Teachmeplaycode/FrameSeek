<script setup lang="ts">
import { computed } from 'vue'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { studyMathParts } from '../services/questions/mathText'
import { parseRichTextBlocks } from '../services/questions/richTextBlocks'

const props = withDefaults(defineProps<{ text: string; mathOnly?: boolean; displayStyle?: boolean; infer?: boolean }>(), { infer: true })

function renderMathTokens(raw: string, allowMathOnly = props.mathOnly, allowDisplayStyle = props.displayStyle) {
  const tokens = studyMathParts(raw, allowMathOnly, props.infer)
  return tokens.map((part) => {
    if (part.type === 'math' && part.text.length <= 8000) {
      try {
        const display = part.display || allowDisplayStyle || (allowMathOnly && tokens.length === 1)
        const html = katex.renderToString(part.text, {
          displayMode: display, trust: false, strict: 'ignore', maxSize: 20, maxExpand: 1000,
        })
        return { ...part, display, html }
      } catch {
        // A partial formula stays editable and readable while the user finishes typing it.
      }
    }
    return { ...part, html: '' }
  })
}

const blocks = computed(() => parseRichTextBlocks(props.text))
const isRich = computed(() => blocks.value.some(block => block.kind !== 'text'))
const parts = computed(() => (isRich.value ? [] : renderMathTokens(props.text)))
const richBlocks = computed(() => {
  if (!isRich.value) return []
  return blocks.value.map((block) => {
    if (block.kind === 'text') {
      return { kind: 'text' as const, tokens: renderMathTokens(block.text, false, false) }
    }
    if (block.kind === 'table') {
      return {
        kind: 'table' as const,
        headers: block.headers.map((cell) => renderMathTokens(cell, false, false)),
        rows: block.rows.map((row) => row.map((cell) => renderMathTokens(cell, false, false))),
      }
    }
    return block
  })
})
</script>

<template>
  <span v-if="!isRich" class="study-math-text">
    <template v-for="part in parts" :key="part.start">
      <span v-if="part.html" class="study-math-formula" :class="{ 'study-math-display': part.display }" v-html="part.html" />
      <template v-else>{{ part.source }}</template>
    </template>
  </span>
  <span v-else class="study-math-text study-math-text--rich">
    <template v-for="(block, bIdx) in richBlocks" :key="bIdx">
      <span v-if="block.kind === 'text'" class="study-rich-prose">
        <template v-for="part in block.tokens" :key="part.start">
          <span v-if="part.html" class="study-math-formula" :class="{ 'study-math-display': part.display }" v-html="part.html" />
          <template v-else>{{ part.source }}</template>
        </template>
      </span>
      <div v-else-if="block.kind === 'table'" class="study-rich-table-wrap" role="region" aria-label="表格，可横向滚动" tabindex="0">
        <table class="study-rich-table">
          <thead>
            <tr>
              <th scope="col" v-for="(cellTokens, cIdx) in block.headers" :key="cIdx">
                <template v-for="part in cellTokens" :key="part.start">
                  <span v-if="part.html" class="study-math-formula" v-html="part.html" />
                  <template v-else>{{ part.source }}</template>
                </template>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rIdx) in block.rows" :key="rIdx">
              <td v-for="(cellTokens, cIdx) in row" :key="cIdx">
                <template v-for="part in cellTokens" :key="part.start">
                  <span v-if="part.html" class="study-math-formula" v-html="part.html" />
                  <template v-else>{{ part.source }}</template>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <pre v-else class="study-rich-code code-answer ink pixel"><code>{{ block.code }}</code></pre>
    </template>
  </span>
</template>

<style scoped>
.study-math-text { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.study-math-text--rich { display: flex; flex-direction: column; gap: 12px; max-width: 100%; white-space: normal; }
.study-rich-prose { display: block; overflow-wrap: anywhere; white-space: pre-wrap; }
.study-rich-table-wrap { min-width: 0; max-width: 100%; overflow-x: auto; overscroll-behavior-x: contain; contain: inline-size; }
.study-rich-table-wrap:focus-visible { outline-offset: -2px; }
.study-rich-table { width: 100%; border-collapse: collapse; font-size: 14px; font-weight: 400; line-height: 1.6; text-align: left; }
.study-rich-table th, .study-rich-table td { min-width: 5em; padding: 8px 12px; border: 1px solid var(--line-strong); vertical-align: middle; }
.study-rich-table th { background: var(--wash); color: var(--ink); font-weight: 600; white-space: nowrap; }
.study-rich-table .study-math-formula { max-width: none; overflow: visible; white-space: nowrap; }
.study-rich-code { max-height: 300px; }
.study-rich-code code { font: inherit; }
.study-math-formula { display: inline-block; max-width: 100%; overflow-x: auto; overflow-y: hidden; vertical-align: middle; white-space: normal; }
.study-math-display { display: block; }
.study-math-formula :deep(.katex) { font-size: 1.06em; }
.study-math-display :deep(.katex-display) { margin: .35em 0; }
.study-math-display :deep(.katex-display > .katex) { text-align: left; }
</style>
