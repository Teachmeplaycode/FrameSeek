import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { retryTasks } from '../src/lib/retryTasks.js'
import { COMMANDS, quizQuestionCount } from '../src/lib/commands.js'
import { chatTask, resolveTask } from '../src/lib/taskIntent.js'

const examples = {
  总结: ['帮我总结一下这个视频', '提炼这节课的重点', '用三句话概括主要内容', '整理一下知识点', '这段视频主要讲了什么？', '能给我做个总结吗', '请帮忙提炼视频要点', '这门课挺长的，帮我归纳一下'],
  时间线: ['帮我梳理下时间线', '按时间顺序列出关键事件', '把视频里的关键片段按时间整理一下', '给每段标上时间戳', '给我一份视频的时间轴', '按照时间先后整理重要节点'],
  卡点: ['拆解视频的关键过程，解释前后衔接并标上时间', '我跟着做卡住了，接下来点哪里？', '梳理一下操作步骤', '这个推导能不能一步步拆开讲'],
  出题: ['根据这段视频出三道选择题', '帮我生成 5 道判断题', '考考我', '出一套练习题', '来 3 道题练习一下', '用这个视频给我出题', '请生成一套练习', '根据视频编写5道计算题', '给我出几道编程题', '再来两道多选题'],
  表情分析: ['分析这个人的表情', '分析一下他的表情', '帮我看看视频里这个人的面部表情变化', '从 01:20 开始分析她的表情', '表情分析', '他什么时候笑了？', '标出他微笑的片段', '识别一下视频里人物的情绪变化', '可以帮我分析下表情吗？', '看一下这个人脸上的表情', '他是什么表情？', '她哪一秒笑得最明显', '帮我找出有人在笑的时间点', '识别这个人的面部动作和表情'],
  科普核查: ['逐条核查视频里的健康说法', '这段科普说的靠谱吗？', '核查一下这个视频的科学性', '帮我把视频里的说法逐条辟谣'],
  核实: ['帮我核实一下这个说法', '查证视频中提到的数据', '核实这个结论，给出来源链接', '这条消息是真的吗？', '这个说法可信吗？', '帮我查一下他讲的内容是否属实'],
  论文: ['找几篇相关论文', '帮我搜一下这个方向的学术文献', '有没有支持这个观点的研究论文？', '推荐几篇相关论文', '搜几篇文献', '检索一下相关的学术研究'],
  细看: ['帮我仔细看看 00:10 到 00:20 的画面', '细看一下这一段', '放大看看第 10 秒的画面细节', '看清楚 01:20 画面里的文字'],
  慢放: ['慢放第 3 秒到第 5 秒', '把 00:10 到 00:14 放慢看看', '逐帧看一下他的手部动作', '帮我一帧一帧地看这段', '请慢速播放 00:20 到 00:23', '帮我放慢 5 秒至 7 秒这段'],
  GIF: ['把 00:10 到 00:14 做成表情包', '帮我截一段带声音的 MP4', '可以帮我把他笑的那段做成 GIF 吗？', '导出这段视频片段', '把这段导出成MP4', '帮忙做一张动图'],
}

test('every command has examples and accepts explicit arguments without turning templates into user text', () => {
  assert.deepEqual(Object.keys(examples).sort(), COMMANDS.map(c => c.key).sort())
  for (const { key } of COMMANDS) {
    for (const suffix of ['', ' 关注后半段', '：关注后半段']) {
      assert.deepEqual(resolveTask('/' + key + suffix), { command: key, question: suffix ? '关注后半段' : '', inferred: false })
    }
  }
})
for (const [command, texts] of Object.entries(examples)) {
  test('routing /' + command + ' preserves the actual request', () => {
    for (const question of texts) assert.deepEqual(resolveTask(question),
      { command, question, inferred: true }, question)
  })
}

