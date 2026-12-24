import { describe, expect, it } from 'vitest'
import { parseQuestions } from './questionParser'

describe('parseQuestions', () => {
  it('imports calculation, drawing and proof sections and keeps rubric out of the reference answer', () => {
    const questions = parseQuestions(`## 高数计算题
1. 求 ∫₀¹ x² dx，写出步骤。
答案：x³/3 在 0 与 1 处的差为 1/3。
评分要点：原函数与代入上下限各占一半。
二、作图题
1. 在同一坐标系中画出 y=x²。
标注 A. 顶点；B. 对称轴。
评分标准：顶点和对称轴各占一半。
## 数学证明题
1. 证明任意两个奇数的和为偶数。
参考答案：设两数为 2m+1 和 2n+1，其和为 2(m+n+1)。`)

    expect(questions.map((question) => question.type)).toEqual(['calculation', 'drawing', 'proof'])
    expect(questions[0]).toMatchObject({ answer: 'x³/3 在 0 与 1 处的差为 1/3。', explanation: '原函数与代入上下限各占一半。' })
    expect(questions[1]).toMatchObject({ options: [], answerSource: 'missing', explanation: '顶点和对称轴各占一半。' })
    expect(questions[1].stem).toContain('A. 顶点；B. 对称轴。')
    expect(questions[1].stem).not.toContain('评分标准')
    expect(questions[2].answer).toContain('2(m+n+1)')
  })

  it('classifies an unheaded proof and preserves a calculation choice', () => {
    const questions = parseQuestions(`1. 证明任意两个奇数的和为偶数。
设 m,n 为任意整数。
2. 计算 2+2 的值并选择答案。
A. 4
B. 5`)

    expect(questions.map((question) => question.type)).toEqual(['proof', 'choice'])
    expect(questions[0].stem).toContain('设 m,n 为任意整数。')
    expect(questions[0].answer).toBe('')
    expect(questions[1].options).toHaveLength(2)
  })

  it('imports annotated reading, vocabulary, cloze and writing as independent types', () => {
    const questions = parseQuestions(`## Reading Comprehension
Mia missed the bus and walked to school.
1. How did Mia get to school?
A. By train
B. On foot
Answer: b
## 英语词汇题
1. 写出 take care of 的同义短语。
答案：look after | care for
## 完形填空
1. I ____ home ____ a walk.
Answer: went；after | following
## Writing
1. Write a short email inviting a friend to visit.`)
    expect(questions.map((item) => item.type)).toEqual(['reading', 'vocabulary', 'passage_cloze', 'writing'])
    expect(questions[0].answer).toBe('B')
    expect(questions[0].stem).toContain('Mia missed the bus')
    expect(questions[0].options.map((option) => option.text)).toEqual(['By train', 'On foot'])
    expect(questions[1].blankAnswers).toEqual([['look after', 'care for']])
    expect(questions[2].blankAnswers).toEqual([['went'], ['after', 'following']])
    expect(questions[3]).toMatchObject({ answer: '', answerSource: 'missing' })
  })

  it('separates objective answers from explanations and restores unnumbered items', () => {
    const questions = parseQuestions(`一、单项选择题（共 1 题）
1．支持向量机的核心思想是？
A．最小化误差
B．最大化间隔
参考答案：B　（最大化分类间隔。）
二、填空题（共 2 题）
1．用于建模的二维结构是______。
参考答案：DataFrame　（二维结构。）
用于表示一维结构的是______。
参考答案：Series　（一维结构。）`)
    expect(questions).toHaveLength(3)
    expect(questions[0].answer).toBe('B')
    expect(questions[0].explanation).toBe('最大化分类间隔。')
    expect(questions[2].sourceLabel).toBe('填空题 2')
    expect(questions[2].stem).not.toContain('参考答案')
  })

  it('keeps multiline short answers and programming subquestions together', () => {
    const questions = parseQuestions(`四、简答题（共 1 题）
1．解释数据集划分。
参考答案：
训练集用于拟合。
测试集用于评估。
五、编程题（共 1 题）
编程题一（线性回归）
使用以下数据训练模型。
（1）准备数据。
（2）调用 fit。
参考答案：
from sklearn.linear_model import LinearRegression
model = LinearRegression()
model.fit(X, y)`)
    expect(questions).toHaveLength(2)
    expect(questions[0].answer).toContain('测试集用于评估')
    expect(questions[1].type).toBe('code')
    expect(questions[1].stem).toContain('（2）调用 fit')
    expect(questions[1].answer).toContain('model.fit(X, y)')
  })
  it('parses numbered choice questions with compact options', () => {
    const questions = parseQuestions(`
1.瀑布模型的存在问题是（  ）。
A.用户容易参与开发B.缺乏灵活性
C.用户与开发者易沟通D.适用可变需求
答案：B
`)

    expect(questions).toHaveLength(1)
    expect(questions[0].type).toBe('choice')
    expect(questions[0].options).toHaveLength(4)
    expect(questions[0].answer).toBe('B')
  })

  it('retains complete numbered choices without an answer in a bank with annotated answers', () => {
    const questions = parseQuestions(`一、选择题
1. 哪一项是质数？
A. 4
B. 5
2. 三加二等于几？
A. 5
B. 6
答案：A`)

    expect(questions).toHaveLength(2)
    expect(questions[0]).toMatchObject({
      stem: '哪一项是质数？', type: 'choice', answer: '', answerSource: 'missing',
      options: [{ label: 'A', text: '4' }, { label: 'B', text: '5' }],
    })
    expect(questions[1]).toMatchObject({ answer: 'A', answerSource: 'source' })
  })

  it('uses chapter and source section headings while keeping unanswered numbered items', () => {
    const questions = parseQuestions(`第一章 操作系统引论
一．选择题
1．哪个选项正确？
A．甲
B．乙
答；B
二．填空题
7：补充第一项______。
三．简答题
1．说明原因。
第二章 进程管理
一．应用题
1．计算给定作业的平均周转时间。
解：第一项用时
1.0
依次求平均。
2、按扇区数据计算长度。`)

    expect(questions.map(({ sourceSection, sourceLabel, type, answerSource }) =>
      [sourceSection, sourceLabel, type, answerSource],
    )).toEqual([
      ['选择题', '选择题 1', 'choice', 'source'],
      ['填空题', '填空题 7', 'blank', 'missing'],
      ['简答题', '简答题 1', 'short', 'missing'],
      ['应用题', '应用题 1', 'calculation', 'source'],
      ['应用题', '应用题 2', 'short', 'missing'],
    ])
    expect(questions[0].answer).toBe('B')
    expect(questions[2].stem).toBe('说明原因。')
    expect(questions[3].answer).toContain('1.0')
  })

  it('normalizes ordered numeric choice options and their marked multi-answer', () => {
    const questions = parseQuestions(`一．选择题
20．哪些选项符合条件？
(1)第一项    (2)第二项
（3）第三项    （4）第四项
答： (1)、（3）、（4）
21．下一道题？
A．第一项
B．第二项
答：B`)
    expect(questions).toHaveLength(2)
    expect(questions[0]).toMatchObject({
      sourceSection: '选择题', sourceLabel: '选择题 20', stem: '哪些选项符合条件？', answer: 'ACD',
      options: [
        { label: 'A', text: '第一项' }, { label: 'B', text: '第二项' },
        { label: 'C', text: '第三项' }, { label: 'D', text: '第四项' },
      ],
    })
  })

  it('preserves a detached choice key after a bare answer label and leaves the next genuinely blank key alone', () => {
    const questions = parseQuestions(`一．选择题
1．请选择第一道题的选项。
A．甲
B．乙
答：

B
2．请选择第二道题的选项。
A．甲
B．乙
答：
3．请选择第三道题的选项。
A．甲
B．乙
答：A`)
    expect(questions.map(({ answer, answerSource }) => [answer, answerSource])).toEqual([
      ['B', 'source'], ['', 'missing'], ['A', 'source'],
    ])
  })

  it('accepts scored numeric answer rows matching all application prompts and leaves ordinary subprompts intact', () => {
    const questions = parseQuestions(`四．应用题
6、页号多少位？（3分）最多多少页？（3分）6000在第几页？（2分）页内偏移是多少？（2分）
(1) 6（3分）
(2) 64 (3分)
(3) 5（2分）、 880(2分)
7、给定以下输入，说明结果。
(1) 6（3分）
(2) 64（3分）
8、做两步计算。
(1) 求和？（3分）
(2) 求差？（2分）`)
    expect(questions[0]).toMatchObject({
      sourceSection: '应用题', type: 'calculation', answerSource: 'source',
      answer: '(1) 6（3分）\n(2) 64 (3分)\n(3) 5（2分）、 880(2分)',
    })
    expect(questions[0].stem).not.toContain('(1) 6')
    expect(questions[1]).toMatchObject({ sourceSection: '应用题', answer: '' })
    expect(questions[1].stem).toContain('(1) 6')
    expect(questions[2]).toMatchObject({ sourceSection: '应用题', answer: '' })
    expect(questions[2].stem).toContain('(1) 求和？')
  })

  it('parses true false questions', () => {
    const questions = parseQuestions(`
1.开发软件就是编写程序。（  ）
答案：×
`)

    expect(questions[0].type).toBe('true_false')
    expect(questions[0].answer).toBe('×')
  })

  it('parses paired blank questions without numbering', () => {
    const questions = parseQuestions(`
瀑布模型是一个    驱动模型。
文档
一般说来，模块之间的耦合程度低则单个模块的内聚程度    。
高
`)

    expect(questions).toHaveLength(2)
    expect(questions[0].type).toBe('blank')
    expect(questions[0].answer).toBe('文档')
  })

  it('parses markdown heading short answer questions', () => {
    const questions = parseQuestions(`
### 1.什么是软件危机?

软件危机是指软件开发和维护过程中效率低、质量难以保障等问题。

### 2.软件生命期各阶段的任务是什么。

可行性研究、需求分析、概要设计、详细设计、编码、测试和维护。
`)

    expect(questions).toHaveLength(2)
    expect(questions[0].type).toBe('short')
    expect(questions[0].answer).toContain('软件开发')
  })

  it('infers unnumbered short answer questions from prompt paragraphs', () => {
    const questions = parseQuestions(`
什么是软件危机?为什么会产生软件危机？
软件危机是指在软件开发与维护过程中遇到的一系列严重问题。
软件生命期各阶段的任务是什么。
软件生命周期分为可行性研究、需求分析、概要设计、详细设计、编码、测试和维护。
`)

    expect(questions).toHaveLength(2)
    expect(questions[1].answer).toContain('概要设计')
  })

  it('parses irregular numbered question labels', () => {
    const questions = parseQuestions(`
1) 第一题
第一题答案
（2）第二题
第二题答案
① 第三题
第三题答案
四、第四题
第四题答案
`)

    expect(questions).toHaveLength(4)
    expect(questions.map((question) => question.stem)).toEqual(['第一题', '第二题', '第三题', '第四题'])
  })

  it('splits glued choice options missing punctuation and preserves multi-blank space gaps', () => {
    const questions = parseQuestions(`
一、选择题
1. 作业从进入后备队列到被调度程序选中的时间间隔称为 。
A. 周转时间   B. 响应时间
C. 等待时间   D触发时间
答案：C

二、填空题
1. OS称为    系统，它通常采用    策略为用户服务；集中处理的OS称为
    系统，主要指标是系统的    ；在    系统控制下及时响应，设计时首先考虑系统的    。
答案：分时、时间片轮转、批处理、吞吐量、实时、可靠性
`)
    expect(questions).toHaveLength(2)
    expect(questions[0].options).toEqual([
      { label: 'A', text: '周转时间' },
      { label: 'B', text: '响应时间' },
      { label: 'C', text: '等待时间' },
      { label: 'D', text: '触发时间' },
    ])
    expect(questions[1].type).toBe('blank')
    expect(questions[1].stem.match(/_{2,}/g)).toHaveLength(6)
    expect(questions[1].blankAnswers).toEqual([['分时'], ['时间片轮转'], ['批处理'], ['吞吐量'], ['实时'], ['可靠性']])
  })

  it('repairs collapsed multi-blank answers, mixed partial stems, numbered answers, and preserves single-blank aliases', async () => {
    const { repairQuestionStructure, resolveBlankAnswers } = await import('../questions/questionTypes')
    const { gradeQuestion } = await import('../grading/grader')

    // Collapsed single-string blankAnswers + mixed stem (1 ______ + NBSP + fullwidth space + single CJK space)
    const repaired = repairQuestionStructure({
      id: 'q-mixed-blank',
      type: 'blank',
      stem: 'OS称为______系统，它采用\u00a0\u00a0\u00a0策略；集中处理称为\u3000系统，指标是 ；在（ ）系统控制下，首先考虑   。',
      options: [],
      answer: '(1)分时 (2)时间片轮转 (3)批处理 (4)吞吐量 (5)实时 (6)可靠性',
      blankAnswers: [['(1)分时 (2)时间片轮转 (3)批处理 (4)吞吐量 (5)实时 (6)可靠性']],
      raw: '',
      confidence: 0.9,
      warnings: [],
      enabled: true,
    })
    expect(repaired.stem.match(/_{2,}/g)).toHaveLength(6)
    expect(repaired.blankAnswers).toEqual([['分时'], ['时间片轮转'], ['批处理'], ['吞吐量'], ['实时'], ['可靠性']])

    // Small-model flat group [["a", "b", "c", "d"]] unwraps when matching multi-blank slots
    const flat = repairQuestionStructure({
      id: 'q-flat-blank',
      type: 'blank',
      stem: '操作系统的四个特征是 ____、____、____ 和 ____。',
      options: [],
      answer: '并发、共享、虚拟、异步',
      blankAnswers: [['并发', '共享', '虚拟', '异步']],
      raw: '',
      confidence: 0.9,
      warnings: [],
      enabled: true,
    })
    expect(flat.blankAnswers).toEqual([['并发'], ['共享'], ['虚拟'], ['异步']])
    const graded = gradeQuestion({ ...flat, sourceType: 'blank' }, ['并发', '共享', '虚拟', '异步'])
    expect(graded.status).toBe('correct')
    expect(graded.detail).toBe('命中 4/4 个空')

    // Genuine 1-blank question with 2 synonym aliases stays a single blank
    const singleSynonym = resolveBlankAnswers({
      type: 'blank',
      stem: '数据 ____ 可以消除量纲影响。',
      answer: '标准化（归一化）',
      blankAnswers: [['标准化', '归一化']],
    })
    expect(singleSynonym).toEqual([['标准化', '归一化']])

    // Single-blank coordinate answer "(1,2)" and space-padded existing blank "值为  ______。" stay single blank
    const coord = repairQuestionStructure({
      id: 'q-coord',
      type: 'blank',
      stem: '坐标为  ______。',
      options: [],
      answer: '(1,2)',
      blankAnswers: [['(1,2)']],
      raw: '',
      confidence: 0.9,
      warnings: [],
      enabled: true,
    })
    expect(coord.stem.match(/_{2,}/g)).toHaveLength(1)
    expect(coord.blankAnswers).toEqual([['(1,2)']])

    // Decimal answers like "1.5；2.5" keep decimals intact, and bare line wraps don't inject extra blanks
    const decimals = repairQuestionStructure({
      id: 'q-decimals',
      type: 'blank',
      stem: '操作系统是\n系统软件，两个数值分别为 ______ 与 ______。',
      options: [],
      answer: '1.5；2.5',
      blankAnswers: undefined as string[][] | undefined,
      raw: '',
      confidence: 0.9,
      warnings: [],
      enabled: true,
    })
    expect(decimals.stem.match(/_{2,}/g)).toHaveLength(2)
    expect(decimals.blankAnswers).toEqual([['1.5'], ['2.5']])
  })

  it('reconstructs legacy flattened numeric tables in stems/answers and wraps multi-line pseudocode blocks', async () => {
    const { repairQuestionStructure } = await import('../questions/questionTypes')

    const tableQ = repairQuestionStructure({
      id: 'q-os-table',
      type: 'short',
      stem: '假定在单CPU条件下有下列要执行的作业：\n作业\n运行时间\n优先级\n1\n10\n2\n2\n4\n3\n3\n3\n0\n作业到来的时间是按作业编号顺序进行的。',
      options: [],
      answer: '(1)非抢占式优先级算法作业的执行情况如下：\n\n作业\n\n到达时间\n\n运行时间\n\n完成时间\n\n周转时间\n\n带权周转时间\n\n1\n\n0\n\n10\n\n10\n\n10\n\n1.0\n\n2\n\n1\n\n4\n\n17\n\n16\n\n4.0',
      raw: '',
      confidence: 0.9,
      warnings: [],
      enabled: true,
    })
    expect(tableQ.stem).toContain('| 作业 | 运行时间 | 优先级 |')
    expect(tableQ.stem).toContain('| 3 | 3 | 0 |')
    expect(tableQ.answer).toContain('| 作业 | 到达时间 | 运行时间 | 完成时间 | 周转时间 | 带权周转时间 |')
    expect(tableQ.answer).toContain('| 1 | 0 | 10 | 10 | 10 | 1.0 |')

    const pvQ = repairQuestionStructure({
      id: 'q-os-pv',
      type: 'short',
      stem: [
        '用PV操作解决读者写者问题的正确程序如下：',
        'begin S, Sr: Semaphore; rc: integer;',
        'S:=1; Sr:=1; rc:=0;',
        'cobegin PROCESS Reader i ( i=1,2...)',
        'begin P(Sr)',
        'rc:=rc+1;',
        'if rc=1 then P(S);',
        'V(Sr);',
        'read file;',
        'end ;',
      ].join('\n'),
      options: [],
      answer: '答略',
      raw: '',
      confidence: 0.9,
      warnings: [],
      enabled: true,
    })
    expect(pvQ.stem).toContain('```text\nbegin S, Sr: Semaphore; rc: integer;')
    expect(pvQ.stem.endsWith('end ;\n```')).toBe(true)
  })
})

