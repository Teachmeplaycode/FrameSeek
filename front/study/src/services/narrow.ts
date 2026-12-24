import { getCurrentScope, onScopeDispose, shallowRef } from 'vue'

/** A phone: one column, one bar on top. The same width as in the styles. */
export function useNarrow() {
  const media = window.matchMedia?.('(max-width: 760px)')
  const narrow = shallowRef(Boolean(media?.matches))
  const update = () => { narrow.value = Boolean(media?.matches) }
  media?.addEventListener?.('change', update)
  if (getCurrentScope()) onScopeDispose(() => media?.removeEventListener?.('change', update))
  return narrow
}
