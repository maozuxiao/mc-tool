import React, { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeSanitize from 'rehype-sanitize'
import rehypeHighlight from 'rehype-highlight'
import type { AIAttachment, AIInlineMark, AIMessage, AIToolRun } from '@shared/ai-types'
import { OA_ORIGIN } from '@shared/constants'
import { useStore } from '../../store'
import { Collapse, CodeBlock, Icon } from 'animal-island-ui'
import MermaidBlock, { MermaidLiveContext } from './MermaidBlock'
import { humanSize, CLIP_TYPE, type ClipPayload } from './chatPanelShared'

/**
 * AI 消息渲染层（从 ChatPanel.tsx 拆出，1.0.79）。
 *
 * 这里只包含「给定一条消息如何渲染」的纯展示逻辑：用户消息 chip 还原、
 * Markdown 正文（图片 / 链接 / Mermaid）、工具调用卡片。不含任何会话管理、
 * 流式请求、输入区逻辑 —— 那些仍留在 ChatPanel.tsx。
 *
 * 唯一对外导出的是 MessageItem：主组件在消息列表里用它；其余组件都是本文件私有。
 * 与 ChatPanel 的共享符号（humanSize / CLIP_TYPE / ClipPayload）放在 chatPanelShared.ts，
 * 避免两边互相 import 形成循环依赖。
 */

/**
 * 用户消息正文：把 chip 按发送时的位置摆回文字中间。
 *
 * 之前气泡里是「一排附件 + 一段文字」，看不出「这句话在说哪份附件」；
 * 有 `inlineMarks` 时就还原成输入区的样子（没有位置信息的老消息仍走纯文本）。
 */
function InlineMessageContent({
  content,
  marks,
  attachments
}: {
  content: string
  marks?: AIInlineMark[]
  attachments?: AIAttachment[]
}) {
  if (!marks?.length || !attachments?.length) {
    return <div className="ai-plain">{content}</div>
  }
  const byId = new Map(attachments.map(a => [a.id, a]))
  const sorted = marks.slice().sort((a, b) => a.at - b.at)
  const nodes: React.ReactNode[] = []
  let prev = 0

  sorted.forEach((m, i) => {
    const at = Math.max(prev, Math.min(m.at, content.length))
    if (at > prev) nodes.push(<span key={`t${i}`}>{content.slice(prev, at)}</span>)
    const a = byId.get(m.id)
    if (a) {
      nodes.push(
        <span className="ai-plain__chip" key={`c${i}`}>
          <AttachChip a={a} />
        </span>
      )
    }
    prev = at
  })
  if (prev < content.length) nodes.push(<span key="tail">{content.slice(prev)}</span>)

  return <div className="ai-plain ai-plain--inline">{nodes}</div>
}

/**
 * 附件 chip（消息回显共用；输入区是 ChatPanel 的命令式 DOM，不走这里）。
 *
 * 2026-12-07 修复：消息列表用 transform 做行虚拟化，每条消息都是独立层叠上下文，
 * 绝对定位的 `.ai-attach-preview` 无论 z-index 多高都会被下一条消息盖住。
 * 现在预览层改为 `createPortal` 挂到 body + `position: fixed`（与输入区
 * `.ai-inline-attach__tip` 同思路），彻底脱离虚拟化容器与滚动裁剪。
 * `pointer-events: none` 保证不会抢走 hover 造成闪烁；原生 title 保留。
 */
function AttachChip({ a, onRemove, preview = true }: {
  a: AIAttachment
  onRemove?: (id: string) => void
  /** 是否显示悬停浮层（原图 / 完整路径） */
  preview?: boolean
}) {
  const t = useStore(s => s.t)
  const isImg = a.kind === 'image' && !!a.dataUrl
  const label = a.name
  const chipRef = useRef<HTMLSpanElement | null>(null)
  const [tipAt, setTipAt] = useState<{ left: number; top: number } | null>(null)

  const showTip = React.useCallback(() => {
    if (!preview) return
    const r = chipRef.current?.getBoundingClientRect()
    if (!r) return
    const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - 308))
    const tipH = isImg ? 320 : 140
    const below = r.bottom + 8
    const top = below + tipH <= window.innerHeight ? below : Math.max(8, r.top - tipH - 8)
    setTipAt({ left, top })
  }, [preview, isImg])

  const hideTip = React.useCallback(() => setTipAt(null), [])

  useEffect(() => {
    if (!tipAt) return
    const hide = () => setTipAt(null)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [tipAt])

  const tip = tipAt && preview ? (
    <span
      className="ai-attach-preview ai-attach-preview--portal"
      style={{ left: tipAt.left, top: tipAt.top }}
    >
      {isImg ? (
        <>
          <img src={a.dataUrl} alt={a.name} />
          <span className="ai-attach-preview__meta">
            <span className="ai-attach-preview__name">{a.name}</span>
            {a.size ? <span className="ai-attach-preview__size">{humanSize(a.size)}</span> : null}
          </span>
          {a.path ? <span className="ai-attach-preview__path">{a.path}</span> : null}
        </>
      ) : (
        <>
          {a.path ? <span className="ai-attach-preview__path">{a.path}</span> : null}
          {a.size ? (
            <span className="ai-attach-preview__meta">
              <span className="ai-attach-preview__size">{humanSize(a.size)}</span>
            </span>
          ) : null}
        </>
      )}
    </span>
  ) : null

  return (
    <>
      <span
        ref={chipRef}
        className={`ai-attach-chip ${a.kind}`}
        title={preview ? (a.path || a.name) : undefined}
        onMouseEnter={showTip}
        onMouseLeave={hideTip}
        onFocus={showTip}
        onBlur={hideTip}
      >
        {isImg
          ? <img className="ai-attach-chip__thumb" src={a.dataUrl} alt="" draggable={false} />
          : <Icon name={a.kind === 'text' ? 'Pencil' : 'File'} size={12} />}
        <span className="ai-attach-chip__name">{label}</span>
        {a.size ? <span className="ai-attach-chip__size">{humanSize(a.size)}</span> : null}
        {a.truncated ? <span className="ai-attach-chip__warn">…</span> : null}
        {onRemove && (
          <button
            type="button"
            className="ai-attach-chip__remove"
            title={t('delete')}
            onClick={() => onRemove(a.id)}
          ><Icon name="Close" size={11} /></button>
        )}
      </span>
      {preview ? createPortal(tip, document.body) : null}
    </>
  )
}

