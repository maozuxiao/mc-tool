import type { AIAttachment } from '@shared/ai-types'

/**
 * ChatPanel 与消息渲染层（MessageItem）共用的轻量符号。
 *
 * 抽到独立叶子模块是为了打破循环依赖：ChatPanel.tsx 导入 MessageItem，
 * 而 MessageItem 里的 AttachChip / copyRich / MessageItem 又需要这几个符号。
 * 若留在 ChatPanel.tsx 里互相 import 就会成环，故集中放在这里。
 */

/** 输入区自有的剪贴板格式：复制时把「正文 + chip 结构与附件内容」一起写进剪贴板，
 * 粘贴回本输入区时按原样还原（含图片缩略图与落点）。
 *
 * 自定义 MIME 的好处：粘到外部程序时 Chromium 仍会带 text/plain / text/html，
 * 外部内容粘进来则没有这个类型、走纯文本分支，互不干扰。
 */
export const CLIP_TYPE = 'application/x-mc-inline-attach'

/** 剪贴板里的结构：正文 + 每枚 chip 落在第几个字符之后 + 附件本身（图片带 dataUrl） */
export interface ClipPayload {
  v: 1
  text: string
  chips: { at: number; att: AIAttachment }[]
}

export function humanSize(n?: number): string {
  const v = Number(n || 0)
  if (!v) return ''
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
}
