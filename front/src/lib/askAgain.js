const rest = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** One lost answer is no reason to give up: `load` is called again after each of the `pauses`. */
export async function askAgain(load, pauses, pause = rest) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await load()
    } catch (error) {
      if (attempt >= pauses.length) throw error
      await pause(pauses[attempt])
    }
  }
}

/** What the next page will need, fetched once this one has settled. Not on a connection that is being saved. */
export function fetchAhead(loads) {
  if (navigator.connection?.saveData) return () => {}
  const run = () => { for (const load of loads) load().catch(() => {}) }
  const timer = setTimeout(() => { if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 5000 }); else run() }, 1800)
  return () => clearTimeout(timer)
}
