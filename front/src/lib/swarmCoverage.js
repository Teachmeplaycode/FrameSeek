// Workers are stored in start order. An earlier worker may be the last one to finish.
export function swarmCoverage(calls, working) {
  let latest = null
  for (const call of calls) {
    if (call.tool === 'swarm.board' && call.data?.swarm?.task_progress) return call.data.swarm
    if (!working || call.tool !== 'swarm.worker') continue
    const next = call.data?.swarm_progress
    if (next?.task_progress?.completed_shards > (latest?.task_progress?.completed_shards ?? -1)) latest = next
  }
  return latest
}

// A later transcript block can renumber the sources while synthesis is running.
// Historical answers without a scoped terminal board keep the original tool output.
export function finalizeSwarmBoard(call, final) {
  const preview = call.data?.swarm
  if (call.tool !== 'swarm.board' || !final?.task_progress || !final.task_id || !final.media_id ||
      preview?.task_id !== final.task_id || preview?.media_id !== final.media_id) return call
  return { ...call, data: { ...call.data, swarm: final } }
}