test('a selected task wins, then explicit commands, then the user’s requested result', () => {
  assert.equal(resolveTask('分析这个人的表情', '总结').command, '总结')
  assert.equal(resolveTask('/出题3', '论文').command, '论文')
  assert.equal(resolveTask('/总结 分析这个人的表情').command, '总结')
  assert.equal(resolveTask('/gif 00:03').command, 'GIF')
  assert.equal(resolveTask('/出题3').question, '3')
  assert.equal(resolveTask('不要分析表情，只总结内容').command, '总结')
  assert.equal(resolveTask('不用总结，给我出三道题').command, '出题')
  assert.equal(resolveTask('别出题，帮我慢放 00:05 到 00:08').command, '慢放')
  assert.equal(resolveTask('找几篇关于表情识别的论文').command, '论文')
  assert.equal(resolveTask('总结一下这篇论文的主要内容').command, '总结')
  assert.equal(resolveTask('把他表情变化那段做成动图').command, 'GIF')
  assert.equal(quizQuestionCount(resolveTask('根据这个视频给我出三道选择题').question), 3)
  assert.equal(quizQuestionCount(resolveTask('来 4 道判断题').question), 4)
  assert.equal(quizQuestionCount(resolveTask('再来两道多选题').question), 2)
  assert.equal(quizQuestionCount(resolveTask('编写5道计算题').question), 5)
  assert.equal(quizQuestionCount(resolveTask('出3个选择题').question), 3)
})
test('usage questions, negation, quotes, knowledge questions and other modalities stay ordinary questions', () => {
  for (const q of [
    '', '讲了什么', '她为什么笑了？', '表情', '这张脸是谁', '如何分析这个人的表情？', '什么是表情分析',
    '教我怎么做人脸表情识别', '解释表情识别的算法', '他讲的是表情分析吗？', '他为什么做出这个表情',
    '别分析他的表情', '先不用帮我出题', '不要慢放', '请不要帮我做 GIF', '这个人没有笑吗？',
    '“分析这个人的表情”是什么意思？', '翻译这句话：分析这个人的表情', '他说“帮我总结一下”了吗？',
    '分析这段文字的情绪', '分析评论区的情绪变化', '听声音分析这个人的情绪', '这里用了哪种表情包？',
    '怎么用慢放功能？', '这段慢放镜头有什么用？', 'PS 怎么做 GIF？', '剪映里怎么导出这一段片段？',
    '什么是电信诈骗？', '论文里提到了哪些实验？', '时间线是什么？', '总结和概括有什么区别？',
    '老师为什么出题？', '这道题怎么解', '第三步点哪个按钮？', '这支笔在哪里出现过？', '/未知 分析表情',
    '帮我分析这个表情包', '帮我解释一下这个 GIF', '视频里怎么分析他的表情？', '教我用这个软件做表情分析',
    '老师出题的思路是什么', '找出题目中的错误', '指出题目中的矛盾', '他讲了几道题？', '解析这道选择题',
    '这条时间线有什么问题？', '时间线在哪儿打开？', '视频中提到论文的原话是啥', '这个老师说的抄作业是什么意思',
    '他是不是在讲反诈识别的原理？', '这篇论文讲了什么？', '老师说过要核实吗？', '抄作业这个功能怎么开',
    '不要帮我分析表情，只讲讲这个人说了什么', '他有没有说过诈骗这个词？', '解释一下慢放这项功能',
  ]) assert.deepEqual(resolveTask(q), { command: null, question: q, inferred: false }, q)
})

test('a photo question cannot launch a video tool, an explicit command remains available for validation', () => {
  for (const q of ['分析这个人的表情', '帮我截一段视频', '出三道题', '慢放一下', '仔细看看 00:30 的画面']) {
    assert.equal(resolveTask(q, null, { pictures: true }).command, null)
  }
  assert.equal(resolveTask('/表情分析', null, { pictures: true }).command, '表情分析')
  assert.equal(resolveTask('总结这组图', null, { pictures: true }).command, '总结')
})

test('words like verify cannot turn a frame lookup with a screenshot into a fact check', () => {
  const options = { screenshots: true }
  for (const question of ['请核实这辆车在视频里第几秒出现', '核查这张截图对应哪个时间点', '请在视频中找到这辆车']) {
    assert.deepEqual(resolveTask(question, null, options), { question, command: null, inferred: false, lookup: true })
    assert.ok(!resolveTask(question, null, { screenshots: 2 }).lookup)
    assert.ok(!resolveTask(question, null, { screenshots: 1, skipMatch: true }).lookup)
    assert.equal(resolveTask(question, '慢放', options).command, '慢放')
    assert.equal(resolveTask('/时间线 ' + question, null, options).command, '时间线')
  }
  assert.equal(resolveTask('请核实这辆车的官方售价，车型为 2024 年款小米 SU7', null, options).command, '核实')
})