describe('Markdown fenced examples', () => {
  it('does not create a bank from headings, options and answers inside fences', () => {
    expect(parseQuestions('~~~md\n## 选择题\n1. 示例？\nA. 甲\nB. 乙\n答案：A\n~~~')).toEqual([])
  })

  it('keeps a literal example in the stem, preserves the outer section and keeps the real key', () => {
    const code = ['````text', '  9. 示例？', '  答案：假', '', '```', '## 填空题', '第一章 示例', '````'].join('\n')
    const questions = parseQuestions(['编程题', '7. 程序输出？', code, '答：真', '8. 下一题？', '答：下一项'].join('\n'))
    expect(questions).toHaveLength(2)
    expect(questions[0]).toMatchObject({ sourceLabel: '编程题 7', stem: '程序输出？\n' + code, answer: '真' })
    expect(questions[0].raw).toContain(code)
    expect(questions[1]).toMatchObject({ sourceSection: '编程题', sourceLabel: '编程题 8', answer: '下一项' })
  })

  it('preserves code inside a reference answer and ignores false headings up to EOF', () => {
    const code = '~~~py\n  print(1)\n\n## 选择题\n1. 假题？\n答：假'
    const questions = parseQuestions('编程题\n2. 给出示例。\n答：\n' + code)
    expect(questions).toHaveLength(1)
    expect(questions[0]).toMatchObject({ stem: '给出示例。', answer: code, sourceLabel: '编程题 2' })
  })

  it('keeps literal code out of fallback numbering, option and implicit answer detection', () => {
    const code = '~~~\n1. 提问？\nA. 示例\nB. 示例\n~~~'
    const questions = parseQuestions('1. 解释以下代码。\n' + code + '\n2. 第二题\n正确内容')
    expect(questions).toHaveLength(2)
    expect(questions[0]).toMatchObject({ stem: '解释以下代码。\n' + code, answer: '', options: [] })
    expect(questions[1].answer).toBe('正确内容')
  })
})

