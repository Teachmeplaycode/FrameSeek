import { recallApiUrl } from '../recallApi'
import { publicStudyMode } from '../studyIdentity'
import type { CodeLanguage, CodeRunResult, CodeTest, CodeVerdict, ParsedQuestion } from '../../types'

export const CODE_VERDICT_LABELS: Record<CodeVerdict, string> = {
  executed: '运行结束',
  accepted: '通过',
  wrong_answer: '答案错误',
  compile_error: '编译错误',
  runtime_error: '运行错误',
  time_limit: '超出时限',
  output_limit: '输出超限',
}

export function defaultCodeLanguage(question: ParsedQuestion): CodeLanguage {
  return question.programming?.language ?? (/C\+\+|\bcpp\b/i.test(question.stem) ? 'cpp' : 'python')
}

export async function runCode(language: CodeLanguage, source: string, cases: (Omit<CodeTest, 'expected'> & { expected?: string })[], signal?: AbortSignal): Promise<CodeRunResult> {
  if (publicStudyMode()) throw new Error('网页版不运行代码。')
  const response = await fetch(recallApiUrl('/api/judge/runs'), {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language, source, cases }),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result?.verdict) {
    throw new Error(typeof result?.detail === 'string' ? result.detail : '无法连接本地判题服务，请重试')
  }
  return result
}
