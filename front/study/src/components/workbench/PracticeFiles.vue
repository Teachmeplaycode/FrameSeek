<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue'
import { Download, FileCode2, ListFilter, LockKeyhole, Upload } from 'lucide-vue-next'
import type { FileBlock } from '../../services/workbench/spec'

const PracticeCode = defineAsyncComponent(() => import('./PracticeCode.vue'))
const props = defineProps<{ block: FileBlock; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()
const active = ref(Math.max(0, props.block.files.findIndex(f => f.editable)))
const file = computed(() => props.block.files[active.value]!)
const source = computed(() => content(active.value))
const editor = ref<InstanceType<typeof PracticeCode>>()
const peers = computed(() => props.block.files.map((_, i) => i === active.value ? '' : content(i)).join('\n'))
const importField = ref<HTMLInputElement>()
const notice = ref('')
const error = ref('')
const loading = ref(false)
function content(index: number) {
  const entry = props.block.files[index]!
  return entry.editable ? props.cells[index] ?? entry.content : entry.content
}
function write(value: string) {
  if (props.locked || !file.value.editable) return
  notice.value = error.value = ''
  emit('change', props.block.files.map((f, i) => i === active.value ? value : f.editable ? content(i) : ''))
}

async function download() {
  error.value = ''
  const one = props.block.files.length === 1
  let blob: Blob
  try {
    if (one) blob = new Blob([source.value], { type: 'text/plain;charset=utf-8' })
    else {
      const Zip = (await import('jszip')).default
      const zip = new Zip()
      props.block.files.forEach((f, i) => zip.file(f.name, content(i)))
      blob = await zip.generateAsync({ type: 'blob' })
    }
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.download = one ? file.value.name : 'practice-files.zip'
    a.href = url
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
  } catch { error.value = '文件下载失败，请稍后重试。' }
}

async function load(event: Event) {
  const input = event.target as HTMLInputElement
  const selected = [...(input.files ?? [])]
  input.value = ''
  if (!selected.length || props.locked || loading.value) return
  loading.value = true
  notice.value = error.value = ''
  try {
    const allowed = props.block.files.filter(f => f.editable).map(f => f.name)
    if (new Set(selected.map(f => f.name)).size !== selected.length ||
      !selected.every(f => allowed.includes(f.name) && f.size <= 96_000)) {
      throw Error(`只可读入本题同名文件（${allowed.join('、')}），每份最多 24,000 字符。`)
    }
    const replacement = new Map<string, string>()
    for (const item of selected) {
      const text = await item.text()
      if (text.length > 24_000 || text.includes('\0') || text.includes('\uFFFD')) throw Error('请使用不超过 24,000 字符的 UTF-8 文本文件。')
      replacement.set(item.name, text.replace(/\r\n?/g, '\n'))
    }
    if (props.locked) return
    const files = props.block.files
    active.value = files.findIndex(f => replacement.has(f.name))
    emit('change', files.map((f, i) => f.editable ? replacement.get(f.name) ?? content(i) : ''))
    notice.value = `已读入 ${[...replacement.keys()].join('、')}`
  } catch (e) { error.value = e instanceof Error ? e.message : '文件读取失败，请检查文件后重试。' }
  finally { loading.value = false }
}

const pom = computed(() => {
  if (file.value.name.toLowerCase() !== 'pom.xml') return
  const invalid = { error: '请检查 XML 结构和标签是否闭合。', entries: [] as string[] }
  if (/<!DOCTYPE/i.test(source.value)) return invalid
  const doc = new DOMParser().parseFromString(source.value, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length || doc.documentElement.localName !== 'project') return invalid
  const children = (parent: Element, name: string) => Array.from(parent.children).filter(n => n.localName === name)
  const entries = children(doc.documentElement, 'dependencies').flatMap(group => children(group, 'dependency')).map(dep => {
    const field = (name: string) => children(dep, name)[0]?.textContent?.trim()
    return `${field('artifactId') || '缺少 artifactId'} · ${field('scope') || 'compile'}`
  })
  return { error: '', entries }
})
</script>

<template>
  <div class="practice-files">
    <div class="file-toolbar">
      <div v-if="block.files.length > 1" class="file-tabs" aria-label="题目文件">
        <button v-for="(entry, i) in block.files" :key="entry.name" type="button" :aria-pressed="i === active"
          @click="active = i; notice = error = ''">
          <LockKeyhole v-if="!entry.editable" :size="12" aria-hidden="true" />{{ entry.name }}<i v-if="entry.editable && content(i) !== entry.content" aria-label="已修改" />
        </button>
      </div>
      <span v-else class="one-file"><FileCode2 :size="15" />{{ file.name }}</span>
      <div class="file-tools">
        <button v-if="file.editable" type="button" :disabled="locked || loading" title="本地代码补全 · Ctrl + 空格唤起，Tab 或回车插入"
          @mousedown.prevent @click="editor?.suggest()"><ListFilter :size="14" />补全</button>
        <button type="button" @click="download" :title="block.files.length > 1 ? '下载本组文件（ZIP）' : '下载当前文件'"><Download :size="14" />下载</button>
        <template v-if="block.files.some(f => f.editable)">
          <input ref="importField" type="file" hidden multiple @change="load" />
          <button type="button" :disabled="locked || loading" title="选择在 IDE 中保存的同名源码文件" @click="importField?.click()"><Upload :size="14" />读入文件</button>
        </template>
      </div>
    </div>
    <p v-if="error" class="file-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="file-notice" role="status">{{ notice }}</p>
    <PracticeCode v-if="file.editable" ref="editor" :key="file.name" :name="file.name" :value="source" :peers="peers" :locked="locked || loading" @change="write" />
    <pre v-else class="file-readonly">{{ source }}</pre>
    <div v-if="pom" class="pom">
      <strong>直接依赖 · {{ pom.error ? '待检查' : pom.entries.length }}</strong>
      <span v-if="pom.error" class="file-error">{{ pom.error }}</span>
      <code v-for="(dep, i) in pom.entries" :key="i">{{ dep }}</code>
    </div>
    <div v-if="file.editable" class="file-status"><span>{{ source === file.content ? '初始模板' : '已修改' }}</span>仅编辑与静态检查，未编译运行</div>
  </div>
</template>

<style scoped>
.practice-files { min-width: 0; }
.file-toolbar, .file-tabs, .file-tools, .one-file, button, .file-status, .pom { display: flex; align-items: center; gap: 6px; }
.file-toolbar { padding: 5px 12px; min-height: 42px; border-block: 1px solid var(--line); background: var(--soft); flex-wrap: wrap; }
.file-tabs { flex-wrap: wrap; min-width: 0; }
button, .one-file { font-size: 12px; background: none; border: 0; padding: 6px; border-radius: 6px; color: var(--muted); overflow-wrap: anywhere; }
.one-file, .file-tabs button { font-family: var(--mono); }
.one-file { color: var(--ink); }
button:hover, button[aria-pressed="true"] { color: var(--blue); background: var(--blue-wash); }
button[aria-pressed="true"] { font-weight: 600; }
.file-tools { margin-left: auto; gap: 1px; }
.file-tabs i { width: 6px; height: 6px; background: currentColor; border-radius: 100%; }
.file-error, .file-notice { margin: 8px 16px; font-size: 13px; overflow-wrap: anywhere; }
.file-error { color: var(--alert); }
.file-readonly { margin: 0; background: var(--soft); max-height: 300px; overflow: auto; font: 12px/1.7 var(--mono); padding: 12px 16px; }
.pom { border-top: 1px solid var(--line); padding: 11px 16px; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.pom code { font: 11px/1.6 var(--mono); padding: 2px 6px; border-radius: 5px; background: var(--soft); overflow-wrap: anywhere; }
.file-status { justify-content: space-between; flex-wrap: wrap; border-top: 1px solid var(--line); font-size: 12px; padding: 9px 16px; color: var(--faint); }
</style>
