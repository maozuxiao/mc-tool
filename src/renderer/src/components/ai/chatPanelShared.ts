import type { AIAttachment, AIMessage } from '@shared/ai-types'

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

// ── 当前会话「历史提问」面板的纯逻辑（1.0.81）──────────────────────────
// 只依赖 AIMessage，不碰 React / IPC，便于单测。ChatPanel 用它生成列表，
// index 直接对应 messages 数组下标，供虚拟列表 scrollToIndex 使用。

export type HistoryQuestionFilter = 'all' | 'attachment' | 'image'

export interface HistoryQuestion {
  /** 在 messages 数组中的下标（跳转用，不能用消息 id：新会话里是 local_user_*） */
  index: number
  message: AIMessage
  preview: string
  hasAttachment: boolean
  hasImage: boolean
}

/** 列表里的单行预览：正文压空白 + 轻量附件标记（不渲染完整 AttachChip） */
export function formatQuestionPreview(m: AIMessage): string {
  const text = String((m as any)?.content || '').replace(/\s+/g, ' ').trim() || '(无文字)'
  const atts = Array.isArray((m as any)?.attachments) ? (m as any).attachments as AIAttachment[] : []
  const imgs = atts.filter(a => a?.kind === 'image').length
  const files = atts.length - imgs
  const marks: string[] = []
  if (imgs) marks.push(`[图片${imgs > 1 ? `×${imgs}` : ''}]`)
  if (files) marks.push(`[文件${files > 1 ? `×${files}` : ''}]`)
  return marks.length ? `${marks.join(' ')} ${text}` : text
}

/** 过滤 + 取最近 50 条 + 倒序（最新在前） */
export function filterHistoryQuestions(
  messages: AIMessage[],
  query: string,
  filter: HistoryQuestionFilter
): HistoryQuestion[] {
  const q = String(query || '').trim().toLowerCase()
  const out: HistoryQuestion[] = []
  for (let index = 0; index < (messages?.length || 0); index++) {
    const m = messages[index]
    if (m?.role !== 'user') continue
    const atts = Array.isArray(m.attachments) ? m.attachments : []
    const hasAttachment = atts.length > 0
    const hasImage = atts.some(a => a?.kind === 'image')
    if (filter === 'attachment' && !hasAttachment) continue
    if (filter === 'image' && !hasImage) continue
    if (q) {
      const haystack = `${String(m.content || '')} ${atts.map(a => a?.name || '').join(' ')}`.toLowerCase()
      if (!haystack.includes(q)) continue
    }
    out.push({ index, message: m, preview: formatQuestionPreview(m), hasAttachment, hasImage })
  }
  return out.slice(-50).reverse()
}