/**
 * 解析鸿翼文件系统（wjxt 技能）产出的链接，把「预览」与「下载」分开：
 * - 预览：`…/preview.html?fileid=<guid>`（技能返回的 previewUrl，文件名列也用这个）
 * - 下载：同一地址 + `mcdl=1&name=<原始文件名>`（技能返回的 downloadUrl）
 * 返回 null = 不是这类链接（限定 streamax 域 + preview.html + fileid，避免误伤其它内网地址）。
 *
 * 为什么必须单独解析：下面「规格文件下载」的旧判据 `/[?&]fileId=/i` 是**大小写不敏感**的，
 * 会把 `fileid=` 认成 `fileId=` —— 于是点「预览」直接弹保存框，文件名还用了链接文案（「下载」），
 * 保存类型变成「所有文件」，得到一个没有后缀的文件（1.0.43 报的 bug）。
 */
function parseWjxtLink(raw: string): { fileGuid: string; download: boolean; name: string } | null {
  try {
    const u = new URL(raw)
    if (!/(^|\.)streamax\.com$/i.test(u.hostname)) return null
    if (!/\/preview\.html$/i.test(u.pathname)) return null
    const gid = u.searchParams.get('fileid') || u.searchParams.get('fileId') || ''
    if (!gid) return null
    // searchParams 已经解过码，不要再 decode 一次（否则名字里带 % 的会被二次解码弄坏）
    return { fileGuid: gid, download: u.searchParams.get('mcdl') === '1', name: u.searchParams.get('name') || '' }
  } catch {
    return null
  }
}

