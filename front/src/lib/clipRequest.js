// "我要这段的 GIF", "把 2:03 到 2:08 做成表情包", "截一段视频下来": the person wants a piece of the
// video as a file, not an answer. Such a message opens the clip studio (components/ClipStudio.jsx)
// instead of going to the model.

const WANTS = /(gif|mp4|动图|表情包|截(个|一段|一下|成|取|下来|出来)|剪(一段|出来|下来)|片段.{0,4}(下载|导出|保存)|(下载|导出|保存).{0,6}(片段|这段|这一段)|做成.{0,4}(视频|mp4))/i
// …and it is asked of us ("我要", "帮我", "把 … 做成", "截一段"), not a question about the video —
// a software tutorial is full of those ("剪映里怎么导出这一段片段？", "PS 怎么做 GIF？").
const ASKS = /(我要|我想要|帮我|给我|请|麻烦|来(个|张|一张|段|一段)|^\s*把|(^|[，,\s])截(一段|个|成|下来)|做(个|一个|一张|成)|剪(一段|成|出来|下来)|制作|生成|^(导出|下载|保存|截取))/
const HOW = /怎么|怎样|如何|为什么|为啥|哪个|哪些|什么|是否|能不能|可以吗|吗[？?]?$|[？?]\s*$|快捷键|步骤|第几/
const SOUND = /mp4|视频片段|带声音|有声|做成.{0,4}视频|剪(一段|出来|下来)/i
const PICTURE = /gif|动图|表情包/i

/** { format: 'gif' | 'mp4' } when the text asks for a piece of the video, else null. */
export function clipIntent(text) {
  const request = text?.trim().replace(/^(可以|能不能|可不可以|能否)/, '').replace(/吗[？?]?$/, '')
  if (!request || !WANTS.test(request) || !ASKS.test(request) || HOW.test(request)) return null
  if (!/做成|制成|截成|剪成|导出|动图|gif/i.test(request) && /截.{0,16}(一帧|这帧|单帧|图片|截图|字幕)/.test(request)) return null
  if (/(分析|解释|介绍|评价|描述|识别|看看|看一下|总结|搜索).{0,12}(表情包|GIF|动图|MP4)/i.test(request) && !/做成|制成|截成|剪成|导出/.test(request)) return null
  return { format: SOUND.test(text) && !PICTURE.test(text) ? 'mp4' : 'gif' }
}
