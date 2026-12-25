import { ARCHIVED_HINT, archivedCommand, COMMANDS, commandFor, EXPRESSION_COMMAND, expressionCommandInput, QUIZ_COMMAND, quizCommandInput } from './commands.js'
import { clipIntent } from './clipRequest.js'
import { queryRange } from './timeRange.js'
import { wantsScreenshotLookup } from './requestScope.js'
import { isStudyQuizRequest } from '../study/studyVideo.js'
import { extractLinks, withoutLinks } from './links.js'
import { linkPlatform } from './platforms.js'

// Only explicit requests bypass the agent's contextual classifier. Keep the original words for
// display and execution. Ignore instructions that were quoted, negated or only asked about.
const QUOTED = /“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|\x60[^\x60]*\x60|『[^』]*』|'[^']*'/g
const NEGATED = /不要|不用|无需|不必|不想|不需要|不许|不能|禁止|取消|停止|并非|不是要|别再|请?勿|(?:^|请|先|暂时|帮我|但|也|就)别|(?:没(?:有)?|并未|从未)(?:让你|叫你|要求你)|(?:没(?:有)?|并未|并不|不再|不)(?:再)?卡(?:住|在)/
const USAGE = /怎么用|如何用|怎么做|如何做|怎么操作|怎么[开关]|在哪儿?打开|有什么用|什么意思|有什么区别|的用法|这[项个]功能|(?:说过|讲过|提过|提到|支持).{0,14}(?:吗|这个词)/
const EXPLANATION = /^(?:什么是|什么叫|为何|为什么|为啥|怎么|怎样|如何|教我|讲讲怎么|哪种|翻译|转述|改写|复述)|(?:怎么|如何|怎样)(?:分析|识别|总结|生成|出题|核查|慢放)|为什么要|为什么出题/
const SUMMARY = /(?:^|，)(?:请|麻烦|可以|能|帮我|帮忙|给我|做个|你|重新|再|分别|只|简单|快速|详细|分点|分段|简要|先)*(?:总结|概括|归纳|提炼)(?!是什么|的?(?:原理|用法|定义|算法))/
const MAIN_IDEA = /(?:视频|课程|影片|视频里)(?:主要讲了什么|的?主要内容是什么)/
const PAPERS = /(?:找|搜|推荐|检索|(?:^|请|帮我|给我|想|再)查|查一下|查查|列出|给我(?:[\d一二两三四五六七八九十几]+篇|相关)|有没有).{0,28}(?:论文|文献|学术研究|综述文章|研究综述)|(?:论文|学术文献)(?:检索|搜索|推荐)/
const FEATURE_QUESTION = /^(?:面部|人脸)?(?:表情(?:分析|识别|检测)|论文检索|文献检索|科普核查|慢放|慢速播放|逐帧播放|出题|总结|生成摘要|时间线)(?:工具|功能)?(?:通常|一般|主要|能否|是否|需要|会用|可以做|有什么|为什么|适合|依赖)/
const PLAYBACK_QUESTION = /(?:播放|放慢).{0,8}(?:持续多久|多长时间|几倍速才|耗时多久)/
const WORDING_QUESTION = /(?:这句话|这个表述|这种说法).{0,20}(?:通顺|礼貌|措辞|语法|语病)/
function requestText(input) {
  // An explanation can span commas, e.g. “为什么快进用二倍速，慢放用半倍速？”.
  // An explicit new request or a new sentence ends that context.
  return input.replace(QUOTED, '').split(/[；;。！？!?\n]|而是|但请|改成|改为|[，,](?=(?:请|帮我|麻烦))/)
    .filter(sentence => !/^\s*(?:为什么|为啥|为何|什么是|解释一下|翻译一下)/.test(sentence))
    .flatMap(sentence => sentence.split(/[，,]/))
    .filter(part => {
      const clause = part.trim().replace(/能不能|可不可以/g, '').replace(/^(?:请帮我|请|帮我|麻烦)/, '')
      if (!clause || NEGATED.test(clause) || EXPLANATION.test(clause) || USAGE.test(clause) || FEATURE_QUESTION.test(clause)) return false
      if (PLAYBACK_QUESTION.test(clause) || WORDING_QUESTION.test(clause) || /^(?:翻译|解释一下这句话)|有什么问题/.test(clause)) return false
      if (/是什么(?!表情)|(?:原理|的算法|定义)$/.test(clause)) return SUMMARY.test(clause) || MAIN_IDEA.test(clause)
      return true
    })
    .join('，').replace(/能不能|可不可以|能否/g, '').trim()
}

