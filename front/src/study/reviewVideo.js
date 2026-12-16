import { fmtClock } from '../lib/format.js'

const jobId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(id)
const time = n => Number.isFinite(n) && n >= 0 && Number.isSafeInteger(Math.round(n * 1000))

// A selected conversation may expand to several attached videos on the server.
// Only the generation envelope can confirm a single source, never the model's rows.
export function bindVideoSources(questions, confirmedId, selectedId) {
  return questions.map(({ sourceVideoId: _untrusted, ...row }) =>
    jobId(confirmedId) && confirmedId === selectedId ? { ...row, sourceVideoId: confirmedId } : row)
}

export function localMoment(video) {
  if (!['current', 'library'].includes(video?.source) ||
      !['speech', 'screen', 'keyframe'].includes(video.evidence_type) ||
      !jobId(video.video_id) || !time(video.seconds)) return null
  return { jobId: video.video_id, time: video.seconds }
}

export function noteMoment(url) {
  const match = /^frameseek:\/\/video\/([A-Za-z0-9_-]{1,96})\?ms=(\d{1,16})$/.exec(url)
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null
  return { jobId: match[1], time: Number(match[2]) / 1000 }
}

const platformUrls = {
  bilibili: /^https:\/\/www\.bilibili\.com\/video\/(?:BV[A-Za-z0-9]{10}|av[0-9]+)(?:\?p=[1-9][0-9]{0,4})?$/,
  youtube: /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/,
}

// Wrap untrusted titles/transcripts as inert inline code, never as live Markdown.
const literal = text => typeof text === 'string'
  ? text.slice(0, 240).replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/`/g, 'ˋ').trim() : ''

// Keep the cited moment stable while the player runs, including its one-second lead-in.
export function playbackCitation(id, seconds, title) {
  if (!jobId(id) || !time(seconds)) return null
  const ms = Math.round(seconds * 1000)
  return '> 视频 · `' + (literal(title) || '原片') + '`\n> [回看 ' + fmtClock(ms / 1000)
    + '](frameseek://video/' + id + '?ms=' + ms + ')'
}

export function videoCitation(video) {
  const title = literal(video?.title)
  const clip = localMoment(video)
  const web = video?.source === 'web'
  if (!title || (!clip && !web)) return null
  const url = typeof video.url === 'string' && Object.hasOwn(platformUrls, video.platform)
    && platformUrls[video.platform].test(video.url) ? video.url : ''
  if (web && !url) return null
  const platform = url ? (video.platform === 'bilibili' ? '哔哩哔哩' : 'YouTube') : '本地视频'
  const label = web ? '平台摘要' : video.source === 'current' ? '当前视频' : '知识库'
  const evidence = literal(video.evidence)
  const link = clip ? '[回看 ' + fmtClock(clip.time) + '](frameseek://video/' + clip.jobId + '?ms=' + Math.round(clip.time * 1000) + ')' : ''
  return ['> ' + label + ' · ' + platform + ' · `' + title + '`', evidence && '> `' + evidence + '`',
    link && '> ' + link, url && '> ' + url].filter(Boolean).join('\n')
}

// Check the owned snapshot again before loading any media, including saved links.
export function reviewPlayback(moment, job, source) {
  const duration = job?.video?.playable_duration ?? job?.video?.duration
  if (!jobId(moment.jobId) || !time(moment.time) || job?.job_id !== moment.jobId ||
      job?.video?.kind === 'images' || !Number.isFinite(duration) || moment.time >= duration) return null
  let closest = null
  for (const slot of job.slots || []) {
    if (slot.status !== 'ok' || !Number.isSafeInteger(slot.index) || slot.index < 0 ||
        !time(slot.time) || slot.time >= duration) continue
    if (!closest || Math.abs(slot.time - moment.time) < Math.abs(closest.time - moment.time)) closest = slot
  }
  return { original: source?.state === 'original', title: job.video.title || '视频', closest }
}

// A topic without material turns on web search in the practice composer.
// Seed new drills with public teaching examples, never the previous answer.
const examples = {
  '银行家算法': '安全性检查从 Work=Available 开始。若 Need 不超过 Work，可模拟该进程结束，再把 Allocation 归还给 Work。例：单类资源 Available=1，P1 已分配 2、尚需 1，P2 已分配 1、尚需 3。',
  '死锁': '死锁的四个必要条件为互斥、占有并等待、不可抢占和循环等待。两个进程分别占有一把互斥锁，再请求对方的锁。统一获取锁的次序可以破坏循环等待。',
  '二分查找': '在升序数组 [2,5,8,11,14,17,20] 中查找 14。下标从 0 开始，闭区间取中点时向下取整，比较后排除已经检查的中点。',
  '链表反转': '原链表 A → B → C → 空。用前驱和当前指针迭代反转，先保存当前节点的后继，再把 next 指向前驱，之后推进两个指针。结束时由前驱给出新头节点。',
  '进程调度': '先来先服务调度。A、B、C 分别在第 0、1、3 秒到达，需要 4、2、1 秒处理时间。周转时间等于完成时间减到达时间，等待时间还需减去处理时间。',
  '动态规划': '爬楼梯每步可走一级或两级。按最后一步分类，f(0)=1、f(1)=1、f(n)=f(n−1)+f(n−2)。从小到大填表可避免重复计算。',
}

export function variantMaterial(topic) {
  if (typeof topic !== 'string' || !Object.hasOwn(examples, topic)) return null
  return { title: topic + ' · 变式素材', text: topic + '。' + examples[topic] }
}
