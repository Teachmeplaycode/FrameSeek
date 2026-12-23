<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ParsedQuestion } from '../types'
import { useReviewStore } from '../stores/review'
import { codeStatementLink } from '../services/questions/codeStatement'
import { availableStatement, bankStatement, restoreCodeStatement } from '../services/importers/restoreCodeStatement'

const props = defineProps<{ question: ParsedQuestion }>()
const store = useReviewStore()
const link = computed(() => codeStatementLink(props.question))
const bank = computed(() => store.currentSet?.questions.find(q => q.id === props.question.id))
const saved = computed(() => availableStatement(props.question, bank.value))
const supplement = computed(() => saved.value?.supplement)
const title = computed(() => props.question.stem.split('\n')[0]?.trim() || link.value?.title || '编程题')
const editing = ref(false)
const text = ref('')
const error = ref('')
const busy = ref(false)
watch(() => props.question, () => {
  editing.value = false
  text.value = error.value = ''
})

async function apply(fromStored: boolean) {
  if (busy.value) return
  const target = props.question
  busy.value = true
  error.value = ''
  try {
    await restoreCodeStatement(store, target, fromStored ? saved.value?.stem || '' : text.value, fromStored)
  } catch (cause) {
    if (target === props.question) error.value = cause instanceof Error ? cause.message : '未能保存题面，请重试。'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="code-repair" aria-label="补齐编程题面">
    <h3>{{ title }}</h3>
    <p v-if="supplement">已按题号和标题匹配到中文整理版，题意与样例核对自
      <a :href="supplement.source.url" target="_blank" rel="noopener noreferrer">{{ supplement.source.title }}</a>。
      补齐后保留已写的代码和历史成绩。
    </p>
    <p v-else>题面不完整，暂不抽题或判分。补齐后可继续作答，已有代码和历史成绩会保留。</p>
    <div class="code-repair__actions">
      <button v-if="saved" type="button" class="btn-dark btn-sm" :disabled="busy" @click="apply(true)">
        {{ supplement ? '使用中文整理版' : '恢复已保存的题面' }}
      </button>
      <a v-if="link" :href="link.url" target="_blank" rel="noopener noreferrer">打开原题</a>
      <button v-if="!editing && !bankStatement(question, bank)" type="button" class="btn-outline btn-sm" @click="editing = true">粘贴完整题面</button>
    </div>
    <details v-if="saved" :open="!!supplement && !editing">
      <summary>{{ supplement ? '查看题面与样例' : '核对已保存的题面' }}</summary>
      <pre>{{ saved.stem }}</pre>
      <div v-for="(sample, index) in supplement?.samples" :key="index" class="code-case-fields">
        <section><span>样例输入</span><pre class="ink pixel">{{ sample.input }}</pre></section>
        <section><span>样例输出</span><pre class="ink pixel">{{ sample.expected }}</pre></section>
      </div>
    </details>
    <template v-if="editing">
      <label class="field">
        <span>完整题面</span>
        <textarea v-model="text" rows="9" :disabled="busy" placeholder="粘贴题意、输入输出格式、样例输入和样例输出。函数题请提供函数签名、参数和返回要求。" />
      </label>
      <p>仅在本机保存。样例用于本地测试，请核对题号、换行和数据后再保存。</p>
      <div class="code-repair__actions">
        <button type="button" class="btn-dark btn-sm" :disabled="busy || !text.trim()" @click="apply(false)">保存题面</button>
        <button type="button" class="btn-outline btn-sm" :disabled="busy" @click="editing = false; error = ''">取消</button>
      </div>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.code-repair { display: grid; align-content: start; gap: 14px; min-width: 0; max-width: 100%; max-height: 100%; overflow: auto; overflow-wrap: anywhere; line-height: 1.7; }
.code-repair h3 { font-size: 21px; }
.code-repair p { color: var(--muted); font-size: 14px; }
.code-repair [role="alert"] { color: var(--alert); }
.code-repair__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 24px; }
.code-repair a { color: var(--ink); text-decoration-color: var(--line-strong); text-underline-offset: 5px; }
.code-repair a:hover { text-decoration-color: currentColor; }
.code-repair details { border-block: 1px solid var(--line); }
.code-repair summary { padding: 12px 0; font-size: 14px; font-weight: 600; }
.code-repair pre { overflow-wrap: anywhere; white-space: pre-wrap; }
.code-repair details > pre { margin: 0 0 16px; font: inherit; }
.code-repair textarea { min-width: 0; }
</style>