const FEELINGS = /(?:[他她]|这个人|主播|男生|女生|人物)(?:是|是不是|看着|看起来|现在|内心|心里|其实|到底|在|很|真的|真|真正|真心|假装|装作|有多){0,5}(?:开心|快乐|高兴|害怕|难过|伤心|生气)(?:吗|的?么|还是假[的装]|$)/

function expressionRequest(text) {
  // Voice, text sentiment and internal states are not visible facial cues.
  if (/表情包|语音|语气|音频|声音|声调|配音|台词|评论|弹幕|文字|文本|文案|字幕|情感倾向|内心|心理状态/.test(text)) return false
  if (/情绪/.test(text) && !/表情|面部|脸|人物|[他她]|这个人|视频里|视频中|画面|主播|演员|男生|女生/.test(text) && text !== '情绪分析') return false
  if (/讲的|提到|介绍|技术|方法|教程|模型|算法|原理|解释|论文/.test(text)) return false
  if (/(?:为什么|为啥|为何|原因|动机).{0,8}(?:笑|哭|皱眉|惊讶)/.test(text)) return false
  return /(?:分析|识别|检测|追踪|跟踪|标记|标出|观察|查看|找出|捕捉|扫描|看看|看一看|看一下|看下|判断).{0,24}(?:表情|神态|面部变化|脸部变化|情绪)/.test(text)
    || /(?:观察|分析|看看|梳理|标记|追踪).{0,16}(?:眉毛|眉头|嘴角|眼神|面部肌肉).{0,10}(?:变化|动作|动了|抬起|上扬)/.test(text)
    || /(?:表情|情绪|神态)的?(?:分析|识别|检测|跟踪|追踪|变化)|(?:他|她|这个人|人物|脸上).{0,8}什么表情/.test(text)
    || /(?:何时|什么时候|啥时候|哪一秒|几秒|哪里|哪段|哪些时候|找出|标记|标出|定位|找一下|找一找).{0,16}(?:笑(?:[了的得着]|起来|$)|微笑|大笑|哭了|皱眉|惊讶|生气)/.test(text)
    || /(?:笑了|微笑|大笑|哭了|皱眉|惊讶|生气).{0,10}(?:的时间|在几秒|在哪一秒|在哪段|的片段在哪)/.test(text)
    || /(?:笑|哭|皱眉|惊讶|吃惊|生气|害怕|悲伤|伤心|厌恶)(?:了|是|过|一共|总共|总计|出现|在|有){0,4}(?:哪一?秒|第几秒|几次|多少次|几回)/.test(text)
    || /(?:首次|第一次|最早|全片|整段视频|整个视频).{0,8}(?:笑|惊讶|生气|皱眉|哭|吃惊|伤心)(?:了|是|在|的|过|出现|$)/.test(text)
}

export function expressionGoal(question, range) {
  if (FEELINGS.test(requestText(question).replace(/\s/g, ''))) return 'boundary'
  if (/几次|多少次|几回|次数/.test(question)) return 'count'
  if (/第一次|首次|最早/.test(question)) return 'first'
  if (range?.[1] != null || /全片|全视频|整个视频|整段视频/.test(question)) return 'scan'
  return 'watch'
}

