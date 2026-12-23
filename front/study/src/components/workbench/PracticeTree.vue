<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, Plus, Undo2 } from 'lucide-vue-next'
import { treePositions } from '../../services/workbench/spec'

const props = defineProps<{ values: number[]; cells: string[]; locked: boolean }>()
const emit = defineEmits<{ change: [cells: string[]] }>()
const positions = computed(() => props.cells.length ? props.cells : ['r'])
const next = computed(() => props.values[positions.value.length])
const check = ref(false)
const canvas = ref<HTMLElement>()
const available = ref(490)
let observer: ResizeObserver | undefined
onMounted(() => {
  if (!canvas.value) return
  available.value = canvas.value.clientWidth
  if (typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(([entry]) => { available.value = entry.contentRect.width })
  observer.observe(canvas.value)
})
onBeforeUnmount(() => observer?.disconnect())
watch(positions, () => { check.value = false })
const firstWrong = computed(() => {
  const expected = treePositions(props.values)
  return positions.value.findIndex((slot, index) => expected[index] !== slot)
})

type Node = { x: number; y: number; path: string; label: string; value?: number }
const plot = computed(() => {
  const nodes: Node[] = []
  const edges: { parent: Node; child: Node }[] = []
  let leaves = 0
  function visit(path: string, label: string): Node {
    const i = positions.value.indexOf(path)
    const node: Node = { path, label, x: 0, y: 38 + (path.length - 1) * 78, value: props.values[i] }
    const expand = i !== -1 && (next.value !== undefined || positions.value.some(p => p !== path && p.startsWith(path)))
    if (expand) {
      const left = visit(path + 'L', node.value + ' 的左子节点')
      const right = visit(path + 'R', node.value + ' 的右子节点')
      node.x = (left.x + right.x) / 2
      edges.push({ parent: node, child: left }, { parent: node, child: right })
    } else node.x = (leaves++ + .5) * 74
    nodes.push(node)
    return node
  }
  visit('r', '根节点')
  // Fit ordinary trees on phones, keeping each target accessible for touch.
  const desired = Math.max(leaves * 74, Math.min(leaves * 148, 490))
  const width = Math.max(leaves * 48, Math.min(available.value, desired))
  const scale = width / (74 * leaves)
  nodes.forEach(node => { node.x *= scale })
  return {
    nodes: nodes.filter(n => n.value !== undefined || next.value !== undefined),
    edges: edges.filter(e => e.child.value !== undefined || next.value !== undefined),
    width, height: Math.max(...nodes.map(n => n.y)) + 40,
  }
})
</script>

<template>
  <div class="tree-tool">
    <div class="sequence" aria-label="插入序列">
      <span v-for="(value, i) in values" :key="value" :class="{ placed: i < positions.length, next: i === positions.length }">
        <Check v-if="i < positions.length" :size="12" />{{ value }}
      </span>
      <span class="count">{{ positions.length }} / {{ values.length }}</span>
    </div>
    <div ref="canvas" class="tree-area" aria-label="二叉搜索树画布">
      <div class="plot" :style="{width: plot.width + 'px', height: plot.height + 'px'}">
        <svg aria-hidden="true" :width="plot.width" :height="plot.height">
          <line v-for="edge in plot.edges" :key="edge.child.path" :x1="edge.parent.x" :y1="edge.parent.y"
            :x2="edge.child.x" :y2="edge.child.y" :class="{ empty: edge.child.value === undefined }" />
        </svg>
        <div v-for="node in plot.nodes" :key="node.path" class="point" :style="{ left: node.x + 'px', top: node.y + 'px' }">
          <span v-if="node.value !== undefined" class="node" :class="{ wrong: check && firstWrong >= 0 && node.value === values[firstWrong] }"
            :aria-label="node.label + ' ' + node.value">{{ node.value }}</span>
          <button v-else class="slot" type="button" :disabled="locked" :title="node.label" :aria-label="`将 ${next} 放到 ${node.label}`"
            @click="emit('change', [...positions, node.path])"><Plus :size="18" /></button>
        </div>
      </div>
    </div>
    <div class="tree-actions">
      <span role="status">
        <template v-if="check && firstWrong >= 0">从 {{ values[firstWrong] }} 开始位置有误，请检查沿途的大小关系。</template>
        <template v-else-if="check">{{ next !== undefined ? '已放置的节点位置正确' : '全部节点位置正确' }}</template>
        <template v-else-if="next !== undefined">点击空位插入 <b>{{ next }}</b></template>
        <template v-else>已完成插入，可以核对位置。</template>
      </span>
      <button type="button" class="btn-ghost btn-sm" :disabled="locked || positions.length < 2" @click="emit('change', positions.length > 2 ? positions.slice(0, -1) : [])">
        <Undo2 :size="14" />撤销
      </button>
      <button type="button" class="btn-outline btn-sm" :disabled="locked || positions.length < 2" @click="check = true">核对位置</button>
    </div>
  </div>
</template>

<style scoped>
.sequence, .tree-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 22px; min-height: 48px; }
.sequence span:not(.count) { display: flex; align-items: center; gap: 5px; color: var(--faint); font-size: 16px; font-variant-numeric: tabular-nums; }
.sequence .count { margin-left: auto; color: var(--faint); font-size: 13px; font-variant-numeric: tabular-nums; }
.sequence .placed:not(.count) { color: var(--ink); }
.sequence .placed svg { display: none; }
.sequence .placed:not(.count) { box-shadow: 0 2px 0 var(--ink); }
.sequence .next:not(.count) { color: var(--ink); font-size: 21px; font-weight: 600; }
.tree-area { display: grid; align-items: center; min-height: 240px; max-height: 51vh; padding: 20px 0; overflow: auto; border-block: 1px solid var(--line); }
.plot { position: relative; margin: auto; }
.point { position: absolute; transform: translate(-50%, -50%); }
.node, .slot { display: grid; place-items: center; width: 42px; height: 42px; border-radius: 50%; font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }
.node { background: var(--ink); color: var(--on-ink); }
.node.wrong { background: var(--alert); }
.slot { padding: 0; border: 1px solid var(--line-strong); background: var(--paper); color: var(--muted); }
.slot:not(:disabled):hover { border-color: var(--ink); color: var(--ink); }
line { stroke: var(--ink); stroke-width: 1.5; }
line.empty { stroke: var(--line-strong); }
.tree-actions { border-bottom: 1px solid var(--line); font-size: 14px; }
.tree-actions span { margin-right: auto; }
.tree-actions b { font-weight: 600; }
@media (max-width: 600px) {
  .sequence, .tree-actions { gap: 2px 14px; }
}
</style>
