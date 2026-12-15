import { frameSeekBase } from '../recallApi'
import { getStudyScope } from '../studyIdentity'
import type { LearningAttempt } from './trace'

type Video = {
  title: string
  platform: 'bilibili' | 'youtube' | 'local'
  url: string
  reason: string
  evidence: string
}
export type Recommendation = Video & (
  { source: 'web'; evidence_type: 'metadata' }
  | { source: 'current' | 'library'; video_id: string; seconds: number; evidence_type: 'speech' | 'screen' | 'keyframe' }
)

export type Suggestions = {
  diagnosis: { code: string; reason: string; follow_up?: string }
  videos: Recommendation[]
  web_status: 'off' | 'ok' | 'partial' | 'private_topic' | 'skipped' | 'unavailable'
}

export function localStudy() {
  if (frameSeekBase() === undefined || window.parent === window || getStudyScope() !== '') return false
  try {
    return window.parent.location.origin === window.location.origin
  } catch {
    // A cross-origin parent cannot host the private desktop bridge.
    return false
  }
}

const jobId = /^[A-Za-z0-9_-]{1,96}$/

export function validCard(card: Recommendation) {
  if (!card || !card.title || !card.reason || !card.evidence ||
      ![card.title, card.reason, card.evidence, card.url].every(s => typeof s === 'string')) return false
  if (card.source === 'web') {
    if (card.evidence_type !== 'metadata') return false
    return (card.platform === 'youtube' && /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(card.url))
      || (card.platform === 'bilibili' && /^https:\/\/www\.bilibili\.com\/video\/(?:BV[A-Za-z0-9]{10}|av\d+)(?:\?p=[1-9]\d{0,4})?$/.test(card.url))
  }
  return ['library', 'current'].includes(card.source) && ['speech', 'screen', 'keyframe'].includes(card.evidence_type)
    && ['local','bilibili','youtube'].includes(card.platform) && typeof card.video_id === 'string' && jobId.test(card.video_id)
    && Number.isSafeInteger(Math.round(card.seconds * 1000)) && Number.isFinite(card.seconds) && card.seconds >= 0
}

export function videoKey(card: Recommendation) {
  return card.source === 'web' ? card.url : card.video_id + '@' + Math.round(card.seconds * 1000)
}

export async function recommendations(
  attempt: LearningAttempt, sourceId: string | undefined, web: boolean, signal: AbortSignal,
): Promise<Suggestions> {
  if (!localStudy()) throw new Error('仅在本机可用')
  const current = sourceId && jobId.test(sourceId) ? sourceId : undefined
  const request = (session_id?: string) => fetch(frameSeekBase() + '/api/study/recommendations', {
    method: 'POST', credentials: 'same-origin', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attempt, session_id, include_library: true, allow_web: web }),
  })
  let response = await request(current)
  if (current && response.status === 404) response = await request()
  if (!response.ok || !localStudy()) throw new Error('检索不可用')
  const data: Suggestions = await response.json()
  if (!data?.diagnosis?.reason || !Array.isArray(data.videos)) throw new Error('结果不完整')
  return { ...data, videos: data.videos.filter(v => validCard(v) && (web || v.source !== 'web')).slice(0, 3) }
}