function verification(text) {
  const science = /科学|科普|营养|医学|医疗|健康|养生|食品|保健/
  const check = /核查|核实|查证|验证|核对|辟谣|可信|可靠|属实|靠谱吗|对不对|说得对吗|真假|是真的吗|有没有依据|科学吗|有没有问题|(?:是否|哪些|有没有|是不是).{0,8}(?:伪科学|符合科学共识|科学依据|科学性错误)/
  if (check.test(text) && (science.test(text) || /逐条|逐一|每个说法|全部说法|每条说法|所有说法|辟谣/.test(text))) return '科普核查'
  if (/核实|核查|查证|核对.{0,12}(?:数据|说法|来源)|(?:找|查|给出).{0,8}(?:原始出处|资料来源|来源链接)/.test(text)
      || /对照.{0,6}(?:官方|官网|原始|权威).{0,8}(?:查一?下|核对|确认|判断)|(?:日期|数据|年份|说法|结论).{0,6}(?:说对了吗|说得对吗|准确吗)/.test(text)
      || /(?:消息|说法|句话|数据|数字|结论|件事|内容|讲的|说的).{0,10}(?:属实|准确吗|是真的吗|有依据吗|有根据吗|靠谱吗|可信吗|是否真实|出自哪)/.test(text)) return '核实'
  return null
}

function inferCommand(question) {
  const request = requestText(question)
  const text = request.replace(/\s+/g, '')
  if (!text) return null
  const name = text.replace(/^(?:请|麻烦|帮我|给我|我想)*(?:调用|使用|用|启动)(?:一下|下)?/, '').replace(/(?:工具|命令|技能)$/, '')
  const direct = commandFor(/^gif$/i.test(name) ? 'GIF' : name)
  if (direct) return direct.key

  // The requested output takes precedence over its topic (e.g. papers about facial analysis).
  if (PAPERS.test(text)) return '论文'
  if (clipIntent(request)) return 'GIF'
  if (SUMMARY.test(text) || MAIN_IDEA.test(text)) return '总结'
  const quiz = request.replace(/(?:找|指|列|导|提取|识别)出题|整理题库|出题的?(?:思路|方式|策略|时)|给我题目的?答案/g, '')
  if (isStudyQuizRequest(quiz) || /(?:出|来)(?:点|些)(?:练习)?题|(?:出|编写?|生成|设计|制作|来|给我)(?:一份|一个|一套|一组|一场|个)?(?:随堂|课堂|课后)?(?:小测|测验)/.test(quiz)) return QUIZ_COMMAND
  if (FEELINGS.test(text)) return EXPRESSION_COMMAND
  const verify = verification(text)
  if (verify) return verify
  if (expressionRequest(text)) return EXPRESSION_COMMAND
  if (/按(?:照)?时间.{0,12}(?:列出|梳理|整理|复盘|记录|排序|标出)/.test(text)
      || /(?:分段|逐段|每一?[步章段节]).{0,8}(?:列出|写上|标注|注明|给出).{0,5}(?:时间|起止|时刻)|(?:列|生成|编写|整理|做).{0,8}(?:章节目录|章节表).{0,18}(?:时间|起止|几分|几秒)/.test(text)
      || /(?:整理|梳理|列出|生成|制作|给我|做|按|画出|标出).{0,12}时间[轴线]|(?:每段|逐段).{0,8}标.{0,6}时间/.test(text)) return '时间线'
  if (/(?:视频|课程|教程|讲座|这[一节堂]?课|内容|重点|知识点|要点|句话|字|一段话|分点|分别).{0,7}(?:总结|概括|归纳|提炼)/.test(text)
      || /(?:写|整理|生成|做|给我).{0,10}(?:摘要|内容提要|内容概要)(?!是|怎么|如何|的定义)/.test(text)
      || /(?:整理|梳理).{0,10}(?:重点|要点|知识点|主要内容)/.test(text)) return '总结'
  if (/^(?:帮我|请|麻烦|给我|可以|先|再|把)*(?:慢放|放慢|慢速播放)/.test(text)
      || /(?:用|按|以|调到|切到)?(?:半|四分之一|三分之一|二分之一|0\.[1-9]\d*|1\/[2-8])倍?速(?:播放|回放|重放|看)/.test(text)
      || /(?:逐帧|一帧一帧|慢动作).{0,5}(?:看|分析|检查|播放|回放|拆解)|(?:放慢|慢放).{0,6}(?:看|播放|回放|动作|速度)/.test(text)
      || /(?:\d秒|\d:\d\d|这一段|这段).{0,4}(?:慢放|放慢)/.test(text)) return '慢放'
  if (/细看|仔细(?:看|观察|检查)|放大(?:给我)?(?:看|查看|观察)|看清楚.{0,12}(?:画面|文字|细节)|局部放大/.test(text)
      || /(?:定格|放大).{0,10}(?:\d+[:：]\d\d|第?\d+秒)|(?:给我|做个|看看).{0,14}局部特写/.test(text)) return '细看'
  if (/我.{0,20}(?:卡在|卡住|跟不上了)/.test(text) && !/(?:视频|播放器|电脑|手机|网络|画面)(?:又|一直|突然)?卡住/.test(text)) return '卡点'
  if (/(?:教|带|指点|指导)我.{0,6}下一步|拆解.{0,15}(?:步骤|操作|过程|推导|卡点|衔接)/.test(text)
      || /(?:梳理|列出|分析|整理|讲解|拆分).{0,12}(?:操作步骤|操作流程|卡点|关键步骤)|(?:一步步|分步).{0,6}(?:拆|讲|解释|演示)/.test(text)) return '卡点'
  return null
}

