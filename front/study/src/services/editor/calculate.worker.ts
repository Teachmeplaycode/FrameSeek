import variant from '@jitl/quickjs-singlefile-mjs-release-sync'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import type { Calculation } from './calculate'

// Each run has a new VM with no DOM, network, storage or module loader.
// Only primitive strings cross the VM boundary. Never evaluate student code in the page.
async function execute(source: string, limit: number): Promise<Calculation> {
  const module = await newQuickJSWASMModuleFromVariant(variant)
  const vm = module.newContext()
  const deadline = performance.now() + 1200
  vm.runtime.setMemoryLimit(16 * 1024 * 1024)
  vm.runtime.setMaxStackSize(512 * 1024)
  vm.runtime.setInterruptHandler(() => performance.now() > deadline)
  let output = ''
  let exceeded = false
  try {
    const print = vm.newFunction('print', (...args) => {
      if (exceeded) throw new Error('输出太长')
      for (let i = 0; i < args.length; i++) {
        output += (i ? ' ' : '') + vm.getString(args[i]!)
        if (output.length > limit) {
          exceeded = true
          throw new Error('输出太长')
        }
      }
      output += '\n'
    })
    vm.setProp(vm.global, 'print', print)
    print.dispose()
    const setup = vm.evalCode('globalThis.console = { log: print, warn: print, error: print }')
    setup.dispose()
    const result = vm.evalCode(source, 'calc.js', { type: 'global' })
    try {
      if (exceeded) return { error: '输出太长，请只打印需要的计算结果。' }
      if (performance.now() > deadline) return { error: '计算超时，请检查循环或缩小数据规模。' }
      if (result.error) return { error: vm.getString(result.error).slice(0, limit) || '计算失败，请检查代码。' }
      if (!output && vm.typeof(result.value) !== 'undefined') output = vm.getString(result.value)
      return output.trimEnd().length > limit ? { error: '输出太长，请只打印需要的计算结果。' } : { output: output.trimEnd() }
    } finally { result.dispose() }
  } finally { vm.dispose() }
}

self.onmessage = async ({ data }: MessageEvent<{ source: string; limit: number }>) => {
  try {
    self.postMessage(await execute(data.source, data.limit))
  } catch {
    self.postMessage({ error: '无法完成计算，请检查代码或减少内存用量。' })
  }
}
