const MODULE_LOAD_ERROR_RE =
  /importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module|chunkloaderror|loading (?:css )?chunk|unable to preload css/i
const OFFLINE_RE = /failed to fetch|load failed|networkerror|network error|network connection|internet connection|network request failed/i

export const MODULE_LOAD_ERROR_MESSAGE =
  '文档解析组件加载失败（站点可能刚更新或网络波动），请刷新页面后重新导入。'

export const OFFLINE_MESSAGE = '网络中断了，请检查网络后重试。'

export const STUDY_RELOAD_MESSAGE =
  '页面资源已更新或加载失败，请刷新页面后重试。'

export function isDynamicModuleLoadError(error: unknown): boolean {
  return MODULE_LOAD_ERROR_RE.test(error instanceof Error ? `${error.name} ${error.message}` : String(error ?? ''))
}

/** What a reader can act on. The words of the browser itself (its network, its database) are in English and
 *  say nothing to them. */
function readable(error: unknown, fallback: string): string {
  const { name = '', message = '' } = (error ?? {}) as Partial<Error>
  if (/[\u4e00-\u9fff]/.test(message)) return message
  if (name === 'QuotaExceededError' || /quota/i.test(message)) return '浏览器的存储空间满了，请删除一些旧题库后重试。'
  if (OFFLINE_RE.test(message)) return OFFLINE_MESSAGE
  if (message) console.warn(error)
  return fallback
}

export function formatModuleLoadError(error: unknown, fallback = '操作失败'): string {
  return isDynamicModuleLoadError(error) ? MODULE_LOAD_ERROR_MESSAGE : readable(error, fallback)
}

export function formatStudyModuleError(error: unknown, fallback = '操作失败'): string {
  return isDynamicModuleLoadError(error) ? STUDY_RELOAD_MESSAGE : readable(error, fallback)
}