/**
 * AI 回复里的图片（1.0.51）。
 *
 * 此前 markdown 的 `img` 完全走默认渲染、也没有任何 CSS 约束，于是图片按**原始像素尺寸**
 * 撑开，超出气泡宽度后被裁掉 —— 知识库里的大幅技术图纸/线束图只能看到左侧一条（用户反馈）。
 * 现在两件事一起做：
 *   1. 尺寸交给 CSS（`.ai-msg-img`：自适应宽度 + 限高 + zoom-in 光标）；
 *   2. 点击时把**整条消息里的全部图片**交给右侧分栏预览（ESC 收起、←/→ 翻页）。
 *
 * 只依赖 store 的 action（引用在 set 时不变），所以不会打穿 MessageItem 的 memo 记忆化 ——
 * 若在这里订阅 `imgPreview` 本身，每开一次预览就会让**所有历史消息**重渲染一次。
 *
 * `srcs` / `index` 由 MessageItem 闭包捕获（列表由 message.content 派生，依赖一致）。
 */
const MarkdownImg = memo(function MarkdownImg(props: {
  src?: string
  alt?: string
  /** 当前这条消息里的全部图片，供预览分栏翻页 */
  srcs: string[]
  /** 本张图在 srcs 里的下标 */
  index: number
}) {
  const { src, alt, srcs, index } = props
  const t = useStore(s => s.t)
  const openImgPreview = useStore(s => s.openImgPreview)
  const [broken, setBroken] = useState(false)
  const url = String(src || '').trim()
  // 图片地址常带鉴权参数与失效时间，onError 必须有兜底：否则就是一个破图空白，
  // 用户完全不知道是链接过期了还是网络断了。
  if (broken || !url) {
    return <span className="ai-img-broken">{t('aiImgLoadFail')}</span>
  }
  return (
    <img
      className="ai-msg-img"
      src={url}
      alt={alt || ''}
      loading="lazy"
      decoding="async"
      title={t('aiImgZoomHint')}
      onError={() => setBroken(true)}
      onClick={() => openImgPreview({ srcs, index, alt })}
    />
  )
})

/** 从 markdown 源码里取出全部图片地址（与渲染结果一致：`! [alt] (url)`）。
 *  用于「上一张 / 下一张」—— 必须按**同一份顺序与去重规则**，
 *  否则分栏计数会与实际图片对不上（`index` 是按这个列表定位的）。 */
function extractImageUrls(content: string): string[] {
  const out: string[] = []
  const re = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content || ''))) {
    const u = m[1].trim()
    if (u && !out.includes(u)) out.push(u)
  }
  return out
}

function MarkdownLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  const t = useStore(s => s.t)
  const display = typeof children === 'string' ? children : ''
  const [downloading, setDownloading] = useState(false)
  // 流式下载进度（主进程边下边写时按块推过来）：链接文案显示「下载中 42%」，
  // 让「选完保存位置后文件慢慢长大」这件事在界面上看得见
  const [progress, setProgress] = useState<{ received: number; total: number } | null>(null)
  const dlIdRef = useRef('')

  useEffect(() => {
    const off = window.mcApi.onDownloadProgress?.(p => {
      if (!p || p.id !== dlIdRef.current) return
      if (p.error || p.done) { setProgress(null); return }
      setProgress({ received: Number(p.received || 0), total: Number(p.total || 0) })
    })
    return () => { off?.() }
  }, [])

  /** 每次点击生成一个下载 id：进度事件靠它认领自己那一条（同一页可能同时有多个下载链接） */
  const beginDownload = (): string => {
    const id = `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    dlIdRef.current = id
    setProgress(null)
    return id
  }

  const handleClick = async (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (!href || downloading) return

    // 把相对路径补成 OA 绝对地址
    let url = href
    if (url.startsWith('/')) url = OA_ORIGIN + url
    if (!/^https?:\/\//i.test(url)) return

    // 鸿翼文件系统（wjxt 技能）的链接单独分流，必须排在「规格文件下载」判据之前（见 parseWjxtLink 注释）
    const wjxt = parseWjxtLink(url)
    if (wjxt) {
      if (!wjxt.download) {
        // 预览 = 在应用内窗口打开站点预览页：同一登录分区免登录，**不触发下载**
        void window.mcApi.openOaWindow?.(url)
        return
      }
      // 下载 = 弹「另存为」：主进程先按 fileGuid 换出原始文件直链，再**流式**落盘到用户选的路径
      const id = beginDownload()
      setDownloading(true)
      try {
        const res: any = await window.mcApi.wjxtDownload({ fileGuid: wjxt.fileGuid, name: wjxt.name, id })
        if (!res?.ok && !res?.canceled) {
          void window.mcApi.showMessage({
            type: 'error',
            message: res?.error === 'NEED_RELOGIN'
              ? t('fileNeedLogin')
              : res?.error === 'WJXT_NO_FILE_URL'
                ? t('aiFileNoUrl')
                : t('aiFileDownloadFail', { m: res?.error || 'unknown' })
          })
        } else if (res?.renamed) {
          // 自动改名落盘（目录已有同名文件且可能被占用）：告知实际文件名
          void window.mcApi.showMessage({ type: 'info', message: t('downloadRenamed', { p: String(res?.savedPath || '') }) })
        }
      } catch (err: any) {
        void window.mcApi.showMessage({ type: 'error', message: t('fileDownloadFail', { m: err?.message || String(err) }) })
      } finally {
        setDownloading(false)
      }
      return
    }

    // 判断是不是规格文件下载链接（OA / MC 规格文件：`fileId=` **大小写敏感**，
    // 别再写成 /i —— 那会把上面已拦下的 `fileid=` 预览链接又拉回下载分支）
    const isSpec = /\/specificationFileDownload\b/i.test(url) ||
      /[?&]fileId=/.test(url) ||
      /[?&]fileName=/i.test(url)

    if (isSpec) {
      const u = new URL(url)
      let filename = u.searchParams.get('fileName') || display || 'spec-file'
      try { filename = decodeURIComponent(filename) } catch { /* 保持原样 */ }
      // 下载/保存都不弹提示框：链接文案本身会变成「下载中…」，
      // 只有真正出错（登录失效、网络失败）才提示，避免打扰用户。
      const id = beginDownload()
      setDownloading(true)
      try {
        const res: any = await window.mcApi.downloadFile({ url, filename, id })
        if (!res?.ok && !res?.canceled) {
          void window.mcApi.showMessage({
            type: 'error',
            message: res?.error === 'NEED_RELOGIN'
              ? t('fileNeedLogin')
              : t('fileDownloadFail', { m: res?.error || 'unknown' })
          })
        } else if (res?.renamed) {
          // 自动改名落盘（目录已有同名文件且可能被占用）：告知实际文件名
          void window.mcApi.showMessage({ type: 'info', message: t('downloadRenamed', { p: String(res?.savedPath || '') }) })
        }
      } catch (err: any) {
        void window.mcApi.showMessage({ type: 'error', message: t('fileDownloadFail', { m: err?.message || String(err) }) })
      } finally {
        setDownloading(false)
      }
      return
    }

    // 内网地址（OA / IAM / MC 等）必须在应用内窗口打开：系统浏览器的 cookie 库与本应用的
    // partition 完全隔离，点过去只会被 302 到 IAM 登录页要求重新扫码。外部站点才交给系统浏览器。
    try {
      const h = new URL(url).hostname.toLowerCase()
      if (/(^|\.)streamax\.com$/.test(h)) {
        void window.mcApi.openOaWindow?.(url)
        return
      }
    } catch { /* 非法 URL：走下面的系统浏览器兜底 */ }
    // 普通外部链接用系统默认浏览器打开，避免在当前窗口导航导致白屏
    window.mcApi.openExternal?.(url)
  }

  return (
    <a
      href={href}
      className={`ai-md-link${downloading ? ' busy' : ''}`}
      onClick={handleClick}
      /* 用 aria-busy 而不是 aria-disabled：项目的自定义光标（cursor.css 引 animal-island-ui 规则）
         对 [aria-disabled='true'] 会强制 `cursor: not-allowed`，下载中光标会变成「圆圈禁行」，
         看起来像卡住/转圈（用户反馈过）。busy 态本身已用 .busy 的 pointer-events:none 防重复点击。 */
      aria-busy={downloading}
    >
      {downloading
        ? (progress?.total
          ? t('downloadingPercent', { p: Math.min(99, Math.round((progress.received / progress.total) * 100)) })
          : t('downloading'))
        : children}
    </a>
  )
}

/**
 * 复制「正文 + 内联附件结构」。
 *
 * 自定义 MIME 走不了 `navigator.clipboard`（Chromium 只接受白名单类型，其余直接
 * NotAllowedError），只能用「临时选中一个隐藏 textarea + 在 copy 事件里 setData」这条老路 ——
 * 在 copy 事件里写进去的类型会原样进系统剪贴板。
 *
 * 这样已经发送出去的消息也能「点复制 → 粘回输入框」，附件与位置都不丢。
 */
function copyRich(text: string, customJson?: string): boolean {
  if (!customJson) return false
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.left = '-9999px'
  ta.style.top = '0'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()

  const handler = (e: ClipboardEvent) => {
    e.clipboardData?.setData('text/plain', text)
    e.clipboardData?.setData(CLIP_TYPE, customJson)
    e.preventDefault()
    // 别让输入区那个「复制带 chip」的全局监听再改写一次
    e.stopPropagation()
  }

  document.addEventListener('copy', handler, true)
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.removeEventListener('copy', handler, true)
    document.body.removeChild(ta)
  }
}

// 复制优先用 Clipboard API；file:// 协议下它可能不可用，回退到 execCommand
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* 继续走回退方案 */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch { return false }
}

// 把消息时间戳格式化为 YYYY/MM/DD HH:MM:SS（按本机时区，年份补全为 4 位；日期用斜杠、时间用冒号）
function fmtDate(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  const yyyy = String(d.getFullYear())
  return `${yyyy}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 取 react-markdown 交给 code 组件的纯文本（children 可能是 string、number 或它们的数组） */
function plainTextOf(children: any): string {
  if (Array.isArray(children)) return children.map(plainTextOf).join('')
  if (typeof children === 'string' || typeof children === 'number') return String(children)
  return ''
}

export const MessageItem = memo(function MessageItem({
  message, thinking, streaming, emptyHint, onContinue, highlighted
}: {
  message: AIMessage
  thinking?: boolean
  /** 本条消息还在流式增长（只有最后一条会为 true）；Mermaid 图据此推迟渲染 */
  streaming?: boolean
  emptyHint?: 'stopped' | 'timeout'
  onContinue?: () => void
  /** 历史提问面板「定位」后短暂高亮 */
  highlighted?: boolean
}) {
  const t = useStore(s => s.t)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)

  // Markdown 解析（remark / rehype + 代码高亮）是这里最贵的一步：此前只要父组件重渲染
  // （每次 delta、每次切视图、每次改语言或主题）就会把**全部历史消息**重新解析一遍。
  // 按 content 记忆化后，内容未变的消息永远复用上一次的结果；叠加 memo，
  // 流式期间只有正在增长的那一条会重新解析。
  //
  // 2026-10-11：顺带提取本条消息的全部图片，供预览分栏「上一张/下一张」用。
  // 与 rendered 共用同一个依赖（message.content），所以不会额外破坏记忆化。
  const images = useMemo(() => extractImageUrls(message.content), [message.content])
  const rendered = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        // ignoreMissing：```mermaid 不是 highlight.js 的已注册语言（hljs 没有 mermaid），
        // 默认行为是「未知语言直接抛错」，整个气泡都会渲染失败。跳过即可，代码原样保留
        // 给下面的 code 组件去画图。
        rehypePlugins={[rehypeSanitize, [rehypeHighlight, { ignoreMissing: true }]]}
        components={{
          a: MarkdownLink,
          img: (props: { src?: string; alt?: string }) => (
            <MarkdownImg
              {...props}
              srcs={images}
              index={Math.max(0, images.indexOf(String(props?.src || '').trim()))}
            />
          ),
          // ```mermaid → 交给 MermaidBlock 渲染成 SVG（其余代码块保持默认的 pre>code）
          code: (props: any) => {
            const cls = String(props?.className || '')
            if (/language-mermaid/.test(cls)) return <MermaidBlock code={plainTextOf(props.children)} />
            return <code className={props.className}>{props.children}</code>
          },
          // MermaidBlock 自己就是块级容器，不能再被 <pre> 包一层（会被 pre 的深底与
          // overflow-x 框住，还会带出一层多余滚动条）
          pre: (props: any) => {
            const kids: any[] = Array.isArray(props?.children) ? props.children : [props?.children]
            if (kids.some((k: any) => /language-mermaid/.test(String(k?.props?.className || '')))) {
              return <>{props.children}</>
            }
            return <pre>{props.children}</pre>
          }
        }}
      >
        {message.content}
      </ReactMarkdown>
    ),
    [message.content]
  )

  useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current) }, [])

  const handleCopy = async () => {
    // 带内联附件结构的消息：复制时连 chip 与附件一起带走（粘回输入区能完整还原）
    let payload: string | undefined
    if (message.inlineMarks?.length && message.attachments?.length) {
      const byId = new Map(message.attachments.map(a => [a.id, a]))
      const chips = message.inlineMarks
        .map(m => ({ at: m.at, att: byId.get(m.id) }))
        .filter(c => !!c.att) as { at: number; att: AIAttachment }[]
      if (chips.length) {
        payload = JSON.stringify({ v: 1, text: message.content, chips } as ClipPayload)
      }
    }
    const ok = payload
      ? copyRich(message.content || '', payload)
      : await copyText(message.content || '')
    if (!ok) return
    setCopied(true)
    if (copyTimer.current) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className={`ai-message ${message.role}${highlighted ? ' is-highlighted' : ''}`}>
      <div className="ai-avatar">{message.role === 'user' ? t('aiRoleUser') : 'AI'}</div>
      <div className="ai-message-body">
        {/* 附件回显（1.0.43）：历史里也保留，追问时能对上「你说的是哪张图/哪个文件」。
            2026-10-30：有 inlineMarks 的（新消息）已经在正文里内联显示了，
            这里不再额外铺一排，否则同一批附件会显示两遍、还把气泡顶下去。 */}
        {!!message.attachments?.length && !message.inlineMarks?.length && (
          <div className="ai-msg-attach-list">
            {message.attachments.map(a => <AttachChip key={a.id} a={a} />)}
          </div>
        )}
        <div className="ai-bubble">
          {(message.toolRuns || []).map(run => <ToolRunCard key={run.id} run={run} />)}
          {message.role === 'assistant'
            ? (
              <>
                {/* 流式标记走 context 而不是塞进 useMemo 依赖：渲染树按 content 记忆化，
                    若把它写进依赖表，每个 delta 都会重建整棵 markdown 树（正是 memo 想避免的）。
                    消费 context 的只有 MermaidBlock，更新成本可以忽略。 */}
                <MermaidLiveContext.Provider value={!!streaming}>
                  {rendered}
                </MermaidLiveContext.Provider>
                {thinking && (
                  <div className="ai-thinking">
                    <span className="ai-thinking-dots"><i /><i /><i /></span>
                    {t('aiThinking')}
                  </div>
                )}
                {/* 停止 / 超时后模型一句都没输出时，气泡是空的 —— 补一句说明，
                    否则看起来像「AI 没反应」。历史里（没有 in-memory 原因）退化为通用文案。 */}
                {!thinking && !message.content && (
                  <div className="ai-msg-empty">
                    {emptyHint === 'timeout'
                      ? t('aiMsgEmptyTimeout')
                      : emptyHint === 'stopped'
                        ? t('aiMsgEmptyStopped')
                        : t('aiMsgEmptyGeneric')}
                  </div>
                )}
              </>
            )
            : <InlineMessageContent
                content={message.content}
                marks={message.inlineMarks}
                attachments={message.attachments}
              />}
        </div>
        <div className="ai-message-actions">
          <span className="ai-msg-time">{fmtDate(message.createdAt)}</span>
          {/* 「继续」：模型只回了句计划就停时，一键让它接着干（免手打「请继续」）。
              放在「复制」左边（1.0.46 用户反馈：两个按钮相邻且都是小胶囊，继续在右端时
              想点复制容易误触到它）；只给助手消息、且思考占位态不显示（那时本来就在生成中）。 */}
          {message.role === 'assistant' && !thinking && onContinue && (
            <button type="button" className="ai-copy-btn" onClick={onContinue} title={t('aiContinueTip')}>
              <Icon name="Play" size={13} />
              <span>{t('aiContinueBtn')}</span>
            </button>
          )}
          <button className="ai-copy-btn" onClick={handleCopy} disabled={!message.content}>
            <Icon name={copied ? 'Check' : 'File'} size={13} />
            <span>{copied ? t('aiCopied') : t('aiCopy')}</span>
          </button>
        </div>
      </div>
    </div>
  )
})

