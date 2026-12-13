// conditionReference.spec.ts
import { describe, expect, it } from 'vitest'
import { referencesCondition } from './conditionReference'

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
