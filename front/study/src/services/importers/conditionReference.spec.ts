// conditionReference.spec.ts
import { describe, expect, it } from 'vitest'
import { promptNeedsImage, referencesCondition } from './conditionReference'

const needsConditionImage = (stem: string, passage?: string) => promptNeedsImage({ stem, passage, options: [] })

describe('referencesCondition', () => {
  it.each(['见下图', '如下表所示', '据图 2-1 计算', '图3所示', '如表一所列', '参见图（2）'])(
    '识别引用：%s',
    (text) => expect(referencesCondition(text)).toBe(true),
  )

  it.each(['图书馆', '绘制图表', '下列说法', '下表面'])(
    '排除非引用：%s',
    (text) => expect(referencesCondition(text)).toBe(false),
  )
})

describe('question context', () => {
  it.each(['根据图像求物体的加速度。', '结合图像判断物体的运动方向。', '由图像可知速度先增大。', '观察图像，计算斜率。'])(
    'requires an explicitly referenced graph %s', text => expect(needsConditionImage(text)).toBe(true),
  )
  it.each(['如下图示', '如下表格所示', '见附图', 'the diagram below', '参见题图 F2', '由图可知',
    '如图甲所示', '按图（Ｂ）标出', '结合图乙判断', '根据图画出轨迹', '如图 a-2 所示', '图乙中',
    '图 (a) 所示', '表甲所列', '见表（b）', 'the image shown', 'shown in the following chart', 'Figure A'])(
    'recognizes explicit references %s', text => expect(referencesCondition(text)).toBe(true),
  )
  it.each(['如下表示', '由此表和文件本身组成', '基本表项', '分析图像算法', '数据表中的主键', '下列表达式',
    '根据图书馆的规定', '结合图论分析', '根据图像处理算法', '根据表格软件的特点', '数据表计算方法',
    '结合图像识别技术', '根据图像分析算法', '根据图像中值滤波原理',
    '例如图灵机', '根据图的定义', '根据图标名称选择', 'paragraph below', 'Figure a way out', '表面张力'])(
    'keeps ordinary prose %s', text => expect(referencesCondition(text)).toBe(false),
  )
  it('requires a visible table with data and never substitutes it for a diagram', () => {
    const header = 'a | b\n-- | --'
    const table = header + '\n1 | 2'
    expect(needsConditionImage('根据下表计算。', table)).toBe(false)
    expect(needsConditionImage('根据表计算。', table)).toBe(false)
    expect(needsConditionImage('根据表计算。')).toBe(true)
    expect(needsConditionImage('根据图计算。', table)).toBe(true)
    expect(needsConditionImage('见表（b）', table)).toBe(false)
    expect(needsConditionImage('见表（b），再根据图甲计算。', table)).toBe(true)
    expect(needsConditionImage('根据下表计算。', header)).toBe(true)
    expect(needsConditionImage('根据下表计算。', header + '\n| | |')).toBe(true)
    expect(needsConditionImage('根据下表和图3计算。', table)).toBe(true)
    expect(needsConditionImage('计算。', '根据下表')).toBe(true)
    expect(needsConditionImage('见下图。', '~~~\n' + table + '\n~~~')).toBe(true)
    expect(needsConditionImage('输出 `见下图` 的代码\n~~~\nprint("如表2所示")\n~~~')).toBe(false)
  })
  it('reads visible table headers and cells without treating code or supplied tables as missing', () => {
    const table = '对象 | 速度曲线\n--- | ---\n甲 | 见表1'
    expect(needsConditionImage(table)).toBe(false)
    expect(needsConditionImage(table + '\n乙 | `如图2所示`')).toBe(false)
    expect(needsConditionImage('计算速度。', table + '\n乙 | 如图2所示')).toBe(true)
    expect(needsConditionImage(table.replace('速度曲线', '曲线见图1'))).toBe(true)
  })
})

describe('short answer table conditions', () => {
  const table = '｜算法｜时间｜\n｜ - ｜ - ｜\n｜归并｜$O(n \\log n)$｜'
  it.each(['如下表', '下表所示', '请根据下表比较。'])('accepts the supplied data for %s', cue => {
    expect(needsConditionImage(cue + '\n' + table)).toBe(false)
    expect(needsConditionImage(cue + '\n' + table + '\n结合如图所示的过程回答。')).toBe(true)
  })
  it('counts recovered stem data, without using solution data to fill in missing conditions', () => {
    expect(needsConditionImage('如下表：\n协议\n特点\nTCP\n面向连接\nUDP\n无连接')).toBe(false)
    expect(promptNeedsImage({ stem: '如下表', options: [] }, table)).toBe(true)
    expect(promptNeedsImage({ stem: table, options: [] }, '如图可知')).toBe(true)
  })
})
