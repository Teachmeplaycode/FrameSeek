// While a file is on its way: leaving the page asks first, and a phone's screen stays on, because a phone
// that goes to sleep takes the page and the upload with it. Returns the function that ends both.
export function holdPage() {
  const ask = (event) => {
    event.preventDefault()
    event.returnValue = ''
  }
  let held = true
  let lock = null
  const stayAwake = () => {
    if (document.visibilityState !== 'visible') return
    navigator.wakeLock?.request('screen').then((granted) => {
      if (held) lock = granted
      else void granted.release()
    }, () => {}) // refused, e.g. to save the battery: the upload goes on when the page is opened again
  }
  window.addEventListener('beforeunload', ask)
  document.addEventListener('visibilitychange', stayAwake)
  stayAwake()
  return () => {
    held = false
    window.removeEventListener('beforeunload', ask)
    document.removeEventListener('visibilitychange', stayAwake)
    void lock?.release().catch(() => {})
  }
}
