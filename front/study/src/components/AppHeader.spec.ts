// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import AppHeader from './AppHeader.vue'
import { useReviewStore } from '../stores/review'

function seedSet() {
  const store = useReviewStore()
  store.currentSet = {
    id: 'set_demo',
    title: '数据结构',
    sourceFile: 'ds.md',
    createdAt: 1,
    updatedAt: 1,
    questions: [
      {
        id: 'q1',
        type: 'choice',
        stem: '栈的特点是什么？',
        options: [{ label: 'A', text: '先进后出' }, { label: 'B', text: '先进先出' }],
        answer: 'A',
        raw: '',
        confidence: 1,
        warnings: [],
        enabled: true,
      },
    ],
    knowledge: [
      {
        id: 'k1',
        title: '栈',
        chapter: '线性表',
        summary: 'LIFO',
        keyPoints: ['入栈', '出栈'],
        terms: ['LIFO'],
        importance: 2,
        prerequisites: [],
        related: [],
      },
    ],
  }
  store.mistakes = [
    {
      id: 'm1',
      studySetId: 'set_demo',
      questionId: 'q1',
      wrongCount: 1,
      firstWrongAt: 1,
      lastWrongAt: 1,
      correctStreak: 0,
      resolved: false,
      lastStatus: 'wrong',
      lastScore: 0,
      lastAnswer: 'B',
      note: '',
    },
  ]
  return store
}

describe('AppHeader embedded section split', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('opens the same quiz setup with or without an imported bank', async () => {
    const store = useReviewStore()
    const header = mount(AppHeader, { props: { embedded: true, hostSection: 'practice' } })
    const buttons = header.findAll('.app-tabs button')
    expect(buttons.map(b => b.text())).toEqual(['题库', '做题'])
    await buttons[1].trigger('click')
    expect(store.station).toBeNull()
    expect(store.slideIndex).toBe(2)
    expect(buttons[1].attributes('aria-current')).toBe('page')
  })

  it('splits study features across the 3 host sections when embedded', () => {
    const store = seedSet()

    store.openStation('graph')
    const knowledge = mount(AppHeader, { props: { embedded: true, hostSection: 'knowledge' } })
    expect(knowledge.findAll('.app-tabs button').map((b) => b.text())).toEqual(['知识图谱', '图文教程', '题库'])

    store.openStation('mistakes')
    const mistakes = mount(AppHeader, { props: { embedded: true, hostSection: 'mistakes' } })
    expect(mistakes.findAll('.app-tabs button').map((b) => b.text().replace(/\d+$/, ''))).toEqual(['错题', '背诵', '记忆曲线'])

    store.station = null
    store.slideIndex = 1
    const practice = mount(AppHeader, { props: { embedded: true, hostSection: 'practice' } })
    expect(practice.findAll('.app-tabs button').map((b) => b.text())).toEqual(['题库', '核对题目', '做题', '复盘'])
  })

  it('keeps the full standalone navigation bar when not embedded', () => {
    seedSet()
    const standalone = mount(AppHeader, { props: { embedded: false } })
    expect(standalone.findAll('.app-tabs button').map((b) => b.text().replace(/\d+$/, ''))).toEqual([
      '题库', '图谱', '图文教程', '背诵', '核对题目', '练习', '复盘', '错题本',
    ])
  })
})
