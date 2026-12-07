import { describe, expect, it } from 'vitest'
import type { AIMessage } from '@shared/ai-types'
import { filterHistoryQuestions, formatQuestionPreview } from '../chatPanelShared'

function msg(index: number, content: string, attachments?: AIMessage['attachments']): AIMessage {
  return {
    id: `m${index}`,
    conversationId: 'conv1',
    role: 'user',
    content,
    attachments,
    createdAt: index
  }
}

const MESSAGES: AIMessage[] = [
  msg(0, '帮我看看项目', undefined),
  msg(1, '读取图片内容', [{ id: 'a1', name: 'shot.png', kind: 'image', mime: 'image/png', size: 100 }]),
  msg(2, '读取表格内容', [{ id: 'a2', name: 'report.xlsx', kind: 'file', size: 200 }]),
  msg(3, '接受计划并立即开始', undefined),
  { ...msg(4, '这是助手回复'), role: 'assistant' } as AIMessage
]

describe('formatQuestionPreview', () => {
  it('无附件只返回压缩后的正文', () => {
    expect(formatQuestionPreview(msg(0, ' 多行\n文字  '))).toBe('多行 文字')
  })

  it('有附件时加轻量标记，不渲染完整附件信息', () => {
    expect(formatQuestionPreview(MESSAGES[1])).toBe('[图片] 读取图片内容')
    expect(formatQuestionPreview(MESSAGES[2])).toBe('[文件] 读取表格内容')
  })
})

describe('filterHistoryQuestions', () => {
  it('只取 user 消息，并保持原数组 index', () => {
    const r = filterHistoryQuestions(MESSAGES, '', 'all')
    expect(r.map(x => x.index)).toEqual([3, 2, 1, 0])
    expect(r.every(x => x.message.role === 'user')).toBe(true)
  })

  it('关键词匹配正文与附件名，大小写不敏感', () => {
    expect(filterHistoryQuestions(MESSAGES, '读取', 'all').map(x => x.index)).toEqual([2, 1])
    expect(filterHistoryQuestions(MESSAGES, 'SHOT.PNG', 'all').map(x => x.index)).toEqual([1])
  })

  it('筛选片按附件类型过滤', () => {
    expect(filterHistoryQuestions(MESSAGES, '', 'attachment').map(x => x.index)).toEqual([2, 1])
    expect(filterHistoryQuestions(MESSAGES, '', 'image').map(x => x.index)).toEqual([1])
  })

  it('空输入 / 无匹配返回空数组', () => {
    expect(filterHistoryQuestions([], '', 'all')).toEqual([])
    expect(filterHistoryQuestions(MESSAGES, '不存在', 'all')).toEqual([])
  })

  it('最多保留最近 50 条且最新在前', () => {
    const many = Array.from({ length: 60 }, (_, i) => msg(i, `问题${i}`))
    const r = filterHistoryQuestions(many, '', 'all')
    expect(r).toHaveLength(50)
    expect(r[0].index).toBe(59)
    expect(r[49].index).toBe(10)
  })
})