const VIDEO_ONLY = new Set([EXPRESSION_COMMAND, QUIZ_COMMAND, '慢放', '细看', 'GIF'])
export function videoOnly(command) {
  return VIDEO_ONLY.has(command)
}

// This is a combination of deliverables, not another slash command. Only the
// user's affirmative clauses can request a clip. The model cannot opt into it.
function investigationGoal(question) {
  const text = requestText(question).replace(/\s/g, '')
  if (!text || expressionRequest(text) || /表情|微笑|[他她]笑|笑了|皱眉|惊讶|出题|试题|论文|核实|查证|核查|上网|联网|网上|网页|官网|全网/.test(text)) return null
  const first = /首次|第一次|最早|初次/.test(text)
  const last = /最后(?!再|把|请|整理|剪|做|给|生成|导出|，)|最晚|末次/.test(text)
  const before = /之前|此前|前后|前面|事发前|前因/.test(text)
  const after = /之后|此后|后续|前后|随后|后来|后面|接下来|事发后|后果/.test(text)
  const clip = /剪(?:一?段|一?个|出来|下来|成|辑|出|下|片)|截取(?!截图|画面|图片|一帧)|导出.{0,6}片段|(?:制成|做成|生成|导出|制作|做个).{0,7}(?:动图|gif|mp4|视频)/i.test(text)
  const report = /时间[轴线]|整理.{0,8}(?:证据|片段|画面|过程)|报告|复盘|列出.{0,8}(?:片段|证据|过程|时间点)/.test(text)
  const locate = /查找|帮我找|找出|找到|找一?找|找一下|找下|搜寻|寻找|检索|追查|排查|定位|出现|入镜|出镜|露面|提到|提及|说到|说出|经过|消失|离开画面/.test(text)
  if (!locate || !(report || clip || (before || after) && /发生|变化|经过|做了|看|动作|对比/.test(text))) return null
  // A description of the film's duration is not a seek point.
  const scope = text.replace(/\d+(?:\.\d+)?(?:分钟|秒钟?)(?:长)?的?(?=监控|视频|录像|原片|片子)/g, '')
  const pad = scope.match(/前后(?:各|再|都|多|保|留|取|看|截|剪|加|出|的)*(\d+(?:\.\d+)?|[一二三四五六七八九十两半])秒/)
  const padding = !pad ? null : pad[1] === '半' ? .5 : Number(pad[1]) || '零一二三四五六七八九十'.indexOf(pad[1].replace('两', '二'))
  const format = clip ? (/gif|动图/i.test(text) ? 'gif' : 'mp4') : null
  if (pad && !(padding >= .15 && padding <= (format === 'gif' ? 15 : 30))) {
    return { error: format === 'gif' ? 'GIF 最长 30 秒，请把前后各自的时长缩短到 15 秒以内。' : '请把前后各自的时长设在 0.15 至 30 秒之间。' }
  }
  const { range, error } = queryRange(pad ? scope.replace(pad[0], '') : scope)
  if (error) return { error }
  return {
    order: first && last ? 'all' : last ? 'last' : first ? 'first' : /全部|每[一]?次|所有/.test(text) ? 'all' : 'best',
    context: before && after ? 'both' : after ? 'after' : before ? 'before' : 'none',
    clip: format, ...(pad ? { padding } : {}),
    ...(range ? { start: range[0], ...(range[1] != null ? { end: range[1] } : {}) } : {}),
  }
}