/** 展开区 JSON 超过这个字符数就不再高亮。
 *  库 <CodeBlock> 是「按 token 切词再逐个拼 <span>」的实现，一份十万字符的工具返回
 *  会拼出上万个节点、把整个对话区拖卡。超过上限就退回纯文本 <pre>：
 *  高亮只是可读性优化，不值得为一次大响应牺牲面板的响应速度。
 *  （阈值按「正常工具返回都在几千字符内」留足余量，实际几乎不会触发。） */
const CODE_HIGHLIGHT_MAX = 20000

/** 展开区 JSON 真正写进 DOM 的硬上限（1.0.42 性能优化）。
 *
 *  库的 <Collapse> 把 answer **一直挂在 DOM 里**（靠 grid-template-rows 收起，见其源码），
 *  所以「折叠着」并不等于「没有成本」。而一次物料查询的 output 就可能是几百行 JSON
 *  （实测：197 条记录），十来张工具卡叠起来就是 MB 级文本常驻对话区 ——
 *  它同时解释了两个现象：
 *    · 在 AI 输入框里打字发卡：每个字符都要让浏览器重排这一大片 DOM；
 *    · 展开工具卡发卡：展开动画要对整块巨型文本重新布局。
 *  因此这里对**真正进 DOM 的那一份**做截断；完整内容仍可一键复制，信息不丢。
 *  注：JSON.stringify「完整内容」那一步仍然保留（复制要用），但只是内存里的字符串，
 *  不进 DOM，成本远低于让几 MB 文本参与布局。 */
