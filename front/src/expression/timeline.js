// Three consecutive samples make a seekable cue. Gaps and seeks end a run.
// Keep only times and labels, in memory for this player.
export const MAX_CUES = 120
export function createTimeline() {
  let run, lastTime, segments = []
  const reset = () => { run = null; lastTime = undefined }
  function observe(result, time, still = false) {
    if (still || !result.label) {
      reset()
      return result
    }
    if (time === lastTime) return { status: 'pending' }
    if (!run || run.label !== result.label || time < lastTime || time - lastTime > 1) {
      run = { label: result.label, time, count: 0 }
    }
    lastTime = time
    if (++run.count < 3) return { status: 'pending' }

    // Playing from halfway through an already observed interval should not add a copy.
    if (!run.segment) {
      run.segment = segments.find(s => s.label === run.label && run.time <= s.end + 0.5 && time >= s.time - 0.5)
      if (!run.segment) {
        run.segment = { label: run.label, time: run.time, end: time }
        segments.push(run.segment)
        if (segments.length > MAX_CUES) segments.shift()
      }
    }
    const segment = run.segment
    segment.end = Math.max(time, segment.end)
    // A later pass can fill in an unobserved interval or connect two partial runs.
    const joined = segments.filter(s => s !== segment && s.label === segment.label &&
      s.time <= segment.end && s.end >= run.time)
    segment.time = Math.min(segment.time, run.time, ...joined.map(s => s.time))
    segment.end = Math.max(segment.end, ...joined.map(s => s.end))
    if (joined.length) segments = segments.filter(s => !joined.includes(s))
    return result
  }
  return {
    observe, reset,
    cues: () => segments.map(s => ({ ...s })).sort((a, b) => a.time - b.time),
  }
}
