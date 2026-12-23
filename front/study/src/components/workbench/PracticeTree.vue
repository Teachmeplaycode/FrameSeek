<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Plus } from 'lucide-vue-next'
import { treePositions } from '../../services/workbench/spec'
import ToolFrame from './ToolFrame.vue'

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

const status = computed(() => check.value
  ? firstWrong.value >= 0 ? `从 ${props.values[firstWrong.value]} 开始位置有误，请检查沿途的大小关系。`
    : next.value !== undefined ? '已放置的节点位置正确' : '全部节点位置正确'
  : next.value !== undefined ? `点击空位插入 ${next.value}` : '已完成插入，可以核对位置。')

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
  <ToolFrame :status="status" :problem="check && firstWrong >= 0">
    <div class="sequence" aria-label="插入序列">
      <span v-for="(value, i) in values" :key="value" :class="{ placed: i < positions.length, next: i === positions.length }">{{ value }}</span>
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
            @click="emit('change', [...positions, node.path])"><Plus :size="16" /></button>
        </div>
      </div>
    </div>
    <template #actions>
      <button type="button" :disabled="locked || positions.length < 2" @click="emit('change', positions.length > 2 ? positions.slice(0, -1) : [])">撤销</button>
      <button type="button" :disabled="locked || positions.length < 2" @click="check = true">核对位置</button>
    </template>
  </ToolFrame>
</template>

<style scoped>
/* The numbers wait in a row and take their places on a dotted plane. */
.sequence { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 20px; min-height: 48px; padding: 6px 22px; border-bottom: 1px solid var(--line); color: var(--faint); }
.sequence .count { margin-left: auto; }
.sequence .placed { color: var(--ink); }
.sequence .next { padding: 1px 9px 0; border-radius: 5px; background: var(--signal); color: var(--signal-on); }
.tree-area { display: grid; align-items: center; min-height: 260px; max-height: 51vh; padding: 20px 0; overflow: auto; background: radial-gradient(var(--line) 1.2px, transparent 1.3px) 0 0 / 20px 20px; }
.plot { position: relative; margin: auto; }
.point { position: absolute; transform: translate(-50%, -50%); }
.node, .slot { display: grid; place-items: center; width: 42px; height: 42px; border-radius: var(--radius); }
.node { background: var(--wash); box-shadow: 0 0 0 1px var(--line-strong), 0 0 0 4px var(--paper); animation: land 0.24s var(--ease) backwards; }
@keyframes land { from { scale: 0.6; opacity: 0; } }
.node.wrong { background: var(--alert); color: var(--on-ink); }
.slot { padding: 0; border: 0; background: var(--paper); box-shadow: inset 0 0 0 1px var(--line-strong); color: var(--faint); }
.slot:not(:disabled):is(:hover, :focus-visible) { box-shadow: inset 0 0 0 2px var(--signal-lit); color: var(--signal-lit); }
line { stroke: var(--signal-lit); stroke-width: 2; }
line.empty { stroke: var(--line-strong); stroke-dasharray: 2 5; }
@media (max-width: 600px) {
  .sequence { gap: 2px 14px; padding-inline: 16px; }
}
</style>