const TOOL_JSON_MAX_CHARS = 3000
const TOOL_JSON_MAX_LINES = 50

/** 按行数与字符数双重上限截断，返回截断后的文本与是否发生了截断 */
function clampJson(text: string): { shown: string; truncated: boolean } {
  let shown = text
  let truncated = false
  const lines = shown.split('\n')
  if (lines.length > TOOL_JSON_MAX_LINES) {
    shown = lines.slice(0, TOOL_JSON_MAX_LINES).join('\n')
    truncated = true
  }
  if (shown.length > TOOL_JSON_MAX_CHARS) {
    shown = shown.slice(0, TOOL_JSON_MAX_CHARS)
    truncated = true
  }
  return { shown, truncated }
}

/** 把库 <CodeBlock> 压进聊天气泡的尺寸。
 *
 *  库默认是 20px 24px 内边距 / 14px 字号 / 20px 圆角，那是按文档页的留白定的，
 *  塞进气泡会明显偏大。这里沿用原先 .ai-tool-run__pre 的度量（10px 内边距、
 *  11.5px 字号、280px 限高、8px 圆角），只保留库自己的深色代码底与复制按钮。
 *  深色底 / 边框 / 等宽字体 / overflow 都来自库，不必在这里重复声明。
 *
 *  #13：原先这里给了 paddingRight:88 给库自带复制按钮让位，但库按钮是 absolute
 *  浮在 pre 上的，首行超长横向滚动时文字仍会滚进留白被按钮盖住。现在关掉库的
 *  copyable，改用下方独立的自绘按钮行，代码区可完整占宽，故不再需要右侧留白。 */