describe('short-answer prompt and key boundaries', () => {
  const table = '| 作业 | 时长 |\n| :--- | ---: |\n| **A.** 甲 | `2` |\n| B. 乙 | 4 |'
  const code = '~~~js\n  const n = 2\n\n  // 答案：示例\n~~~'

  it('keeps tables, fenced examples and subprompts in an unmarked numbered prompt', () => {
    const stem = ['分析以下作业。', '假设同时到达。', '', table, '', code, '（1）写出顺序。', '①解释原因。'].join('\n')
    const rows = parseQuestions('1. ' + stem + '\n2. **下一题**  怎么做？\n按顺序处理。')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ type: 'short', stem, answer: '', options: [] })
    expect(rows[0].warnings).toContain('未识别到标准答案')
    expect(rows[1]).toMatchObject({ stem: '下一题 怎么做？', answer: '按顺序处理。' })
  })

  it('keeps unmarked multiline conditions even without a table', () => {
    const stem = '已知以下条件：\n甲先到达。\n乙随后到达。\n写出执行顺序。'
    expect(parseQuestions('1. ' + stem)[0]).toMatchObject({ stem, answer: '' })
  })

  it.each(['（1）', '一、', ''])('keeps a multiline marked answer in the fallback parser with prefix %s', prefix => {
    const stem = '请说明调度结果。\n假设均可运行。\n' + table
    const answer = ['首先选择甲。', '', table, code, '最后选择乙。'].join('\n')
    const rows = parseQuestions(prefix + stem + '\n答案：' + answer)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ type: 'short', stem, answer, options: [] })
  })

  it('keeps unanswered tables in mixed banks and does not borrow the next key', () => {
    const rows = parseQuestions('1. 分析下表。\n' + table + '\n2. 下一题。\n答案：乙')
    expect(rows.map(q => [q.stem, q.answer])).toEqual([['分析下表。\n' + table, ''], ['下一题。', '乙']])
  })

  it('preserves an empty marker and treats a table after a bare marker as the entire answer', () => {
    const rows = parseQuestions('一、请描述。\n假设条件成立。\n答：\n二、请列表。\n答案：\n' + table)
    expect(rows.map(q => [q.stem, q.answer])).toEqual([['请描述。\n假设条件成立。', ''], ['请列表。', table]])
  })
})

it('keeps the explanation out of an irregularly numbered multiline answer', () => {
  const [row] = parseQuestions('一、说明原因。\n条件如下。\n答案：第一行\n第二行\n解析：第一段\n第二段')
  expect(row).toMatchObject({ stem: '说明原因。\n条件如下。', answer: '第一行\n第二行', explanation: '第一段\n第二段' })
})
