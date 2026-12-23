import { createPinia } from 'pinia'
import { createApp } from 'vue'
import '../../src/styles/fonts-pixel.css'
import './styles/base.css'
import './styles/pages.css'
import './styles/quiz.css'
import './styles/settings.css'
import App from './App.vue'
import { startStudySession } from './services/studyIdentity'

const RELOAD_KEY = 'study.preloadReloadAt'
window.addEventListener('vite:preloadError', (event) => {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0)
    if (Date.now() - last > 15_000) {
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()))
      event.preventDefault()
      window.location.reload()
    }
  } catch { /* ignore storage errors */ }
})

document.documentElement.toggleAttribute('data-frameseek-embedded', window.parent !== window)
const root = document.querySelector<HTMLElement>('#app')!
const notice = document.createElement('main')
notice.className = 'empty-panel'
notice.textContent = '正在确认学习账号…'
root.replaceChildren(notice)
void startStudySession(() => {
  const app = createApp(App).use(createPinia())
  app.mount(root)
  return () => app.unmount()
}, () => {
  const error = document.createElement('p')
  error.className = 'banner banner--error'
  error.setAttribute('role', 'alert')
  error.textContent = '暂时无法确认学习账号，已暂停访问题库。请检查网络后重试。'
  const retry = document.createElement('button')
  retry.className = 'btn-dark'
  retry.textContent = '重新加载'
  retry.onclick = () => window.location.reload()
  notice.replaceChildren(error, retry)
  root.replaceChildren(notice)
})
