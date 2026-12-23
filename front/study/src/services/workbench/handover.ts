// From the page where an exercise is put together to the one where it is answered.
export const still = () => !globalThis.matchMedia || matchMedia('(prefers-reduced-motion: reduce)').matches
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** A moment to see the exercise complete. Whoever asked for less motion goes straight on. */
export const glance = () => still() ? Promise.resolve() : pause(450)

/** Runs `open` and lets the exercise move from its preview to its place on the page that follows (styles/quiz.css). */
export async function handOver(open: () => Promise<void>) {
  if (still() || !document.startViewTransition) return open()
  const root = document.documentElement
  root.dataset.handover = ''
  const move = document.startViewTransition(async () => {
    await open()
    // The page of the quiz may still have to be loaded. Nothing is painted until this returns.
    for (let i = 0; i < 25 && !document.querySelector('.practice-board'); i++) await pause(16)
  })
  move.ready.catch(() => {})
  move.finished.catch(() => {}).finally(() => { delete root.dataset.handover })
  await move.updateCallbackDone
}