test('the requested deliverable takes precedence over a topic or a cue in the wording', () => {
  const tasks = [
    ['帮我搜一下表情包相关的论文', '论文'],
    ['帮我找几篇有关出题策略的论文', '论文'],
    ['给我搜几篇讨论人脸识别原理的文献', '论文'],
    ['给我总结一下这篇论文', '总结'],
    ['总结一下视频说的是什么', '总结'],
    ['这段视频的主要内容是什么', '总结'],
    ['分析这个人的表情变化，标出时间线', '表情分析'],
    ['这个人什么时候笑？', '表情分析'],
    ['找一找他笑得最灿烂的镜头', '表情分析'],
    ['这段剪成动图', 'GIF'],
    ['把 00:01 到 00:05 剪出来', 'GIF'],
    ['把这个人笑的片段剪出来', 'GIF'],
    ['这条视频是不是在传播伪科学', '科普核查'],
    ['这个博主讲的健康知识有没有问题', '科普核查'],
    ['那个 85 种药的数据出自哪里', '核实'],
    ['这个卖保健品的直播是不是在忽悠老人', null],
  ]
  for (const [question, command] of tasks) assert.equal(resolveTask(question).command, command, question)
})

test('tool names in questions about features or existing materials do not start actions', () => {
  for (const { key } of COMMANDS) {
    for (const question of [key + '是什么？', key + '怎么用？', '支持' + key + '吗？', '请不要' + key, '什么是' + key]) {
      assert.equal(resolveTask(question).command, null, question)
    }
  }
  for (const question of [
    '这个工具支持表情分析吗', '表情分析怎么关闭', '如何使用论文检索功能？', '帮我截取00:30的一帧',
    '帮我截取这一帧的图片', '推荐几篇讲解时间线的教程', '这个片段在时间线上的位置在哪',
    '给我题目的答案', '这个视频里老师出题时说了什么', '帮我看一下这个 MP4 能不能打开',
    '他刚才提到了表情分析吗', '给我讲讲表情分析的原理', '这篇论文的出处是什么',
  ]) assert.equal(resolveTask(question).command, null, question)
})

test('eleven active tasks can also be requested by name without learning slash syntax', () => {
  for (const { key } of COMMANDS) {
    for (const text of ['请调用' + key + '工具', '帮我用一下' + key, '使用 ' + key + ' 命令']) {
      assert.deepEqual(resolveTask(text), { command: key, inferred: true, question: text })
    }
    assert.equal(resolveTask('不用调用' + key + '工具').command, null)
  }
  assert.equal(resolveTask('请帮我查几篇论文').command, '论文')
  assert.equal(resolveTask('查文献').command, '论文')
  assert.equal(resolveTask('帮我出点题').command, '出题')
})

test('a description of a feature or an explicitly absent problem is not an order', () => {
  for (const question of [
    '我跟着视频做没有卡住，只问一下他现在用的工具是什么？', '刚刚我没卡住，他点了哪一个选项？',
    '我不卡在这里了，旁边写了什么？', '我发现视频卡住了，网速太慢怎么办？',
    '表情分析一般会观察哪些面部特征？', '面部表情识别的基本原理是什么？',
    '论文检索一般需要哪些条件？', '随堂小测怎么制作？', '教我怎样做章节目录',
    '我没让你总结这段教程', '这篇论文的内容摘要是引言吗？', '慢速播放一秒会用多长时间？',
    '他说的“对照官方信息查一下”是什么意思？', '你觉得这句话符合科学共识这个表述通顺吗？',
    '为什么快进用二倍速，慢放用半倍速？', '定格特写是一种什么镜头？',
    "字幕里有'分析人物表情'这几个字吗？", '『核实这个说法』出现了几次？',
  ]) assert.deepEqual(resolveTask(question), { question, command: null, inferred: false }, question)
  assert.equal(resolveTask('我并没有卡住，请总结视频').command, '总结')
  assert.equal(resolveTask('我没让你分析表情，帮我出两道题').command, '出题')
})

