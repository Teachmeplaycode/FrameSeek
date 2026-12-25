// Speech is usable by absolute half-open intervals, independently of the order of arrival.
const fields = ['read', 'transcribed', 'silence', 'failed', 'indexed']
const sameRun = (a, b) => Boolean(a && b && a.job_id === b.job_id && a.run_id === b.run_id && a.source === b.source)
const inside = (time, [start, end]) => time >= start && time < end
const isSpan = (start, end) => Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start < end

function addRange(ranges, [start, end]) {
  if (!isSpan(start, end)) return ranges
  const out = []
  for (const [index, pair] of ranges.entries()) {
    if (pair[1] < start) out.push(pair)
    else if (pair[0] > end) {
      out.push([start, end])
      return out.concat(ranges.slice(index))
    } else {
      start = Math.min(start, pair[0])
      end = Math.max(end, pair[1])
    }
  }
  return [...out, [start, end]]
}

export function speechAt(coverage, time) {
  return ['indexed', 'silence', 'failed', 'read'].find(key => coverage?.[key]?.some(pair => inside(time, pair))) || 'pending'
}

// Reducer used in both import activity and the open job. A small replay window covers
// batched React updates. A longer gap is resolved by the panel's existing GET snapshot.
export function mergeTranscriptEvent(previous, event, jobId) {
  if (Number.isInteger(previous?.seq) && Number.isInteger(event.seq) && event.seq <= previous.seq) return previous
  const before = previous?.coverage
  const next = event.coverage
  if (!next) return event
  if (next.job_id !== jobId || next.source !== 'speech' || next.version !== 1
    || !next.run_id || !Number.isSafeInteger(next.revision) || next.revision < 0) return previous
  const matches = sameRun(before, next)
  if (matches && next.revision < before.revision) return previous
  if (next.delta && before && !matches) return previous
  if (matches && previous.status !== 'running' && event.status === 'running') return previous
  const patch = event.patch
  if (patch && (!sameRun(patch, next) || patch.revision !== next.revision || !isSpan(patch.start, patch.end)
    || !Array.isArray(patch.segments) || patch.segments.some(row => !isSpan(row?.start, row?.end)
      || row.start < patch.start || row.end > patch.end || typeof row.text !== 'string'))) return previous

  const coverage = { ...next }
  if (coverage.delta) {
    delete coverage.delta
    for (const key of fields) coverage[key] = (next[key] || []).reduce(addRange, before?.[key] || [])
  }
  let patches = matches ? previous.patches || [] : []
  if (patch && (!matches || patch.revision > before.revision)) patches = [...patches.slice(-15), patch]
  return { ...event, coverage, patches }
}

export function patchTranscript(snapshot, live) {
  const target = live.coverage
  if (!target) return null
  const base = sameRun(snapshot?.coverage, target) ? snapshot : null
  let revision = base?.coverage.revision || 0
  if (base && revision >= target.revision) return base
  let segments = base?.segments || []
  for (const patch of live.patches || []) {
    if (!sameRun(patch, target) || patch.revision <= revision) continue
    if (patch.revision !== revision + 1) return null
    const left = segments.findIndex(row => row.start >= patch.start)
    const right = left < 0 ? -1 : segments.findIndex(row => row.start >= patch.end)
    segments = [...(left < 0 ? segments : segments.slice(0, left)), ...patch.segments,
      ...(right < 0 ? [] : segments.slice(right))]
    revision = patch.revision
  }
  return revision === target.revision ? { coverage: target, segments } : null
}

export const TRANSCRIPT_EDIT = 'transcript:edit'

// Corrections are versioned independently of PCM delivery and can arrive before a
// slower GET completes. Carry only rows whose original timestamp still matches.
export function editTranscript(snapshot, detail) {
  if (!snapshot || !detail?.entity_review || !Array.isArray(detail.segments)) return snapshot
  const revision = detail.entity_review.revision
  if (!Number.isSafeInteger(revision) || revision <= (snapshot.entity_review?.revision ?? -1)) return snapshot
  const span = row => `${row.start}:${row.end}`
  const changes = new Map()
  for (const row of detail.segments) {
    if (!isSpan(row?.start, row?.end) || typeof row.text !== 'string') continue
    const key = span(row)
    const group = changes.get(key) || { byOriginal: new Map(), count: 0 }
    // A text-only update has no stable spelling to match. Only an interval
    // with exactly one edit and one existing utterance can identify it.
    group.fallback = !changes.has(key) && row.original_text == null ? row : null
    group.byOriginal.set(row.original_text || row.text, row)
    changes.set(key, group)
  }
  const rows = snapshot.segments || []
  for (const row of rows) {
    const group = changes.get(span(row))
    if (group) group.count++
  }
  const segments = rows.map(row => {
    const group = changes.get(span(row))
    if (!group) return row
    const exact = group.byOriginal.get(row.original_text || row.text)
    if (exact) return exact
    return group.count === 1 && group.fallback && row.original_text == null ? group.fallback : row
  })
  return { ...snapshot, segments, entity_review: detail.entity_review }
}
