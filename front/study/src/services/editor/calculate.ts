import { CODE_VERDICT_LABELS, runCode } from '../judge/codeJudge'
import { publicStudyMode } from '../studyIdentity'

export const languages = {
  python: { label: 'Python', file: 'calc.py', example: 'values = [4, 7, 11]\nprint(sum(values))' },
  javascript: { label: 'JavaScript', file: 'calc.js', example: 'const values = [4, 7, 11]\nconsole.log(values.reduce((sum, x) => sum + x, 0))' },
  cpp: { label: 'C++', file: 'calc.cpp', example: '#include <iostream>\nint main() {\n    int sum = 0;\n    for (int x : {4, 7, 11}) sum += x;\n    std::cout << sum;\n}' },
}
export type CalcLanguage = keyof typeof languages
export type Calculation = { output: string; error?: never } | { error: string; output?: never }
export const MAX_OUTPUT = 4096

function runInBrowser(source: string, signal: AbortSignal): Promise<Calculation> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./calculate.worker.ts', import.meta.url), { type: 'module' })
    const stop = () => finish({ error: '已停止计算。' })
    function finish(result: Calculation) {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      worker.terminate()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ error: '计算超时，请检查循环或缩小数据规模。' }), 5000)
    signal.addEventListener('abort', stop, { once: true })
    worker.onmessage = (event: MessageEvent<Calculation>) => finish(event.data)
    worker.onerror = () => finish({ error: '浏览器计算环境未能加载，请刷新页面重试。' })
    worker.postMessage({ source, limit: MAX_OUTPUT })
  })
}

export async function calculate(lang: CalcLanguage, source: string, signal: AbortSignal): Promise<Calculation> {
  if (signal.aborted || !source.trim()) return { error: '请输入要计算的代码。' }
  if (lang === 'javascript') return runInBrowser(source, signal)
  if (publicStudyMode()) return { error: '网页版请使用 JavaScript。' }
  const result = await runCode(lang, source, [{ input: '', public: true }], signal)
  const first = result.cases[0]
  if (result.verdict !== 'executed' || first?.verdict !== 'executed') {
    return { error: (first?.stderr || CODE_VERDICT_LABELS[result.verdict] || '计算失败').slice(0, MAX_OUTPUT) }
  }
  const output = (first.output ?? '').trimEnd()
  return output.length > MAX_OUTPUT ? { error: '输出太长，请只打印需要的计算结果。' } : { output }
}