test('alternate requests are stable in chat and on import, including a cleared match', () => {
  for (const [command, question] of [
    ['总结', '能不能把这一课总结成几个要点？'], ['总结', '看完这节课，帮我写一段内容摘要。'],
    ['时间线', '给我列个视频章节目录，每章写上开始时间'], ['时间线', '分段列出时间范围和每一段的标题'],
    ['卡点', '我跟着老师操作到 01:29 就卡住了，帮我看下一步'], ['卡点', '我跟不上了，请从这里带我做下一步'],
    ['卡点', '不知道这一步怎么下手，请指点我下一步。'], ['出题', '给我编一份随堂小测，三道选择题'],
    ['表情分析', '看看讲解的人脸上眉毛和嘴角有什么变化'], ['科普核查', '检查视频里的说法是否符合科学共识'],
    ['核实', '这个发布日期说对了吗？能对照官方资料查一下吗？'], ['论文', '推荐两篇这个方向的综述文章，写上发表时间。'],
    ['细看', '把这一帧右下方放大给我看看'], ['细看', '定格在 01:12，给我一个局部特写'],
    ['慢放', '用四分之一倍速播放 00:40 到 00:45'], ['慢放', '请用0.5倍速播放第11秒到第17秒'],
  ]) {
    assert.deepEqual(resolveTask(question), { command, question, inferred: true }, question)
    assert.equal(chatTask('https://www.bilibili.com/video/BV1TEST00001\n' + question, null, { canImport: true }).command, command)
    assert.deepEqual(resolveTask(question, null, { skipMatch: true }), { command: null, question, inferred: false })
  }
  assert.equal(quizQuestionCount('编一份随堂测验，两道判断题就好'), 2)
})

const archivedExamples = JSON.parse(readFileSync(new URL('../../backend/tests/agent/archived_examples.json', import.meta.url)))
for (const [text, retired] of archivedExamples) {
  test('COMPAT-02 · archived requests and ordinary mentions · ' + text, () => {
    const messages = [{ role: 'user', text }, { role: 'assistant', id: 'old' }]
    assert.equal(Boolean(resolveTask(text).error), retired)
    assert.equal(Boolean(chatTask(text, '总结', { canImport: true }).error), retired)
    assert.equal(retryTasks(messages, 'source').size, retired ? 0 : 1)
  })
}

test('retired tools stay unavailable for old drafts, direct requests and inferred topics', () => {
  assert.equal(COMMANDS.length, 11)
  const retired = {
    反诈识别: ['这个视频是不是在骗人？', '看看有没有诈骗或引流风险', '这是不是骗局？', '帮我识别一下诈骗话术', '检查有没有诱导转账', '这个人是骗子吗', '帮我判断这个视频有没有诈骗嫌疑'],
    抄作业: ['整理一下最终的节点图和参数', '把节点、参数和连线都列出来', '我要抄作业', '帮我还原视频里的节点连接'],
  }
  for (const [key, topics] of Object.entries(retired)) {
    for (const text of topics) assert.equal(resolveTask(text).command, null)
    for (const [input, selected] of [['', key], ['总结视频', key], ['/' + key, '总结'],
      ['/' + key + '：看看附图'], ['／' + key], [key], ['请使用' + key + '技能']]) {
      const result = resolveTask(input, selected, { skipMatch: true })
      assert.equal(result.command, null)
      assert.match(result.error, /已下线/)
    }
    assert.equal(resolveTask('他提到“/' + key + '”了吗？').error, undefined)
  }
})

test('retired requests survive link parsing, while quotations, negative requests and URL paths are ordinary input', () => {
  const url = 'https://www.bilibili.com/video/BV1TEST00001'
  for (const key of ['反诈识别', '抄作业']) {
    const requests = [
      url + '，/' + key, url + '；／' + key, 'BV1TEST00001 /' + key, '【片名】' + url + ' ／' + key,
      '请执行 /' + key + '：只看前半段', '请使用 ' + key + ' 技能', '请调用' + key + '工具，处理视频',
      '帮我/' + key + ' 看一下', '只看前半段\n／  ' + key, '请调用' + key + '技能 ' + url,
    ]
    for (const text of requests) {
      assert.match(resolveTask(text).error, /已下线/, text)
      assert.match(chatTask(text, null, { canImport: true }).error, /已下线/, text)
    }
    for (const text of ['不要执行 /' + key + '，请复述', '他说“请执行 /' + key + '”了吗？',
      '如何使用' + key + '技能？', '这是不是骗局？', '解释下「\n／' + key + '」这句话',
      url + '/' + key, url + '?path=/' + key, '总结一下' + key + '的含义']) {
      assert.equal(resolveTask(text).error, undefined, text)
      assert.equal(chatTask(text, '总结', { canImport: true }).command, '总结', text)
    }
  }
})
