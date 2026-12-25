import { commandFor } from './commands.js'
import { VIDEO_IMPORT_OVERVIEW } from './importProgress.js'
import { resolveTask } from './taskIntent.js'

// Reconstruct a turn from its own source and saved choices. Never read the current
// input, selected frame, open clip, or pasted links when replaying an old message.
export function retryTasks(messages, rootId, sources = [], pictures = false) {
  const bySource = new Map(sources.map(item => [item.id, item]))
  const turns = new Map()
  const plans = new Map()
  let last
  for (const message of messages) {
    if (message.role === 'user') {
      last = message
      if (message.turnId) turns.set(message.turnId, message)
      continue
    }
    if (message.manual || message.resume || message.archivedTask) continue
    const user = message.turnId ? turns.get(message.turnId) : last
    if (!user || user.archivedTask || (user.turnId && !message.turnId)) continue
    const options = user.options || {}
    const sourceId = message.source?.id || options.attachmentSourceId || rootId
    const images = options.images || user.images || []
    const selected = user.command || options.command
    if (selected && !commandFor(selected)) continue
    const overview = !selected && user.text === VIDEO_IMPORT_OVERVIEW
    const source = bySource.get(sourceId)
    const planned = overview ? { command: null } : resolveTask(user.text, selected, {
      pictures: source ? source.kind === 'images' : pictures,
      screenshots: images.length,
      skipMatch: options.skipMatch,
    })
    if (planned.error) continue
    plans.set(message.id, {
      id: message.id, input: user.text, sourceId, command: planned.command,
      ...((planned.lookup || options.review) && !options.investigation && !options.frameIndices?.length
        && !options.skipMatch && !planned.command ? { lookup: true } : {}),
      attachments: user.attachments || [],
      options: { ...options, ...(options.autoOverview ? { autoOverview: false } : {}),
        command: selected, images, overview, sourceIds: [sourceId] },
    })
  }
  return plans
}
