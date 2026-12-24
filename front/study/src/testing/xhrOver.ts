/** Files are sent with XMLHttpRequest (uploadDocument.ts). In a test that answers `fetch`, this answers them the
 *  same way: vi.stubGlobal('XMLHttpRequest', xhrOver(fetch)). */
export function xhrOver(answer: (url: string, init: RequestInit) => Promise<Response>) {
  return class {
    upload: { onprogress?: (event: { loaded: number; total: number }) => void; onload?: () => void } = {}
    onload?: () => void
    onerror?: () => void
    onprogress?: () => void
    status = 0
    responseText = ''
    private url = ''
    private method = ''
    private headers = new Headers()
    private response?: Response
    private stop = new AbortController()

    open(method: string, url: string) { this.method = method; this.url = url }
    setRequestHeader(name: string, value: string) { this.headers.set(name, value) }
    getResponseHeader(name: string) { return this.response?.headers.get(name) ?? null }
    abort() { this.stop.abort() }

    async send(body: FormData) {
      try {
        const reply = await answer(this.url, { method: this.method, headers: this.headers, body, signal: this.stop.signal })
        if (this.stop.signal.aborted) return
        this.response = reply
        const { size } = body.get('file') as File
        this.upload.onprogress?.({ loaded: size, total: size })
        this.upload.onload?.()
        this.status = reply.status
        const reader = reply.body?.getReader()
        const decoder = new TextDecoder()
        for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
          if (this.stop.signal.aborted) return
          this.responseText += decoder.decode(part.value, { stream: true })
          this.onprogress?.()
        }
        this.onload?.()
      } catch {
        if (!this.stop.signal.aborted) this.onerror?.()
      }
    }
  }
}
