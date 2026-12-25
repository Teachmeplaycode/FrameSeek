import { archivedCommand } from './commands.js'
// Pending plans are drafts. Restore only a choice, never a request or an automatic jump.
// Use stable server IDs, not import row keys (which restart in every tab).
const keyFor = (scope, root) => 'frameseek.pending.v1.' + JSON.stringify([scope, root])
const lifetime = 24 * 60 * 60 * 1000
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)

// A pasted address can carry access parameters. Keep such drafts in memory only.
const safeInput = input => typeof input === 'string' && input.length <= 3000 && !/(?:https?:\/\/|data:|blob:|file:\/\/)/i.test(input)

function draft(task, sources) {
  const { id, input, command, options = {} } = task
  if (archivedCommand(input, command) || archivedCommand(input, options.command) || !task.linked || typeof id !== 'string' || !id || id.length > 96 || typeof command !== 'string' ||
      !safeInput(input) || !Array.isArray(task.keys)) return null
  const ids = sources.filter(source => validId(source.id) && task.keys.includes(source.key || source.id))
    .map(source => source.id)
  if (!ids.length || ids.length !== task.keys.length) return null
  // Only public API attachment handles may be saved. Never serialize user files or URLs.
  const images = (options.images || []).map(image => {
    const match = image?.url?.match(/\/api\/link-jobs\/([A-Za-z0-9_-]+)\/attachments\/([A-Za-z0-9_-]+)\.jpg$/)
    return match && match[2] === image.id && sources.some(source => source.id === match[1])
      ? { owner: match[1], id: image.id } : null
  })
  if (images.some(item => !item)) return null
  return { id, input, command, ids, images, initial: task.initial === true,
    selected: typeof options.command === 'string' ? options.command : null,
    ...(options.skipMatch === true ? { skipMatch: true } : {}),
    web: options.web === true, papers: options.papers === true, swarm: options.swarm === true }
}

export function savePendingTasks(scope, root, activity) {
  if (!scope || !validId(root)) return
  try {
    const key = keyFor(scope, root)
    const tasks = (activity?.pendingTasks || []).map(task => draft(task, activity.sources || [])).filter(Boolean)
    if (tasks.length) sessionStorage.setItem(key, JSON.stringify({ tasks, expires: Date.now() + lifetime }))
    else sessionStorage.removeItem(key)
  } catch { /* A restricted browser still has the in-memory draft. */ }
}

export function restorePendingTasks(scope, root, sources, apiUrl = path => path) {
  if (!scope || !validId(root)) return []
  try {
    const key = keyFor(scope, root)
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (!saved || !Array.isArray(saved.tasks) || !Number.isFinite(saved.expires) || saved.expires < Date.now()) {
      sessionStorage.removeItem(key)
      return []
    }
    const known = new Set(sources.map(s => s.job_id || s.id).filter(validId))
    return saved.tasks.flatMap(task => {
      const { id, input, command, ids, images } = task
      if (archivedCommand(input, command) || archivedCommand(input, task.selected)) return []
      if (typeof id !== 'string' || !id || id.length > 96 || !safeInput(input) || typeof command !== 'string' ||
          !Array.isArray(ids) || !ids.length || !ids.every(value => known.has(value)) ||
          !Array.isArray(images) || !images.every(image => known.has(image?.owner) && validId(image?.id))) return []
      const options = { imported: true, web: task.web === true, papers: task.papers === true, swarm: task.swarm === true,
        command: typeof task.selected === 'string' ? task.selected : null,
        ...(task.skipMatch === true ? { skipMatch: true } : {}),
        images: images.map(({ owner, id }) => ({ id, url: apiUrl('/api/link-jobs/' + owner + '/attachments/' + id + '.jpg') })) }
      return [{ id, input, command, options, keys: ids, linked: true, initial: task.initial === true }]
    })
  } catch { return [] }
}
