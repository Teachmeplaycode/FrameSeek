const MODULE_LOAD_ERROR_RE =
  /importing a module script failed|failed to fetch dynamically imported module|error loading dynamically imported module|chunkloaderror|loading (?:css )?chunk|unable to preload css/i

export const MODULE_LOAD_ERROR_MESSAGE =
  '文档解析组件加载失败（站点可能刚更新或网络波动），请刷新页面后重新导入。'

export function isDynamicModuleLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  return MODULE_LOAD_ERROR_RE.test(message)
}

export function formatModuleLoadError(error: unknown, fallback = '操作失败'): string {
  if (isDynamicModuleLoadError(error)) return MODULE_LOAD_ERROR_MESSAGE
  return error instanceof Error && error.message ? error.message : fallback
}
