import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { xhrOver } from '../../testing/xhrOver'
import { stepText, type ImportStep } from './importStep'
import { uploadDocument } from './uploadDocument'

const file = new File(['scan'], '扫描件.pdf')
const answer = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
const stream = (...parts: string[]) => new Response(new ReadableStream({
  async start(controller) {
    for (const part of parts) { controller.enqueue(new TextEncoder().encode(part)); await Promise.resolve() }
    controller.close()
  },
}), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('XMLHttpRequest', xhrOver(answer))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  answer.mockReset()
})

it('tells how far the file is, from the first byte to the last page', async () => {
  const result = { text: '1. 题目', ocr: { status: 'complete' } }
  const last = event('result', result)
  answer.mockResolvedValue(stream(event('queue', { ahead: 2 }), ': keep-alive\n\n', event('progress', { stage: 'render', done: 12, total: 12 }),
    event('progress', { stage: 'scan', done: 3, total: 9 }), last.slice(0, 30), last.slice(30)))
  const steps: ImportStep[] = []
  await expect(uploadDocument('/api/ocr/import', file, undefined, (step) => steps.push(step))).resolves.toEqual(result)
  expect(steps.map(stepText)).toEqual([
    '已上传，等待处理', '排队中，前面还有 2 份', '正在识别文字', '正在识别文字 3 / 9 页', '识别完成，正在取回结果',
  ])
  const [url, init] = answer.mock.calls[0]
  expect(url).toBe('/api/ocr/import')
  expect((init.headers as Headers).get('Accept')).toContain('text/event-stream')
})

it('takes the plain answer of a service that does not report', async () => {
  answer.mockResolvedValue(Response.json({ text: 'ok' }))
  await expect(uploadDocument('/api/ocr/import', file)).resolves.toEqual({ text: 'ok' })
})

it('shows what the server says, before and after the stream has begun, and does not ask again', async () => {
  answer.mockResolvedValueOnce(Response.json({ detail: '单个文件不能超过 20 MiB。' }, { status: 413 }))
  await expect(uploadDocument('/api/ocr/import', file)).rejects.toThrow('单个文件不能超过 20 MiB。')
  answer.mockResolvedValueOnce(stream(event('error', { status: 429, detail: '文档导入排队超时，请稍后再试。' })))
  await expect(uploadDocument('/api/ocr/import', file)).rejects.toThrow('排队超时')
  expect(answer).toHaveBeenCalledTimes(2)
})

it('sends the file again after a broken line, a broken answer and a server being replaced', async () => {
  answer.mockRejectedValueOnce(new TypeError('Load failed'))
    .mockResolvedValueOnce(stream(event('queue', { ahead: 1 }))) // the line broke before the result
    .mockResolvedValueOnce(new Response('<html>502</html>', { status: 502 }))
    .mockResolvedValueOnce(Response.json({ text: 'ok' }))
  const sent = uploadDocument('/api/ocr/import', file)
  await vi.advanceTimersByTimeAsync(20_000)
  await expect(sent).resolves.toEqual({ text: 'ok' })
  expect(answer).toHaveBeenCalledTimes(4)
})

it('gives up in words a reader understands, and stops when told to', async () => {
  answer.mockRejectedValue(new TypeError('Failed to fetch'))
  const lost = expect(uploadDocument('/api/ocr/import', file)).rejects.toThrow('网络中断')
  await vi.advanceTimersByTimeAsync(20_000)
  await lost
  answer.mockReset()
  answer.mockImplementation(() => new Promise(() => {}))
  const controller = new AbortController()
  const stopped = expect(uploadDocument('/api/ocr/import', file, controller.signal)).rejects.toThrow('不用了')
  controller.abort(new Error('不用了'))
  await stopped
  expect(answer).toHaveBeenCalledTimes(1)
})

it('takes a silent line for a broken one', async () => {
  answer.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(Response.json({ text: 'ok' }))
  const sent = uploadDocument('/api/ocr/import', file)
  await vi.advanceTimersByTimeAsync(50_000)
  await expect(sent).resolves.toEqual({ text: 'ok' })
})
