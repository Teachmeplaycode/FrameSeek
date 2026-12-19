import { requestedCount } from '../study/questionCount.js'

export const QUIZ_COMMAND = '出题'

// Selected tasks remain metadata; the user's draft contains only their own question.
export const COMMANDS = [
  { key: '总结', icon: 'file-text', hint: '分点总结视频内容', text: '总结这个视频的主要内容，分 3–5 点，每点注明时间点。' },
  { key: '时间线', icon: 'clock', hint: '按时间列出关键事件', text: '按时间顺序列出视频里的关键事件和画面变化，每条注明时间点。' },
  { key: '卡点', icon: 'waypoints', hint: '拆解关键过程、衔接与卡点', text: '结合我的问题和实际素材，按顺序拆解视频中的关键过程、前后衔接和容易卡住的地方，每项注明时间点。软件讲操作，课程讲推导，影视讲镜头与剪辑表达。' },
  { key: QUIZ_COMMAND, icon: 'clipboard-list', kind: 'skill', hint: '从当前视频出题，可指定题数和题型', text: '根据当前视频的画面、转写和对话证据生成练习，默认 8 道题。可补充题数、题型和考查重点。' },
  { key: '科普核查', icon: 'microscope', kind: 'skill', hidden: true, hint: '技能：逐条核查视频里的说法', text: '用科普核查技能，逐条核查这个视频里的健康和科学说法。' },
  { key: '反诈识别', icon: 'shield-alert', kind: 'skill', hidden: true, hint: '技能：检查诈骗话术、引流与机构风险', text: '用反诈识别技能，看看这个视频有没有诈骗或引流风险。' },
  { key: '抄作业', icon: 'workflow', kind: 'skill', hidden: true, hint: '技能：整理最终节点图与参数（需开启抄作业）', text: '用抄作业技能，把视频里最终做出来的节点图、参数和连线完整整理出来。' },
  { key: '核实', icon: 'search-check', hidden: true, hint: '查资料核实某个说法', text: '核实视频里的主要说法是否正确，请查资料并给出来源链接。' },
  { key: '论文', icon: 'graduation-cap', hidden: true, hint: '找相关的学术论文', text: '找几篇和这个视频主题相关的学术论文，说明它们和视频内容的关系。' },
  { key: '细看', icon: 'scan-eye', hint: '仔细看某一段画面', text: '仔细看 00:00 到 00:30 这段画面，描述具体发生了什么。' },
  { key: '慢放', icon: 'rewind', hint: '慢放复看几秒钟，看清动作', text: '慢放复看 00:00 到 00:02，一帧一帧看清楚这段动作是怎么发生的。' },
  { key: 'GIF', icon: 'clapperboard', hint: '截一段做成 GIF 或 MP4（表情包、存片段）', text: '我要这段的 GIF' },
]

export function commandFor(value) {
  const key = typeof value === 'string' ? value : value?.key
  return COMMANDS.find((command) => command.key === key) || null
}

// An exact slash command may also be sent with its arguments in a single message.
export function quizCommandInput(draft) {
  const match = /^\/出题(?:$|[\s：:，,]+|(?=[\d零一二两三四五六七八九十]))/u.exec(draft)
  return match ? draft.slice(match[0].length).trim() : null
}

export function quizQuestionCount(instruction) {
  if (/^[0-9]+$/.test(instruction.trim())) return Number(instruction.trim())
  return requestedCount(instruction, 8)
}