// The same decision is used by both input fields, import completion and chat dispatch.
export function resolveTask(input, selected = null, { pictures = false, screenshots = false, skipMatch = false } = {}) {
  const question = (input || '').trim()
  if (archivedCommand(question, selected)) return { command: null, question, inferred: false, error: ARCHIVED_HINT }
  const chosen = commandFor(selected)
  if (chosen) return { command: chosen.key, question, inferred: false }
  if (question.startsWith('/')) {
    const key = question.match(/^\/([^\s：:，,]+)/u)?.[1]
    const entry = COMMANDS.find(c => c.key.toLowerCase() === key?.toLowerCase())
    const quiz = quizCommandInput(question)
    if (quiz !== null) return { command: QUIZ_COMMAND, question: quiz, inferred: false }
    const expression = expressionCommandInput(question)
    if (expression !== null) return { command: EXPRESSION_COMMAND, question: expression, inferred: false }
    if (entry) return { command: entry.key, question: question.slice(key.length + 1).replace(/^[\s：:，,]+/, ''), inferred: false }
    return { command: null, question, inferred: false }
  }
  const investigation = !skipMatch && !pictures && investigationGoal(question)
  if (investigation?.error) return { command: null, question, inferred: false, error: investigation.error }
  if (investigation) return { command: null, question, inferred: true, investigation }
  // The attached frame is a local lookup key, including “核实它在第几秒出现”.
  // Leave the command unset so the composer and dispatch select the same lookup.
  if (!skipMatch && screenshots && !pictures && wantsScreenshotLookup(question)) {
    return { command: null, question, inferred: false, ...(Number(screenshots) === 1 ? { lookup: true } : {}) }
  }
  const match = skipMatch ? null : inferCommand(question)
  const command = (pictures || screenshots) && videoOnly(match) ? null : match
  return { command, question, inferred: Boolean(command) }
}

// Keep research URLs in the question. Match platform and media links like the main chat.
export function chatTask(input, selected, { canImport, pictures, screenshots, skipMatch }) {
  const urls = canImport ? extractLinks(input) : []
  const links = urls.filter(url => linkPlatform(url)?.id || /\.(mp4|mov|webm|mkv|m4v|m3u8)(\?|#|$)/i.test(url))
  const content = !links.length ? input : links.length === urls.length ? withoutLinks(input)
    : links.reduce((text, url) => text.replaceAll(url, ''), input).trim()
  // Link extraction may consume a following Chinese delimiter and its command.
  const task = links.length && archivedCommand(input) ? input : content
  const result = resolveTask(task, selected, { pictures: pictures && !links.length, screenshots, skipMatch })
  return { ...result, links, content }
}
