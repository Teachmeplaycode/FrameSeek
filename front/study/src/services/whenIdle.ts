/** Runs the work once the page has settled and has nothing else to do. Returns the function that calls it off. */
export function whenIdle(work: () => void, after = 600) {
  let idle = 0
  const timer = window.setTimeout(() => {
    if (window.requestIdleCallback) idle = window.requestIdleCallback(work, { timeout: 4000 })
    else work()
  }, after)
  return () => {
    window.clearTimeout(timer)
    window.cancelIdleCallback?.(idle)
  }
}
