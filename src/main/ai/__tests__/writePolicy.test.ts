import { describe, expect, it } from 'vitest'
import { join, resolve } from 'path'
import type { AIExtraRoot } from '@shared/ai-types'
import { normalizeFileWriteLevel, resolveWriteTarget, shouldConfirmWrite } from '../writePolicy'

const ROOTS: AIExtraRoot[] = [
  { alias: '', path: resolve('C:/work/project') },
  { alias: 'desk', path: resolve('C:/Users/streamax/Desktop') }
]

describe('resolveWriteTarget', () => {
  it('绝对路径按授权根判定 inside', () => {
    const inside = resolveWriteTarget('C:/work/project/report.xlsx', ROOTS)
    expect(inside.inside).toBe(true)
    expect(inside.path).toBe(resolve('C:/work/project/report.xlsx'))
    expect(resolveWriteTarget('C:/temp/report.xlsx', ROOTS).inside).toBe(false)
  })

  it('别名路径解析到对应根目录', () => {
    const r = resolveWriteTarget('desk/report.xlsx', ROOTS)
    expect(r.inside).toBe(true)
    expect(r.path).toBe(join(resolve('C:/Users/streamax/Desktop'), 'report.xlsx'))
  })

  it('裸相对路径走工作区根', () => {
    const r = resolveWriteTarget('out/report.xlsx', ROOTS)
    expect(r.inside).toBe(true)
    expect(r.path).toBe(join(resolve('C:/work/project'), 'out/report.xlsx'))
  })

  it('清洗 NBSP 与全角斜杠后再解析', () => {
    const r = resolveWriteTarget('desk／report\u00a0v2.xlsx', ROOTS)
    expect(r.inside).toBe(true)
    expect(r.path).toBe(join(resolve('C:/Users/streamax/Desktop'), 'report v2.xlsx'))
  })

  it('无授权根时不误判 inside', () => {
    expect(resolveWriteTarget('report.xlsx', []).inside).toBe(false)
  })
})

describe('normalizeFileWriteLevel', () => {
  it('合法值原样保留，非法/缺失回落 default', () => {
    expect(normalizeFileWriteLevel('default')).toBe('default')
    expect(normalizeFileWriteLevel('auto')).toBe('auto')
    expect(normalizeFileWriteLevel('full')).toBe('full')
    expect(normalizeFileWriteLevel('FULL')).toBe('default')
    expect(normalizeFileWriteLevel(undefined)).toBe('default')
    expect(normalizeFileWriteLevel(null)).toBe('default')
  })
})

describe('shouldConfirmWrite 三档矩阵', () => {
  const base = { exists: true, inside: true, protected: false }

  it('受保护目录任何档位都拒绝', () => {
    for (const level of ['default', 'auto', 'full'] as const) {
      expect(shouldConfirmWrite({ ...base, level, protected: true }).action).toBe('deny')
    }
  })

  it('新建文件任何档位都放行', () => {
    for (const level of ['default', 'auto', 'full'] as const) {
      expect(shouldConfirmWrite({ ...base, level, exists: false }).action).toBe('allow')
    }
  })

  it('已存在文件：默认确认、自动与完全放行', () => {
    expect(shouldConfirmWrite({ ...base, level: 'default' }).action).toBe('confirm')
    expect(shouldConfirmWrite({ ...base, level: 'auto' }).action).toBe('allow')
    expect(shouldConfirmWrite({ ...base, level: 'full' }).action).toBe('allow')
  })

  it('授权目录外：默认/自动先授权，完全访问直接放行', () => {
    const outside = { ...base, inside: false }
    expect(shouldConfirmWrite({ ...outside, level: 'default' }).action).toBe('authorize')
    expect(shouldConfirmWrite({ ...outside, level: 'auto' }).action).toBe('authorize')
    expect(shouldConfirmWrite({ ...outside, level: 'full' }).action).toBe('allow')
  })

  it('授权完成后重新判定：默认仍需确认，自动放行', () => {
    expect(shouldConfirmWrite({ ...base, level: 'default' }).action).toBe('confirm')
    expect(shouldConfirmWrite({ ...base, level: 'auto' }).action).toBe('allow')
  })
})
