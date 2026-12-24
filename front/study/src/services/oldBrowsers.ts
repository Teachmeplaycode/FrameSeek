/** What a browser of 2023 does not have yet and this app asks for: iPhones before iOS 17.4, HarmonyOS 5, and the
 *  windows many Android apps open a page in. There an import used to end with "AbortSignal.any is not a function". */
export function fillIn(signal: { any?: unknown, timeout?: unknown } = AbortSignal) {
  signal.any ??= (signals: Iterable<AbortSignal>) => {
    const both = new AbortController()
    for (const one of signals) {
      if (one.aborted) {
        both.abort(one.reason)
        break
      }
      one.addEventListener('abort', () => both.abort(one.reason), { once: true, signal: both.signal })
    }
    return both.signal
  }
  signal.timeout ??= (ms: number) => {
    const late = new AbortController()
    setTimeout(() => late.abort(new DOMException('signal timed out', 'TimeoutError')), ms)
    return late.signal
  }
}

fillIn()
