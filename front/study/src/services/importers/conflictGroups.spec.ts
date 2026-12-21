import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import type { ParsedQuestion } from '../../types'
import BatchConflictCard from '../../components/BatchConflictCard.vue'
import { useReviewStore } from '../../stores/review'
import { parseAnnotatedQuestions } from '../parser/annotatedQuestions'
import { buildConflictGroups } from './conflictGroups'
import { legacyMatch, legacySourceChange } from './legacySourceRepair'
import { reconcileInspectedWord } from './inspectedQuestionBank'

describe('#340 S0-3 open-ended Word section parsing and adjudication', () => {
  it('recognizes 分析题 and 设计题 after 判断题 with resetting numbers without inheriting true_false', () => {
    const doc = [
      '一、判断题',
      '1. 进程是资源分配的基本单位。',
      '答：√',
      '二、分析题',
      '1. 某系统有 3 个进程共享 4 台同类设备，请分析：（1）是否可能死锁？（2）最小安全资源数是多少？',
      '答：（1）不会死锁；（2）至少需要 4 台。',
      '三、设计题',
      '1. 请设计一个基于信号量的读者-写者同步算法。',
      '答：使用 mutex 与 rw_mutex 两个信号量控制读写互斥。',
      '四、简答题',
      '1. 简述分页与分段的区别。',
      '答：页是信息的物理单位，段是信息的逻辑单位。',
    ].join('\n')

    const parsed = parseAnnotatedQuestions(doc)
    expect(parsed).toHaveLength(4)
    expect(parsed.map((q) => ({ section: q.sourceSection, type: q.type, label: q.sourceLabel }))).toEqual([
      { section: '判断题', type: 'true_false', label: '判断题 1' },
      { section: '分析题', type: 'short', label: '分析题 1' },
      { section: '设计题', type: 'short', label: '设计题 1' },
      { section: '简答题', type: 'short', label: '简答题 1' },
    ])
  })

  it('guards prose multi-part answers trapped under a 判断题 section from silently becoming true_false', () => {
    const doc = [
      '一、判断题',
      '1. 某系统进程调度如下：（1）写出平均周转时间；（2）说明调度缺点。',
      '答：（1）平均周转时间为 12.5ms；（2）长作业可能出现饥饿现象，需要引入老化机制。',
    ].join('\n')

    const parsed = parseAnnotatedQuestions(doc)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].type).toBe('short')
    expect(parsed[0].answerNeedsReview).toBe(true)
    expect(parsed[0].warnings.some((w) => w.includes('非对/错格式'))).toBe(true)
  })

  it('prevents inspected Word reconciliation from overwriting a non-boolean short answer with true_false', () => {
    const sourceText = '一、判断题\n1. 分析 TCP 拥塞控制的四个阶段。\n'
    const result = reconcileInspectedWord(
      {
        title: '网络',
        sourceFile: 'net.docx',
        text: sourceText,
        questions: [{
          id: 'q_keep',
          type: 'short',
          stem: '分析 TCP 拥塞控制的四个阶段。',
          options: [],
          answer: '慢开始、拥塞避免、快重传、快恢复四个阶段。',
          raw: '1. 分析 TCP 拥塞控制的四个阶段。',
          confidence: 0.9,
          warnings: [],
          enabled: true,
        }],
      },
      { title: '网络', sourceFile: 'net.docx', text: sourceText },
    )
    expect(result.questions?.[0].type).toBe('short')
    expect(result.questions?.[0].warnings.some((w) => w.includes('冲突'))).toBe(true)
  })

  it('offers previewable legacy repair for existing banks where 分析题 was stored as true_false', () => {
    const stored: ParsedQuestion = {
      id: 'q_old_1',
      type: 'true_false',
      sourceSection: '判断题',
      stem: '分析死锁产生的四个必要条件。',
      options: [],
      answer: '',
      answerSource: 'missing',
      raw: '1. 分析死锁产生的四个必要条件。',
      confidence: 0.5,
      warnings: ['未识别到标准答案'],
      enabled: true,
    }
    const original: ParsedQuestion = {
      ...stored,
      id: 'q_new_1',
      type: 'short',
      sourceSection: '分析题',
      sourceLabel: '分析题 1',
      answer: '互斥、占有且等待、不可抢占、循环等待。',
      answerSource: 'source',
    }
    expect(legacyMatch(stored, original, new Map())).toBe(true)
    const repair = legacySourceChange(stored, original)
    expect(repair?.detail).toContain('分析题')
    expect(repair?.next.id).toBe('q_old_1')
    expect(repair?.next.type).toBe('short')
    expect(repair?.next.sourceSection).toBe('分析题')
    expect(repair?.next.answer).toContain('互斥')
  })
})

