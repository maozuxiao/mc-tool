/**
 * Outlook 附件下载链路回归：类型筛选、base64/raw bytes 解码、体积限制、
 * 缓存命中、文本预览、图片回灌与单项失败汇总。
 * 全部为纯函数测试，不连 Graph、不需要邮箱授权。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  attachmentTextPreview, bufferFromAttachmentBytes, buildToolMediaMessage,
  cachedAttachmentFile, decodeBase64Attachment, mailAttachmentDownloadedCount,
  mailAttachmentErrorReason, mailAttachmentKind, safeLocalName,
  saveDownloadedAttachment, selectMailAttachments, withinAttachmentLimit
} from '../attachmentMedia'

const TXT = Buffer.from('2026-12-07 ERROR device offline\nline2', 'utf8')
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const DIR = mkdtempSync(join(tmpdir(), 'mc-mail-att-'))
mkdirSync(DIR, { recursive: true })
afterAll(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch { /* ignore */ } })

const LIST = [
  { id: 'a', name: 'a.pdf', size: 10, contentType: 'application/pdf', isInline: false, '@odata.type': '#microsoft.graph.fileAttachment' },
  { id: 'b', name: 'b.xlsx', size: 20, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', isInline: false },
  { id: 'c', name: 'inline.png', size: 30, contentType: 'image/png', isInline: true },
  { id: 'd', name: 'forward.eml', size: 40, contentType: 'message/rfc822', isInline: false, '@odata.type': '#microsoft.graph.itemAttachment' },
  { id: 'e', name: 'cloud.url', size: 50, contentType: '', isInline: false, '@odata.type': '#microsoft.graph.referenceAttachment' }
]

describe('附件类型与筛选', () => {
  it('@odata.type / attachmentType → 短类型', () => {
    expect(mailAttachmentKind(LIST[0])).toBe('file')
    expect(mailAttachmentKind(LIST[1])).toBe('file')
    expect(mailAttachmentKind(LIST[3])).toBe('item')
    expect(mailAttachmentKind(LIST[4])).toBe('reference')
    expect(mailAttachmentKind({ attachmentType: 'weird' })).toBe('unknown')
  })

  it('默认跳过正文内嵌图片；指定 ids 时只取指定项', () => {
    expect(selectMailAttachments(LIST).map((a: any) => a.id)).toEqual(['a', 'b', 'd', 'e'])
    expect(selectMailAttachments(LIST, { includeInline: true }).map((a: any) => a.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(selectMailAttachments(LIST, { ids: new Set(['b', 'c']), includeInline: true }).map((a: any) => a.id)).toEqual(['b', 'c'])
    expect(selectMailAttachments(null as any)).toEqual([])
  })
})

describe('base64 / raw bytes 与体积限制', () => {
  it('合法 base64 解码；非法串与超限返回 null', () => {
    const b64 = PNG.toString('base64')
    expect(decodeBase64Attachment(b64)?.equals(PNG)).toBe(true)
    expect(decodeBase64Attachment(b64.replace(/=+$/, ''))?.equals(PNG)).toBe(true)
    expect(decodeBase64Attachment('!!!not base64')).toBeNull()
    expect(decodeBase64Attachment(b64, 4)).toBeNull()
    expect(decodeBase64Attachment('')).toBeNull()
  })

  it('raw bytes 走 $value 回退；超限被拦', () => {
    expect(bufferFromAttachmentBytes(new Uint8Array(PNG))?.equals(PNG)).toBe(true)
    expect(bufferFromAttachmentBytes(PNG, 4)).toBeNull()
    expect(withinAttachmentLimit(PNG.length, 1024)).toBe(true)
    expect(withinAttachmentLimit(PNG.length, 4)).toBe(false)
    expect(withinAttachmentLimit(NaN, 1024)).toBe(false)
  })
})

describe('落盘 / 缓存 / 预览 / 图片回灌', () => {
  it('按 id + size 命中缓存；文件名清洗后落盘', () => {
    const p = saveDownloadedAttachment(DIR, 'att-1', '..\\evil:name?.log', TXT)
    expect(safeLocalName('att-1', '..\\evil:name?.log')).not.toMatch(/[\\/:*?"<>|]/)
    expect(cachedAttachmentFile(DIR, 'att-1', '..\\evil:name?.log', TXT.length)).toBe(p)
    expect(cachedAttachmentFile(DIR, 'att-1', '..\\evil:name?.log', TXT.length + 1)).toBeNull()
  })

  it('文本附件有短预览；图片作为多模态消息回灌', () => {
    const logPath = join(DIR, 'sample.log')
    writeFileSync(logPath, TXT)
    expect(attachmentTextPreview(logPath, 'text/plain', 'sample.log')).toContain('device offline')
    const pngPath = saveDownloadedAttachment(DIR, 'att-img', 'shot.png', PNG)
    const msg = buildToolMediaMessage(
      [{ path: pngPath, name: 'shot.png', mime: 'image/png', size: PNG.length }],
      'mail_attachment_download', DIR
    )
    expect(msg?.role).toBe('user')
    const parts = Array.isArray(msg?.content) ? msg.content : []
    expect(parts.some((x: any) => x.type === 'image_url')).toBe(true)
    expect(parts.find((x: any) => x.type === 'image_url').image_url.url).toMatch(/^data:image\/png;base64,/)
  })
})

describe('错误口径与单项失败汇总', () => {
  it('403 / 404 / 授权失效 / 取消 / 通用错误各有安全提示', () => {
    expect(mailAttachmentErrorReason({ code: 'MAIL_AUTH_REQUIRED' })).toContain('重新授权')
    expect(mailAttachmentErrorReason({ status: 403 })).toContain('联系 IT')
    expect(mailAttachmentErrorReason({ status: 404 })).toContain('重新检索')
    expect(mailAttachmentErrorReason({ name: 'AbortError' })).toBe('已取消')
    expect(mailAttachmentErrorReason(new Error('boom'))).toBe('boom')
  })

  it('某项失败不影响同批成功计数', () => {
    const items = [
      { status: 'ok' },
      { status: 'cached' },
      { status: 'error', reason: '下载失败' },
      { status: 'skipped', reason: '超过上限' },
      { status: 'unsupported', reason: '云盘链接' }
    ]
    expect(mailAttachmentDownloadedCount(items)).toBe(2)
    expect(mailAttachmentDownloadedCount(undefined)).toBe(0)
  })
})
