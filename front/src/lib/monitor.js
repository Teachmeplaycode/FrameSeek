// What stands beside a conversation for a moment of the video: the monitor (components/Monitor.jsx) and the
// step cards (components/bench/StepsTab.jsx).

// The original video is playing: { detail: { jobId, time } }, several times a second.
export const PLAYING_EVENT = 'player:time'

/** The sampled frame closest to a time, among those that have a picture. */
export function frameAt(frames, time) {
  let best = null
  for (const frame of frames) {
    if (frame.src && (!best || Math.abs(frame.time - time) < Math.abs(best.time - time))) best = frame
  }
  return best
}

const lastAt = (list, time, startOf) => {
  let at = -1
  list.forEach((item, i) => { if (startOf(item) <= time) at = i })
  return at
}

/** Index of the chapter a time falls in, or -1. A gap belongs to the chapter before it. */
export const chapterAt = (chapters, time) => lastAt(chapters, time, (chapter) => chapter.start)

/** Index of the step card a time belongs to; before the first step, the first. */
export const stepAt = (steps, time) => Math.max(0, lastAt(steps, time + 0.5, (step) => step.time))

/** The sentence being said at a time. After its end it stays for `hold` seconds, unless the next one starts. */
export function lineAt(segments, time, hold = 4) {
  let line = null
  for (const segment of segments) {
    if (segment.start > time) break
    line = segment
  }
  return line && time <= (line.end ?? line.start) + hold ? line : null
}

/** [address, time] of the frames the agent's steps have fetched, oldest first, each once. */
export function fetchedFrames(calls) {
  const frames = new Map()
  for (const { data } of calls) {
    const times = data?.secs || data?.times
    data?.frames?.forEach((path, i) => {
      const time = Number(times?.[i] ?? data.timestamp ?? data.start)
      if (Number.isFinite(time)) frames.set(path, time)
    })
  }
  return [...frames]
}

/** The frames the running answer has fetched so far; none once it is done. */
export function watchedFrames(message) {
  if (message?.role !== 'assistant' || message.status !== 'running') return []
  return fetchedFrames((message.parts || []).flatMap((part) => (part.kind === 'steps' ? part.calls : [])))
}
