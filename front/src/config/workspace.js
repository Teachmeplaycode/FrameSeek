// Edit this file to tune copy and quick tasks. What moves behind the homepage is tuned in lib/backdrop.js.
// Project name: 帧寻 (finding the answer in the frames).
// URLs and file names use the plain slug.
const ENGLISH_NAME = 'FrameSeek'
export const BRAND = {
  name: `帧寻 ${ENGLISH_NAME}`,
  englishName: ENGLISH_NAME,
  slug: 'gongjing',
  product: '',
}

export const WORKSPACE_CONTENT = {
  // 帧寻 turns any long video into searchable, verifiable frame-level evidence.
  title: ['以帧寻真，', '万物皆可寻。'],
  subtitle: '以帧寻真，万物皆可寻——主动补看定位每一秒原帧证据',
  description: '导入任意长视频或录像，凭一句描述或一张截图主动补看，秒级定位可回看的原帧证据。',
  descriptionMobile: '凭描述或截图，秒级定位原帧证据。',
  sources: '支持 B 站、抖音、小红书、快手、视频号，也可附上截图提问',
  // Typed into the empty terminal one after the other: a thing it does, and how one asks for it.
  // At most 15 letters, so that a line fits a narrow phone.
  prompts: [
    { text: '粘贴视频链接，或写下问题' },
    { tag: '寻物', text: '白色玻璃杯藏在哪几秒？' },
    { tag: '步骤', text: '把这个教程拆成图文步骤' },
    { tag: '截图', text: '照着做卡住了，这是第几步？' },
    { tag: '核查', text: '他说的有依据吗？查证一下' },
    { tag: '慢放', text: '这个动作一帧一帧怎么做的？' },
    { tag: '剪辑', text: '把 00:54 到 00:58 做成 GIF' },
  ],
  suggestions: [
    { title: '寻找东西', description: '一句话，找到它在哪几秒', question: '白色玻璃杯出现在哪几秒？逐处核对原帧并标上时间' },
    { title: '过程拆解', description: '拆解关键过程，解释前后衔接', question: '拆解视频的关键过程，解释前后衔接并标上时间' },
    { title: '快速理解', description: '梳理主题、人物和主要事件', question: '总结这段视频的主要内容' },
    { title: '生成报告', description: '按时间顺序整理关键片段', question: '整理关键片段并写成分析报告' },
  ],
  // The same three for a picture set.
  pictureSuggestions: [
    { title: '读懂这组图', description: '逐张说清每张图讲了什么', question: '逐张总结这组图片的内容' },
    { title: '核查说法', description: '图里的说法有没有依据、是否夸大', question: '核查图片里的说法是否属实' },
    { title: '整理要点', description: '提炼成可以直接保存的清单', question: '把这组图片的要点整理成清单' },
  ],
}

export const CONTOUR_SETTINGS = {
  // Full-screen terrain is cropped at the viewport edges.
  width: 0.95,
  height: 1.25,
  tilt: 0.72,
  relief: 0.22,
  centerY: 0.62,
  levels: 42,
  cycle: 2.4,
  hold: 0.7,
  fade: 0.4,
}

