import './services/oldBrowsers'
import { createPinia } from 'pinia'
import { createApp } from 'vue'
import '../../src/styles/fonts-pixel.css'
import './styles/base.css'
import './styles/pages.css'
import './styles/quiz.css'
import './styles/settings.css'
import App from './App.vue'
import { startStudySession } from './services/studyIdentity'

(window as { frameSeekStart?: () => void }).frameSeekStart?.() // scripts/steady/boot.js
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
