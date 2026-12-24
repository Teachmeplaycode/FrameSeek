import { recallApiUrl } from '../recallApi'
import { studyRequestHeaders } from '../studyIdentity'
import type { OnStep } from './importStep'

const SILENCE = 45_000 // ms without a byte, while sending and once the server reports (it does every ten seconds)
const FIRST_WORD = 180_000 // a local service answers only when the whole document is read
const RETRIES = [1500, 4000, 10_000] // ms: a dropped line, or the site being updated

class UploadError extends Error {
  readonly status: number // 0: the line broke
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}
const BROKEN = '网络中断，文件没有传完。请检查网络后重试。'

/** Reads server-sent events out of a text that keeps growing. */
function eventReader(onEvent: (name: string, data: string) => void) {
  let from = 0
  return (text: string, whole: boolean) => {
    for (;;) {
      if (!whole && text.startsWith('event: result', from)) return onEvent('result', '') // megabytes: read once it is all here
      const end = text.indexOf('\n\n', from)
      if (end < 0) return
      const block = text.slice(from, end)
      from = end + 2
      const name = /^event: ?(.*)$/m.exec(block)?.[1]
      const data = /^data: ?(.*)$/m.exec(block)?.[1]
      if (name && data !== undefined) onEvent(name, data)
    }
  }
}

function send<T>(path: string, file: File, signal?: AbortSignal, onStep?: OnStep): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const request = new XMLHttpRequest() // fetch cannot say how much of a file has been sent
    let timer: ReturnType<typeof setTimeout> | undefined
    let answer: { result: T } | undefined
    let refused: UploadError | undefined
    let receiving = false
    const settle = (finish: () => void) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      finish()
    }
    const cancel = () => { request.abort(); settle(() => reject(signal!.reason)) }
    const expect = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => { request.abort(); settle(() => reject(new UploadError(BROKEN, 0))) }, ms)
    }
    const streamed = () => request.getResponseHeader('Content-Type')?.includes('text/event-stream') ?? false
    const read = eventReader((event, data) => {
      if (event === 'result' && !data) {
        if (!receiving) onStep?.({ stage: 'receive' })
        receiving = true
      } else if (event === 'result') answer = { result: JSON.parse(data) as T }
      else if (event === 'queue') onStep?.({ stage: 'queue', ahead: Number(JSON.parse(data).ahead) || 0 })
      else if (event === 'progress') {
        const { stage, done, total } = JSON.parse(data)
        if (stage === 'render' || stage === 'scan') onStep?.({ stage, done, total })
      } else if (event === 'error') {
        const { status, detail } = JSON.parse(data)
        refused = new UploadError(detail || '文档导入失败，请稍后重试。', status || 500)
      }
    })

    request.open('POST', recallApiUrl(path))
    for (const [header, value] of Object.entries(studyRequestHeaders())) request.setRequestHeader(header, value)
    request.setRequestHeader('Accept', 'text/event-stream, application/json')
    request.upload.onprogress = (event) => {
      expect(event.loaded < event.total ? SILENCE : FIRST_WORD)
      onStep?.({ stage: 'upload', done: Math.min(event.loaded, event.total), total: event.total })
    }
    request.upload.onload = () => expect(FIRST_WORD)
    request.onprogress = () => {
      expect(SILENCE)
      if (request.status === 200 && streamed()) read(request.responseText, false)
    }
    request.onerror = () => settle(() => reject(new UploadError(BROKEN, 0)))
    request.onload = () => settle(() => {
      try {
        if (request.status !== 200) {
          let detail = ''
          try { detail = JSON.parse(request.responseText).detail } catch { /* a page of the gateway */ }
          return reject(new UploadError(typeof detail === 'string' && detail ? detail : '服务器暂时没有响应，请稍后重试。', request.status))
        }
        if (!streamed()) return resolve(JSON.parse(request.responseText) as T)
        read(request.responseText, true)
        if (answer) resolve(answer.result)
        else reject(refused ?? new UploadError(BROKEN, 0))
      } catch (error) {
        reject(error)
      }
    })
    signal?.addEventListener('abort', cancel, { once: true })
    const body = new FormData()
    body.append('file', file)
    expect(SILENCE)
    request.send(body)
  })
}

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal!.reason) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, ms)
  signal?.addEventListener('abort', stop, { once: true })
})

/** Send a PDF or a picture to be read. A broken line, or a server that is just being replaced, is tried again. */
export async function uploadDocument<T>(path: string, file: File, signal?: AbortSignal, onStep?: OnStep): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted()
    try {
      const result = await send<T>(path, file, signal, onStep)
      studyRequestHeaders() // The account may have changed while the document was read.
      return result
    } catch (error) {
      const again = error instanceof UploadError && [0, 408, 502, 503, 504].includes(error.status)
      if (!again || attempt === RETRIES.length) throw error
      await pause(RETRIES[attempt], signal)
    }
  }
}
