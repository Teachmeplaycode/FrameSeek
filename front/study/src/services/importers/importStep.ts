/** How far a file has come, for the line under its name. Pages are counted once they are done. */
export type ImportStep =
  | { stage: 'shrink' | 'receive' | 'write' | 'organize' | 'save' }
  | { stage: 'upload' | 'render' | 'scan'; done: number; total: number }
  | { stage: 'queue'; ahead: number }
export type OnStep = (step: ImportStep) => void

export function stepText(step: ImportStep): string {
  switch (step.stage) {
    case 'shrink': return '正在压缩图片'
    case 'upload': return step.done < step.total ? `正在上传 ${Math.floor(step.done / step.total * 100)}%` : '已上传，等待处理'
    case 'queue': return step.ahead > 0 ? `排队中，前面还有 ${step.ahead} 份` : '马上轮到你'
    case 'render': return step.done < step.total ? `正在读取页面 ${step.done} / ${step.total}` : '正在识别文字'
    case 'scan': return step.done < step.total ? `正在识别文字 ${step.done} / ${step.total} 页` : '识别完成，正在取回结果'
    case 'receive': return '识别完成，正在取回结果'
    case 'write': return 'AI 正在出题'
    case 'organize': return 'AI 正在整理题目'
    case 'save': return '正在存入题库'
  }
}

/** The share of the present stage, null where nobody can say. */
export function stepShare(step?: ImportStep): number | null {
  return step && 'total' in step && step.total > 0 ? Math.min(1, step.done / step.total) : null
}
