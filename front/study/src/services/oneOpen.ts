import { nextTick, reactive, ref, watch } from 'vue'

/** Where an opened line has gone after the one above it closed: back up, unless it already stands well. */
export async function bringUp(elementId: string) {
  await nextTick()
  const row = document.getElementById(elementId)
  if (!row) return
  const { top } = row.getBoundingClientRect()
  if (top < 56 || top > window.innerHeight * 0.45) row.scrollIntoView?.({ block: 'start' })
}

/**
 * A list of questions on a phone opens one at a time. What has been open once keeps what was written in it.
 * A list of one has nothing to choose from, so its question stands open from the start.
 */
export function useOneOpen(elementId: (id: string) => string, listed: () => string[]) {
  const open = ref('')
  const seen = reactive(new Set<string>())
  function show(id: string) {
    open.value = id
    seen.add(id)
    return bringUp(elementId(id))
  }
  function toggle(id: string) {
    if (open.value === id) open.value = ''
    else void show(id)
  }
  watch(() => {
    const ids = listed()
    return ids.length === 1 ? ids[0]! : ''
  }, (only) => {
    if (!only) return
    open.value = only
    seen.add(only)
  }, { immediate: true })
  return { open, seen, show, toggle }
}
