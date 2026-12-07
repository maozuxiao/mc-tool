import { isAbsolute, resolve } from 'path'
import type { AIExtraRoot, FileWriteLevel } from '@shared/ai-types'

/**
 * 文件写入权限策略（纯函数，便于单测）。
 * 主进程的 toolRegistry 负责解析 fs 与 rootGuard 硬闸门，这里只做「目标解析 + 是否确认」。
 */

export interface WriteTargetInfo {
  /** 解析后的绝对路径 */
  path: string
  /** 是否落在已授权目录（workspaceRoot / extraRoots / 会话白名单）内 */
  inside: boolean
}

/** Windows 路径大小写不敏感，分隔符统一后比较前缀 */
function insideRoot(root: string, target: string): boolean {
  const r = resolve(root).replace(/\\/g, '/').toLowerCase()
  const t = resolve(target).replace(/\\/g, '/').toLowerCase()
  return t === r || t.startsWith(r + '/')
}

export function resolveWriteTarget(raw: string, roots: AIExtraRoot[] = []): WriteTargetInfo {
  const cleaned = String(raw || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[＼]/g, '\\')
    .replace(/[／]/g, '/')
    .trim()
  if (!cleaned) return { path: '', inside: false }

  if (isAbsolute(cleaned)) {
    const path = resolve(cleaned)
    return { path, inside: roots.some(r => !!r.path && insideRoot(r.path, path)) }
  }

  const parts = cleaned.split(/[\\/]+/).filter(Boolean)
  const aliasRoot = parts.length > 1 ? roots.find(r => !!r.alias && r.alias === parts[0]) : undefined
  if (aliasRoot) {
    const path = resolve(aliasRoot.path, ...parts.slice(1))
    return { path, inside: true }
  }
  const workspace = roots.find(r => r.alias === '')
  if (workspace?.path) {
    return { path: resolve(workspace.path, ...parts), inside: true }
  }
  return { path: resolve(cleaned), inside: false }
}

/** 非法偏好值一律回落 default，避免损坏配置把用户带入宽松档位 */
export function normalizeFileWriteLevel(v: unknown): FileWriteLevel {
  return v === 'auto' || v === 'full' || v === 'default' ? v : 'default'
}

export type WritePolicyAction = 'allow' | 'confirm' | 'authorize' | 'deny'

/**
 * 三档权限策略：
 * - deny：命中硬保护目录，任何档位都不写
 * - authorize：目标在授权目录外，先走 open_folder 会话授权（full 档跳过）
 * - confirm：默认档对已存在文件逐次确认
 * - allow：其余自动放行
 */
export function shouldConfirmWrite(opts: {
  exists: boolean
  level: FileWriteLevel
  inside: boolean
  protected: boolean
}): { action: WritePolicyAction } {
  if (opts.protected) return { action: 'deny' }
  if (!opts.inside && opts.level !== 'full') return { action: 'authorize' }
  if (!opts.exists) return { action: 'allow' }
  if (opts.level === 'default') return { action: 'confirm' }
  return { action: 'allow' }
}