const CODE_BLOCK_STYLE: React.CSSProperties = {
  margin: 0,
  padding: '10px',
  fontSize: 11.5,
  maxHeight: 280,
  borderRadius: 8
}

/**
 * 工具调用折叠卡。
 *
 * 原先自绘「button + 条件渲染 <pre>」，现改用库 <Collapse>（文档 #/collapse）：
 * 展开/收起、+/− 徽标与高度过渡都由库负责，用法与物料查询页的「批量查询料号」一致。
 * 库的 answer 始终在 DOM 里（靠 grid-template-rows 收起），所以详情不再随展开挂载/卸载。
 * 问答卡本身是按 FAQ 区尺度设计的（见 ai-chat.css 的 .ai-tool-run-collapse 说明），
 * 这里只通过结构选择器把它压到聊天气泡内的尺寸，不命中库的哈希类名。
 *
 * 展开区是 input / output 两份 JSON。原先直接用裸 <pre> 输出，长描述里全是转义的
 * 双引号和 | 分隔符，几乎读不出结构。库里唯一做代码着色的是 <CodeBlock>
 * （rehype-highlight 只作用于 markdown 正文里的围栏代码，这里不是 markdown），
 * 它的分词器覆盖「字符串 / 数字 / true·false·null / 括号冒号」——正好是 JSON 的全部词法，
 * 所以直接拿来用，不需要额外的高亮库。
 */