describe('S0-3 grouped single-field batch conflict repair and undo', () => {
  it('groups type conflicts by section, applies batch fix in place, and supports undo', async () => {
    const pinia = createPinia()
    const store = useReviewStore(pinia)
    const questions: ParsedQuestion[] = [
      { id: 'q1', type: 'true_false', suggestedType: 'short', sourceSection: '分析题', stem: '分析问题一', options: [], answer: '分步解答一', raw: '', confidence: 0.6, warnings: ['题型待确认'], enabled: true },
      { id: 'q2', type: 'true_false', suggestedType: 'short', sourceSection: '分析题', stem: '分析问题二', options: [], answer: '分步解答二', raw: '', confidence: 0.6, warnings: ['题型待确认'], enabled: true },
      { id: 'q3', type: 'true_false', suggestedType: 'short', sourceSection: '分析题', stem: '分析问题三', options: [], answer: '分步解答三', raw: '', confidence: 0.6, warnings: ['题型待确认'], enabled: true },
    ]
    store.currentSet = {
      id: 'set_batch',
      title: '测试卷',
      sourceFile: 'test.docx',
      questions,
      createdAt: 1,
      updatedAt: 1,
    }

    const groups = buildConflictGroups(questions)
    expect(groups).toHaveLength(1)
    expect(groups[0].actionLabel).toBe('全部改为简答题（3 题）')

    const wrapper = mount(BatchConflictCard, {
      props: { questions: store.currentSet.questions },
      global: { plugins: [pinia] },
    })
    expect(wrapper.findAll('.batch-conflict__samples li')).toHaveLength(2)
    await wrapper.get('.batch-conflict__head button').trigger('click')
    expect(store.currentSet.questions.map((q) => q.type)).toEqual(['short', 'short', 'short'])
    expect(store.currentSet.questions.map((q) => q.id)).toEqual(['q1', 'q2', 'q3'])
    expect(wrapper.get('.batch-conflict__toast').text()).toContain('已批量更新 3 题')

    // Subsequent edits to untouched fields (stem) survive undo, while edits to the batch field (type) are not clobbered
    store.updateQuestion('q1', { stem: '手动完善后的分析题干' })
    store.updateQuestion('q2', { type: 'calculation' })

    await wrapper.get('.batch-conflict__toast button').trigger('click')
    await flushPromises()
    expect(store.currentSet.questions[0].type).toBe('true_false')
    expect(store.currentSet.questions[0].stem).toBe('手动完善后的分析题干')
    expect(store.currentSet.questions[1].type).toBe('calculation')
    expect(store.currentSet.questions[2].type).toBe('true_false')
    expect(wrapper.text()).toContain('保留 1 道后续手动编辑的题')
    wrapper.unmount()
  })

  it('persists undo when reverting batch-accepted suggested answers', async () => {
    const pinia = createPinia()
    const store = useReviewStore(pinia)
    const saveSpy = vi.spyOn(store, 'saveCurrentSet').mockResolvedValue(undefined)
    store.currentSet = {
      id: 'set_ans',
      title: '建议答案卷',
      sourceFile: 'ans.docx',
      questions: [{
        id: 'qa1',
        type: 'choice',
        sourceSection: '选择题',
        stem: '哪项正确？',
        options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }],
        answer: '',
        answerNeedsReview: true,
        suggestedAnswer: 'A',
        raw: '',
        confidence: 0.5,
        warnings: ['未识别到标准答案'],
        enabled: true,
      }],
      createdAt: 1,
      updatedAt: 1,
    }
    const wrapper = mount(BatchConflictCard, {
      props: { questions: store.currentSet.questions },
      global: { plugins: [pinia] },
    })
    await wrapper.get('.batch-conflict__head button').trigger('click')
    expect(store.currentSet.questions[0].answer).toBe('A')
    saveSpy.mockClear()

    await wrapper.get('.batch-conflict__toast button').trigger('click')
    await flushPromises()
    expect(store.currentSet.questions[0].answer).toBe('')
    expect(store.currentSet.questions[0].answerNeedsReview).toBe(true)
    expect(saveSpy).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })
})
