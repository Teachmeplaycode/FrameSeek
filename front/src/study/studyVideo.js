import { fmtClock } from '../lib/format.js'

// 问视频里的题怎么做仍然是观看提问。只有明确要求生成题目时走练习流程。
const QUIZ_COMMAND = /(?:^|\s)\/(?:出题|quiz)(?=$|\s|\d)/i
const QUIZ_REQUEST = /(?:出|生成|编写|设计|整理|制作|来|给我)\s*(?:一套|一组|一份|若干|几个|一些|[\d零一二两三四五六七八九十几]+\s*(?:个|道|套|份)?)?\s*(?:练习|测验|试卷|(?:(?:单项|多项|单|多)?选择|单选|多选|简答|填空|判断|计算|论述|应用|编程|练习|测试|模拟|复习)?题)|考考我|quiz\s+me|(?:make|create|generate|write)\s+(?:me\s+)?(?:a\s+|some\s+|\d+\s+)?(?:quiz(?:zes)?|questions?)\b/i

export function isStudyQuizRequest(instruction) {
  if (QUIZ_COMMAND.test(instruction)) return true
  return instruction.split(/[，,。；;！!？?\n]/).some((clause) =>
    !/(?:不用|不必|不要|不需要|无需|别)(?:再|给我|帮我)?\s*(?:出|生成|编写|制作|考考)/.test(clause) && QUIZ_REQUEST.test(clause))
}

// For a file attachment, preserve existing exercises unless the user requests
// new ones. "整理题库" and "找出题目中的错误" are common repair requests.
export function requestsDocumentQuiz(instruction) {
  const intent = instruction
    .replace(/整理|找出|指出|列出|导出|提取出|识别出|导入|(?:题库|题目|试题)(?:的)?(?:解析|答案|讲解)/g, '，')
    .replace(/重新/g, '')
    .replace(/新(?=题)/g, '')
  return isStudyQuizRequest(intent)
}

export function isVideoFile(file) {
  return Boolean(file && (file.type?.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)))
}

const WORKING = ['pending', 'queued', 'running']

// Read the first timed statement verbatim; the tool row already reports segment counts.
export function transcriptPreview(transcript) {
  const first = transcript?.segments?.find((segment) =>
    Number.isFinite(segment?.start) && typeof segment.text === 'string' && segment.text.trim())
  if (!first) return ''
  const words = Array.from(first.text.trim().replace(/\s+/g, ' '))
  const quote = words.length > 120 ? words.slice(0, 119).join('') + '…' : words.join('')
  return `${fmtClock(first.start)} 原声 · ${quote}`
}

export function videoEvidenceProgress(job, sourceKey, reportStep, observe, onTranscriptReady) {
  let framesDone = !job.running
  let transcript = job.transcript
  let previewRequested = false
  const available = new Set()
  const missing = new Set()
  const slots = new Set()
  let lastFrame
  let preview
  let lastPreviewUpdate = -Infinity
  let lastFrameUpdate = -Infinity
  const prefix = job.video.title || '视频'
  function collect(slot) {
    slots.add(slot.index)
    if (slot.status === 'ok') {
      missing.delete(slot.index)
      available.add(slot.index)
      if (Number.isFinite(slot.time)) lastFrame = { jobId: job.job_id, index: slot.index, time: slot.time }
    }
    if (slot.status === 'missing') {
      available.delete(slot.index)
      missing.add(slot.index)
      if (preview?.index === slot.index) preview = null
      if (lastFrame?.index === slot.index) lastFrame = null
    }
  }
  for (const slot of job.slots || []) collect(slot)
  const frames = (force = false) => {
    const now = Date.now()
    if (!force && now - lastFrameUpdate < 350) return
    lastFrameUpdate = now
    if (lastFrame && (!preview || framesDone || now - lastPreviewUpdate > 2000)) {
      preview = lastFrame
      lastPreviewUpdate = now
    }
    const time = lastFrame ? `，画面时间 ${fmtClock(lastFrame.time)}` : ''
    const detail = `已读取 ${available.size}/${slots.size} 帧${time}${missing.size ? `，${missing.size} 帧缺失` : ''}`
    reportStep({ id: `${sourceKey}-frames`, tool: 'sample_frames', status: framesDone ? 'done' : 'running', text: '抽取视频帧', detail })
    if (available.size) observe({ id: `${sourceKey}-frames`, text: `《${prefix}》${detail}。`, frame: preview })
  }
  const audio = () => {
    if (!transcript) return
    const state = WORKING.includes(transcript.status) ? 'running'
      : ['failed', 'unavailable'].includes(transcript.status) ? 'error' : 'done'
    const count = Number(transcript.count) || 0
    const detail = transcript.message || (count ? `已转写 ${count} 句` : state === 'running' ? '等待读取语音' : '没有可用语音')
    reportStep({ id: `${sourceKey}-speech`, tool: 'read_transcript', status: state, text: '读取视频语音', detail })
    if (transcript.status === 'done' && count > 0) {
      if (!previewRequested) {
        previewRequested = true
        onTranscriptReady?.()
      }
    } else if (state !== 'running') {
      observe({ id: `${sourceKey}-speech`, text: `《${prefix}》语音：${detail}。` })
    }
  }
  frames(true)
  audio()
  return {
    incomplete: () => !framesDone || WORKING.includes(transcript?.status),
    receive(event) {
      if (event.type === 'transcript') {
        transcript = event
        audio()
      } else if (event.type === 'frame' || event.type === 'missing') {
        collect({ ...event, status: event.type === 'frame' ? 'ok' : 'missing' })
        frames(available.size === 1)
      } else if (event.type === 'slots' || event.type === 'started') {
        framesDone = false
        for (const slot of event.slots || []) collect(slot)
        frames(true)
      } else if (event.type === 'done') {
        framesDone = true
        frames(true)
      }
    },
  }
}