const ToolRunCard = memo(function ToolRunCard({ run }: { run: AIToolRun }) {
  const t = useStore(s => s.t)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)
  useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current) }, [])

  // 完整 JSON：只用于「复制完整内容」，不进 DOM（见 TOOL_JSON_MAX_CHARS 的说明）
  const full = useMemo(() => {
    const head = JSON.stringify(run.input, null, 2)
    return run.output ? `${head}\n${JSON.stringify(run.output, null, 2)}` : head
  }, [run.input, run.output])
  // 真正写进 DOM 的那一份：已截断
  const { shown, truncated } = useMemo(() => clampJson(full), [full])

  const handleCopyFull = async () => {
    const ok = await copyText(full)
    if (!ok) return
    setCopied(true)
    if (copyTimer.current) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <Collapse
      className={`mc-collapse ai-tool-run-collapse ${run.status}`}
      question={
        <span className="ai-tool-run__q">
          {/* 运行中=Clock / 失败=Close / 完成=Check（库无 warning 图标，失败用叉号表达） */}
          <Icon name={run.status === 'running' ? 'Clock' : run.status === 'error' ? 'Close' : 'Check'} size={13} />
          <span className="ai-tool-run__name">{run.summary || run.toolName}</span>
          <span className="ai-tool-run__time">{run.durationMs ? `${(run.durationMs / 1000).toFixed(1)}s` : ''}</span>
        </span>
      }
      answer={
        <>
          {/* 被截断（= 本来就是个超大返回）时直接走纯文本兜底：
              一是与上面 CODE_HIGHLIGHT_MAX 的既定策略一致（大返回不做高亮），
              二是避免库 <CodeBlock> 把这几千字符再切成上千个 <span>，
              三是它的内置复制按钮只能复制「这一段」，容易让人以为复制到了完整内容 ——
              完整内容由下面这行的按钮负责。 */}
          {truncated || shown.length > CODE_HIGHLIGHT_MAX
            ? <pre className="ai-tool-run__pre">{shown}</pre>
            : <CodeBlock code={shown} style={CODE_BLOCK_STYLE} copyable={false} />}
          {/* #13：复制按钮独立成行、始终显示，不再浮在代码上遮挡首行；
              自绘按钮复制的是完整 input+output，比库按钮只复制 shown 更准确。 */}
          <div className="ai-tool-run__more">
            {truncated && <span className="ai-tool-run__more-hint">{t('aiJsonTruncated', { n: full.length })}</span>}
            <button type="button" className="ai-copy-btn" onClick={handleCopyFull}>
              <Icon name={copied ? 'Check' : 'File'} size={13} />
              <span>{copied ? t('aiCopied') : t('aiCopyFull')}</span>
            </button>
          </div>
        </>
      }
    />
  )
})
