const MODULE_LOAD_ERROR_RE =
  /importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module|chunkloaderror|loading (?:css )?chunk|unable to preload css/i

export const MODULE_LOAD_ERROR_MESSAGE =
  '文档解析组件加载失败（站点可能刚更新或网络波动），请刷新页面后重新导入。'

export const STUDY_RELOAD_MESSAGE =
  '页面资源已更新或加载失败，请刷新页面后重试。'

export function isDynamicModuleLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  return MODULE_LOAD_ERROR_RELOAD_TEST(message)
}

function MODULE_LOAD_ERROR_RELOAD_TEST(message: string): boolean {
  return MODULE_LOAD_ERROR_RE.test(message)
}

export function formatModuleLoadError(error: unknown, fallback = '操作失败'): string {
  if (isDynamicModuleLoadError(error)) return MODULE_LOAD_ERROR_MESSAGE
  return error instanceof Error && error.message ? error.message : fallback
}

export function formatStudyModuleError(error: unknown, fallback = '操作失败'): string {
  if (isDynamicModuleLoadError(error)) return STUDY_RELOAD_MESSAGE
  return error instanceof Error && error.message ? error.message : fallback
}
