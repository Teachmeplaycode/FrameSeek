import { requestedCount } from '../study/questionCount.js'

export const QUIZ_COMMAND = '出题'
export const EXPRESSION_COMMAND = '表情分析'

// Retired commands are display-only labels. Keep old records readable and never replay them.
export const ARCHIVED_HINT = '这条命令已下线。可以直接提问或选择其他任务。'
// Keep in sync with modules/agent/commands.py. Remove entire URLs, including
// command-like paths, and quoted speech before checking instruction boundaries.
const ARCHIVED_CONTEXT = /https?:\/\/[^\s，,；;。！？【】「」“”"'<>]+|\b(?:BV[\da-z]{10}|av\d+)\b|【[^】]*】(?:\s*[-–—]?\s*哔哩哔哩)?|“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|'[^']*'|`[^`]*`/gi
const ARCHIVED_INPUT = /^(?:请|麻烦)?(?:帮我|帮忙|你)?(?:(?:直接|立即|现在|再)?(执行|调用|使用|运行|启动|打开|用)(?:一下|一次|下)?(?:(?:(?:以下|下面|这条|这个)的?)?(?:旧|老)?(?:命令|指令|工具|技能))?[：:]?)?([/／]?)(反诈识别|抄作业)(?:工具|命令|技能)?(.*)$/u
export function archivedCommand(input = '', selected = null) {
  const key = typeof selected === 'string' ? selected : selected?.key
  if (key === '反诈识别' || key === '抄作业') return key
  if (typeof input !== 'string') return null
  const text = input.replace(ARCHIVED_CONTEXT, ' ').replace(/[^\S\r\n]/g, '').trim()
  for (const part of text.split(/[\r\n，,。；;！？!?]/)) {
    const match = ARCHIVED_INPUT.exec(part.replace(COMMAND_CHAIN, ''))
    if (!match) continue
    const [, verb, slash, name, tail] = match
    if (slash || /^[：:]/.test(tail) || (!tail && part === text.replace(/[。！!]+$/, ''))
      || (verb && (!tail || /^(处理|分析|检查|核对|看)/.test(tail)))) return name
  }
  return null
}

// Selected tasks remain metadata; the user's draft contains only their own question.
export const COMMANDS = [
  { key: '总结', icon: 'file-text', hint: '分点总结视频内容', text: '总结这个视频的主要内容，分 3–5 点，每点注明时间点。' },
  { key: '时间线', icon: 'clock', hint: '按时间列出关键事件', text: '按时间顺序列出视频里的关键事件和画面变化，每条注明时间点。' },
  { key: '卡点', icon: 'waypoints', hint: '拆解关键过程、衔接与卡点', text: '结合我的问题和实际素材，按顺序拆解视频中的关键过程、前后衔接和容易卡住的地方，每项注明时间点。软件讲操作，课程讲推导，影视讲镜头与剪辑表达。' },
  { key: QUIZ_COMMAND, icon: 'clipboard-list', kind: 'skill', hint: '从当前视频出题，可指定题数和题型', text: '根据当前视频的画面、转写和对话证据生成练习，默认 8 道题。可补充题数、题型和考查重点。' },
  { key: EXPRESSION_COMMAND, icon: 'scan-face', kind: 'skill', hint: '跟播标记表情，也能查首次和次数', text: '播放时标记表情变化，点时间回看。也可以问「他第一次笑在哪一秒」或「00:10 到 00:15 他笑了几次」。' },
  { key: '科普核查', icon: 'microscope', kind: 'skill', hint: '技能：逐条核查视频里的说法', text: '用科普核查技能，逐条核查这个视频里的健康和科学说法。' },
  { key: '核实', icon: 'search-check', hint: '查资料核实某个说法', text: '核实视频里的主要说法是否正确，请查资料并给出来源链接。' },
  { key: '论文', icon: 'graduation-cap', hint: '找相关的学术论文', text: '找几篇和这个视频主题相关的学术论文，说明它们和视频内容的关系。' },
  { key: '细看', icon: 'scan-eye', hint: '仔细看某一段画面', text: '仔细看 00:00 到 00:30 这段画面，描述具体发生了什么。' },
  { key: '慢放', icon: 'rewind', hint: '慢放复看几秒钟，看清动作', text: '慢放复看 00:00 到 00:02，一帧一帧看清楚这段动作是怎么发生的。' },
  { key: 'GIF', icon: 'clapperboard', hint: '截一段做成 GIF 或 MP4（表情包、存片段）', text: '我要这段的 GIF' },
]

// Only strip adjacent slash commands. Keep prose such as “/总结 请解释 /抄作业” intact.
const COMMAND_CHAIN = new RegExp('^(?:[/／](?:' + COMMANDS.map(c => c.key).join('|') + ')[：:]?)+(?=[/／])', 'iu')

export function commandFor(value) {
  const key = typeof value === 'string' ? value : value?.key
  return COMMANDS.find((command) => command.key === key) || null
}

// An exact slash command may also be sent with its arguments in a single message.
export function expressionCommandInput(draft) {
  const match = /^\/表情分析(?:$|[\s：:，,]+)/u.exec(draft)
  return match ? draft.slice(match[0].length).trim() : null
}

export function quizCommandInput(draft) {
  const match = /^\/出题(?:$|[\s：:，,]+|(?=[\d零一二两三四五六七八九十]))/u.exec(draft)
  return match ? draft.slice(match[0].length).trim() : null
}

export function quizQuestionCount(instruction) {
  if (/^[0-9]+$/.test(instruction.trim())) return Number(instruction.trim())
  const counted = instruction
    .replace(/(?:来|给我|设计|制作|编写|整理)\s*(?=[\d零一二两三四五六七八九十]+)/g, '出')
    .replace(/([\d零一二两三四五六七八九十]+)\s*个(?=.{0,4}题)/g, '$1道')
  return requestedCount(counted, 8)
}
