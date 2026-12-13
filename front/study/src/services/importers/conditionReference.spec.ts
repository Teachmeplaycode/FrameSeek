// conditionReference.spec.ts
import { describe, expect, it } from 'vitest'
import { needsConditionImage, referencesCondition } from './conditionReference'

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
  it.each(['如下图示', '如下表格所示', '见附图', 'the diagram below'])(
    'recognizes explicit references %s', text => expect(referencesCondition(text)).toBe(true),
  )
  it.each(['如下表示', '由此表和文件本身组成', '基本表项', '分析图像算法', '数据表中的主键', '下列表达式',
    '根据图书馆的规定', '结合图论分析', '根据图像处理算法', '根据表格软件的特点', '数据表计算方法'])(
    'keeps ordinary prose %s', text => expect(referencesCondition(text)).toBe(false),
  )
  it('requires a visible table with data and never substitutes it for a diagram', () => {
    const header = 'a | b\n-- | --'
    const table = header + '\n1 | 2'
    expect(needsConditionImage('根据下表计算。', table)).toBe(false)
    expect(needsConditionImage('根据表计算。', table)).toBe(false)
    expect(needsConditionImage('根据表计算。')).toBe(true)
    expect(needsConditionImage('根据图计算。', table)).toBe(true)
    expect(needsConditionImage('根据下表计算。', header)).toBe(true)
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
