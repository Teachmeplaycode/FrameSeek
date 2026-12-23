import { defineComponent, h, onUnmounted, ref } from 'vue'

/** While a page of the module is on its way. A long line is named, so nobody takes it for a crash. */
export const ViewLoading = defineComponent({
  name: 'ViewLoading',
  setup() {
    const slow = ref(false)
    const timer = setTimeout(() => { slow.value = true }, 6000)
    onUnmounted(() => clearTimeout(timer))
    return () => h('p', { class: 'banner', role: 'status' }, slow.value ? '网络较慢，仍在加载…' : '正在加载学习页面…')
  },
})

export const ViewFailed = defineComponent({
  name: 'ViewFailed',
  setup: () => () => h('div', { class: 'banner banner--error', role: 'alert' }, [
    h('span', '学习页面加载失败，请检查网络后重新加载。'),
    h('button', { type: 'button', class: 'btn-dark', onClick: () => window.location.reload() }, '重新加载'),
  ]),
})

/** One lost packet is no reason to give up: the missing part is asked for twice more. */
export function tryAgain(_error: Error, retry: () => void, fail: () => void, attempts: number) {
  if (attempts > 2) fail()
  else setTimeout(retry, attempts * 700)
}
