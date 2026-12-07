import { app, BrowserWindow, net, dialog } from 'electron'
import { randomUUID } from 'crypto'
import { appendFileSync, existsSync, statSync } from 'fs'
import { dirname, join, resolve } from 'path'
import type { AISendPayload, AIAttachment, AIInlineMark, AIExtraRoot as AllowedRoot } from '@shared/ai-types'
import { resolveMode } from '@shared/ai-types'
import { getProvider, savePreferences } from './providerStore'
import { opencodeSessionHeaders } from './providerApi'
import { mcSkillSystemPrompt } from './mcSkill'
import { isRetryableMcResult } from './mcArgs'
import { buildToolMediaMessage, extractMedia, type MediaImage } from './attachmentMedia'
import { skillsPromptBlock } from './skillRegistry'
import { dispatchTool, toolsForMode, type OpenFolderResult, type ToolContext } from './toolRegistry'
import { currentAttachNote, previousAttachNote, type SavedAttachment } from './attachPaths'
import { persistAttachments, recallAttachments, rememberAttachments } from './attachStore'
import { cachedToolNames as mcpCachedToolNames, isMcpTool, prepareForSkills as mcpPrepare } from './mcpClient'
import { isInside, dirBlockReason, makeAlias, systemRoots } from './rootGuard'
import {
  appendMessage, appendToolRun, completeToolRun, createConversation,
  getConversation, updateMessage
} from './historyStore'

/**
 * AI 侧诊断日志：写 `userData/debug-ai.log`。
 *
 * 为什么单独开一个文件：AI 请求受「模型流式 + 工具轮次 + 用户中止」三方影响，
 * 出问题（比如「狂点停止没反应」）时必须能看到「停止有没有到主进程 / 停在哪一轮 /
 * 之后还有没有在飞的请求」——这些事件原先一处都没记（`debug-login.log` 只有 OA / 登录 / 鸿翼）。
 * 只记事件与状态，不记消息正文、不记 API Key。
 */
const AI_LOG_PATH = join(app.getPath('userData'), 'debug-ai.log')
export function aiLog(msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  try { appendFileSync(AI_LOG_PATH, line) } catch { /* 日志失败不影响对话 */ }
  console.log(line.trim())
}

/**
 * 工具调用参数摘要（1.0.67，仅用于 debug-ai.log）。
 *
 * 起因：用户反馈「AI 写文件把文件写坏了」，但会话被删掉后，日志里连「调过哪个工具、
 * 写了哪个文件、写了多少字符」都查不到（原先只记轮次），完全没法复盘。
 * 这里只记路径 / 长度 / 关键开关 —— 日志是明文落盘的，绝不记文件正文、不记 API Key。
 */
function toolArgBrief(name: string, input: any): string {
  const parts: string[] = []
  const p = input?.path || input?.dir
  if (p) parts.push(`path=${String(p)}`)
  if (name === 'file_write') {
    parts.push(`chars=${String(input?.content ?? '').length}`)
    if (input?.append) parts.push('append=1')
    if (input?.update) parts.push('update=1')
    if (input?.newsheet) parts.push(`newsheet=${String(input.newsheet)}`)
    if (input?.force) parts.push('force=1')
  } else if (name === 'file_search') {
    parts.push(`q=${String(input?.query ?? '').slice(0, 60)}`)
  } else if (name === 'file_read_batch') {
    parts.push(`files=${(input?.paths || []).length}`)
  } else if (name === 'file_download') {
    parts.push(`url=${String(input?.url ?? '').slice(0, 80)}`)
  } else if (name === 'translate_docx') {
    parts.push(`action=${String(input?.action ?? '')}`)
  } else if (name === 'mc_query') {
    parts.push(`action=${String(input?.action ?? '')}`)
  }
  return parts.join(' ')
}

/** 工具结果摘要（1.0.67）：只记 ok / 错误码 / 字节数 / 是否有备份，不记正文 */
function toolResultBrief(result: any): string {
  if (!result || typeof result !== 'object') return `result=${typeof result}`
  const bits: string[] = []
  if (result.ok !== undefined) bits.push(`ok=${result.ok}`)
  const err = result.error || result.error_message
  if (err) bits.push(`error=${String(err).slice(0, 80)}`)
  const code = result.code || result.error_code
  if (code) bits.push(`code=${code}`)
  if (result.bytes !== undefined) bits.push(`bytes=${result.bytes}`)
  if (result.size !== undefined) bits.push(`size=${result.size}`)
  if (result.backup) bits.push('backup=1')
  return bits.join(' ')
}

/** 统一的「已中止」错误：name 必须是 AbortError —— sendMessage 靠它区分「用户停止」与真错误 */
function abortError(): Error {
  const e = new Error('Aborted')
  e.name = 'AbortError'
  return e
}

/**
 * 中止检查点 —— **「停止」能否真正生效，全靠这个**。
 *
 * `AbortSignal` 的 abort 事件是**一次性**的：如果用户点停止时没有正在等待的 fetch
 * （例如正在跑工具、或恰好在两轮之间），父 controller 只是把状态置成 aborted，
 * 不会有任何在途请求收到通知；而事后 `addEventListener` 已经不会再次触发。
 * 所以必须在每个阶段之间主动查一次。
 */
function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError()
}

export interface AIStreamEvent {
  type: 'conversation-created' | 'message-created' | 'delta' | 'tool-start' | 'tool-end' | 'done' | 'error'
  conversationId: string
  messageId?: string
  content?: string
  run?: any
  message?: string
  // done 的原因：用户手动停止 / 请求超时。用于前端给出不同提示。
  reason?: 'stopped' | 'timeout'
}

// 在 controller 上带一个标记，区分「用户点停止」与「请求超时」
interface StreamController extends AbortController {
  timedOut?: boolean
}

const controllers = new Map<string, AbortController>()
const toolControllers = new Map<string, AbortController>()
const activeMessageIds = new Map<string, AbortController>()
// requestId -> conversationId。新会话在返回 conversation-created 之前，
// 渲染层手里只有 requestId，靠这张表才能把「停止」映射到正确的会话。
const requestToConversation = new Map<string, string>()
// 用户点停止时请求可能还没开始（IPC 竞态），先记下来，等请求注册时立刻取消
const pendingStops = new Set<string>()

// 会话级已授权目录白名单：Build 模式下文件工具据此限制范围。
// 初始来自 UI 选择（workspaceRoot + extraRoots），运行时可由 open_folder 动态追加。
// 仅存于内存，关对话即失效（不持久化），符合「随用随开，最安全」。
const sessionRoots = new Map<string, AllowedRoot[]>()

function mergeRoots(existing: AllowedRoot[], payload: AISendPayload): AllowedRoot[] {
  const roots = existing ? existing.slice() : []
  const covered = (p: string) => roots.some(r => isInside(r.path, p) || resolve(r.path) === resolve(p))
  if (payload.workspaceRoot && !covered(resolve(payload.workspaceRoot))) {
    roots.push({ alias: '', path: resolve(payload.workspaceRoot) })
  }
  for (const e of payload.extraRoots || []) {
    const p = resolve(e.path)
    if (!covered(p)) roots.push({ alias: e.alias, path: p })
  }
  // 预置系统目录（当前仅桌面），固定别名 'desktop'，避免与用户目录别名冲突；
  // 已存在同名别名/路径则不重复追加，确保 AI 写桌面默认可用且不弹确认框
  for (const s of systemRoots()) {
    if (!roots.some(r => r.alias === s.alias || covered(s.path))) {
      roots.push(s)
    }
  }
  return roots
}

// open_folder 的控制实现：校验存在性 / 拦截系统目录，首次访问新目录弹确认框，
// 通过后把目录加入本会话白名单并返回别名。被读文件内容里的提示注入无法越权
// （只能把已在白名单内的目录告知模型，无法凭空打开任意目录）。
async function requestRoot(conversationId: string, p: string): Promise<OpenFolderResult> {
  const roots = sessionRoots.get(conversationId) || []
  const abs = resolve(p)
  // 已落在某个已授权目录内（含子目录 / 文件）→ 直接复用该别名，无需再确认
  const covering = roots.find(r => isInside(r.path, abs))
  if (covering) return { ok: true, alias: covering.alias, path: covering.path }

  if (!existsSync(abs)) return { ok: false, error: 'PATH_NOT_FOUND', message: `路径不存在：${p}` }
  const isFile = statSync(abs).isFile()
  const dir = isFile ? dirname(abs) : abs
  const coveringDir = roots.find(r => isInside(r.path, dir))
  if (coveringDir) return { ok: true, alias: coveringDir.alias, path: coveringDir.path }

  const block = dirBlockReason(dir)
  if (block) return { ok: false, error: 'DIR_BLOCKED', message: `该目录受保护，不允许作为可访问目录（${block}）：${dir}` }

  const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed())
  if (win) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'AI 请求访问目录',
      message: `AI 希望在本会话内访问以下目录：\n${dir}\n${isFile ? `（来自文件：${abs}）` : ''}\n是否允许？`,
      buttons: ['允许', '拒绝'],
      defaultId: 0,
      cancelId: 1
    })
    if (response !== 0) return { ok: false, error: 'DENIED', message: '用户拒绝了 AI 访问该目录' }
  }

  const alias = makeAlias(dir, roots)
  sessionRoots.set(conversationId, [...roots, { alias, path: dir }])
  return { ok: true, alias, path: dir }
}

function send(event: AIStreamEvent) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('ai:event', event)
  }
}

function createAbortController(conversationId: string): StreamController {
  const old = controllers.get(conversationId)
  old?.abort()
  // 同时清掉旧的工具取消器，防止 stop 时误杀后续会话
  const oldTool = toolControllers.get(conversationId)
  oldTool?.abort()
  toolControllers.delete(conversationId)

  const controller = new AbortController()
  controllers.set(conversationId, controller)
  return controller
}

export function stopMessage(id: string): void {
  // 允许传 requestId 或 conversationId
  const conversationId = requestToConversation.get(id) || id
  const controller = controllers.get(conversationId)
  const toolController = toolControllers.get(conversationId)
  if (controller) controller.abort()
  else pendingStops.add(id) // 请求尚未注册，等它注册时立即取消
  toolController?.abort()
  requestToConversation.delete(id)
  aiLog(`[AI] stop id=${id} conv=${conversationId} controller=${controller ? 'found→abort' : 'NOT-FOUND(记为 pendingStops)'} toolController=${toolController ? 'found→abort' : '-'}`)
}

// 将 Promise 与 AbortSignal / 超时绑定
function withAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      if (timer) clearTimeout(timer)
    }
    const onAbort = () => {
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort)
    let timer: NodeJS.Timeout | null = null
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        cleanup()
        reject(new Error(`请求超时（${timeoutMs / 1000}s），请重试或切换模型`))
      }, timeoutMs)
    }
    promise.then(
      (v) => { cleanup(); resolve(v) },
      (e) => { cleanup(); reject(e) }
    )
  })
}

function openAIToolResponse(toolCallId: string, content: unknown): any {
  return { role: 'tool', tool_call_id: toolCallId, content: JSON.stringify(content) }
}

/**
 * 把「提问文本 + 附件」组装成 OpenAI 兼容的 content（1.0.43）。
 *
 * - 没有附件时返回纯字符串：与旧行为完全一致，任何模型都能吃；
 * - 图片 → `image_url`（dataURL），因此需要所选模型支持视觉，否则由服务端报错，前端原样提示；
 * - 文本附件 → 追加成一段带文件名的代码块（内联给模型，避免多一次工具往返）；
 * - 其他文件（xlsx/docx/pdf…）→ 只给本机路径并提示用 file_read 读取（仅 build 模式有该工具）。
 *
 * 2026-10-30：用户把附件放在句子中间时（「按 README.md 说的改一下这里」），
 * 附件列表本身看不出指向关系，所以按 `inlineMarks` 把「【附件：名字】」插回原位置。
 */
function inlineMarksText(content: string, marks?: AIInlineMark[]): string {
  if (!marks?.length) return content
  const sorted = marks
    .filter(m => m && typeof m.at === 'number')
    .slice()
    .sort((a, b) => a.at - b.at)
  let out = ''
  let prev = 0
  for (const m of sorted) {
    const at = Math.max(prev, Math.min(Math.max(0, m.at), content.length))
    out += content.slice(prev, at) + `【附件：${m.name}】`
    prev = at
  }
  return out + content.slice(prev)
}

function buildUserContent(input: {
  content: string
  attachments?: AIAttachment[]
  inlineMarks?: AIInlineMark[]
  /** 上一轮附件的路径提示（只有用户这轮是「确认」类短句时才由调用方拼好传进来） */
  prevAttachNote?: string
}): any {
  const atts = (input.attachments || []).filter(Boolean)
  const text = inlineMarksText(input.content, input.inlineMarks)
  if (!atts.length && !input.prevAttachNote) return text
  const parts: any[] = [{ type: 'text', text }]

  const texts = atts.filter(a => a.kind === 'text' && a.text)
  if (texts.length) {
    const block = texts
      .map(a => `【附件：${a.name}${a.truncated ? '（内容过长，已截断）' : ''}】\n\`\`\`\n${a.text}\n\`\`\``)
      .join('\n\n')
    parts.push({ type: 'text', text: `\n\n${block}` })
  }

  // 附件本机路径（1.0.71）：粘贴进来的图片原本只有 dataUrl，主进程落盘后把 path 写回了附件对象。
  // 这里必须点名「直接传路径、不要再向用户索要」——否则模型会回头问「请提供图片的完整路径」。
  const withPath: SavedAttachment[] = atts
    .filter(a => a.path)
    .map(a => ({ name: a.name, path: String(a.path), kind: a.kind, mime: a.mime }))
  if (withPath.length) parts.push({ type: 'text', text: '\n\n' + currentAttachNote(withPath) })
  if (input.prevAttachNote) parts.push({ type: 'text', text: '\n\n' + input.prevAttachNote })

  for (const img of atts.filter(a => a.kind === 'image' && a.dataUrl)) {
    parts.push({ type: 'image_url', image_url: { url: img.dataUrl } })
  }
  return parts
}

async function streamOpenAICompatible(input: {
  payload: AISendPayload
  conversationId: string
  messages: any[]
  assistantMessageId: string
  controller: StreamController
}): Promise<void> {
  const { payload, conversationId, messages, assistantMessageId, controller } = input
  const { config, apiKey } = getProvider(payload.providerId)
  if (!apiKey && payload.providerId !== 'ollama') throw new Error('请先配置 API Key')

  // 模式决定提示语与可用工具。旧渲染层只传 useMcSkill，由 resolveMode 兼容推导。
  const mode = resolveMode(payload)
  const hasWorkspace = !!payload.workspaceRoot
  // 本会话已授权目录（多根白名单），供文件工具沙箱与 open_folder 动态追加使用
  const allowedRoots = sessionRoots.get(conversationId) || []

  // 工具调用轮次上限：模型每轮可发起若干 tool_calls，整轮往复直到不再调用工具。
  // 之前上限仅 5，模型逐个读取多个文件或遇到失败重试时极易触顶并报「轮次过多」。
  // 提升到 24，并配合 file_read_batch（一次读多文件只耗 1 轮），常规业务任务不再触顶；
  // 最后一轮仍强制不带 tools，让模型基于已收集信息总结，而非把错误抛给用户。
  const MAX_ROUNDS = 24
  let conversation = [...messages]

  // 1.0.74：工具下载的图片消息按**引用**跟踪（conversation 只是本轮内存副本，不落库）。
  // 网关不接受「tool 结果后紧跟多模态 user 消息」时，需要整组移除再重试本轮；
  // 用 Set 存引用比给消息打 _transient 字段可靠 —— 字段经拷贝 / 序列化会丢。
  const mediaMsgs = new Set<any>()
  let mediaDropped = false
  const attachDir = join(app.getPath('userData'), 'attachments')

  // MCP（1.0.46）：进入轮次循环前，把「已勾选技能」绑定的服务连上（单飞、总时长有上限）。
  // 必须在这里做：tools 数组是每轮**同步**组装的，工具定义要先就绪。
  // 失败不阻断对话 —— 该服务本轮不下发工具，原因写进 debug-ai.log（并会进「诊断」）。
  try {
    const prep = await mcpPrepare(payload.enabledSkills || [], 20000)
    const mcpNames = mcpCachedToolNames(payload.enabledSkills || [])
    if (prep.failed.length) {
      aiLog(`[AI] mcp prepare failed: ${prep.failed.map(f => `${f.name}(${f.error || '未知原因'})`).join('; ')}`)
    }
    if (mcpNames.length) aiLog(`[AI] mcp tools: ${mcpNames.join(', ')}`)
  } catch (e: any) {
    aiLog('[AI] mcp prepare error: ' + (e?.message || e))
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    // 每轮开始先查一次是否已被停止：停止很可能落在上一轮的工具执行 / 两轮间隙里，
    // 那时没有在途 fetch，只有这里查一次才能真正中断（否则会一路跑到 24 轮）
    throwIfAborted(controller.signal)
    aiLog(`[AI] round ${round + 1}/${MAX_ROUNDS} mode=${mode} msgs=${conversation.length}`)
    const isLastRound = round === MAX_ROUNDS - 1
    const body: any = {
      model: payload.modelId,
      stream: true,
      messages: [
        {
          role: 'system',
          content:
            mcSkillSystemPrompt(mode, payload.lang === 'en' ? 'en' : 'zh', allowedRoots) +
            // 技能说明只在 build 模式注入（Skills 面板也只在 build 模式出现）
            skillsPromptBlock(mode === 'build' ? (payload.enabledSkills || []) : [], mode === 'build')
        },
        ...conversation.map(m => {
          if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content }
          // thinking 模式的思维链回传（1.0.56）：同供应商历史里存过 reasoning 就原样带回，
          // 换供应商则不带（别家的 OpenAI 兼容端点多半不认这个字段，会被判非法参数）。
          const keepReasoning = m.reasoning !== undefined
            && (!m.providerId || m.providerId === payload.providerId)
          if (m.tool_calls) {
            return {
              role: 'assistant',
              content: m.content || '',
              tool_calls: m.tool_calls,
              ...(keepReasoning ? { reasoning_content: m.reasoning } : {})
            }
          }
          // 历史里的用户消息若带附件，同样还原成 content 数组：图片继续可见、文本继续内联
          if (m.role === 'user' && m.attachments?.length) {
            return {
              role: 'user',
              content: buildUserContent({ content: m.content, attachments: m.attachments, inlineMarks: m.inlineMarks })
            }
          }
          if (m.role === 'assistant' && keepReasoning) {
            return { role: 'assistant', content: m.content, reasoning_content: m.reasoning }
          }
          return { role: m.role, content: m.content }
        })
      ]
    }
    // ask 模式返回空数组，不下发 tools——否则模型会去调用并不存在的工具。
    // 最后一轮强制不带 tools，让模型基于已收集的信息直接总结，而非再发起第 N+1 次工具调用。
    const tools = isLastRound ? [] : toolsForMode(mode, hasWorkspace, payload.enabledSkills)
    if (tools.length) body.tools = tools

    // 诊断日志（1.0.56）：thinking 模型报 400 时，第一件要能确认的事就是「历史里到底带没带
    // 思维链」。只记条数，不记内容、不记正文。
    const replayed = (body.messages as any[]).filter(m => m.reasoning_content !== undefined).length
    if (replayed) aiLog(`[AI] round ${round + 1}: history carries reasoning_content x${replayed}`)

    // 本次请求独立取消器：用户 stop + 60s 超时都能中断
    const fetchController = new AbortController()
    const onParentAbort = () => fetchController.abort()
    // ⚠️ abort 事件**一次性**：用户已经点过停止时父信号早已 aborted，此时 addEventListener
    // 再也不会触发 —— 必须显式同步一次，否则这一轮会一直跑到底（旧实现「狂点停止没反应」的成因之一）
    if (controller.signal.aborted) fetchController.abort()
    else controller.signal.addEventListener('abort', onParentAbort)
    // 超时要把 timedOut 打上标记，才能在前端区分「用户停止」与「请求超时」
    const fetchTimeout = setTimeout(() => {
      controller.timedOut = true
      fetchController.abort()
    }, 60000)

    let res: Response | null = null
    // 1.0.74：累积变量提到外层 try 之外 —— 网关不兼容图片消息时要能整体重试本轮，
    // 而 catch 里 continue 之后这些值会被重新填充，不能随 try 块一起销毁。
    let content = ''
    let reasoning = ''
    let sawReasoning = false
    let usage: any = null
    let toolCalls: any[] = []
    try {
      try {
        res = await net.fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: fetchController.signal,
        headers: {
          'Content-Type': 'application/json',
          // OpenCode（Go / Zen）要求每会话带稳定的 x-opencode-session 头，缺头 09/06 起会报错
          ...opencodeSessionHeaders(config.baseUrl, conversationId),
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        body: JSON.stringify(body)
      })
      controller.timedOut = false
    } finally {
      clearTimeout(fetchTimeout)
      // 这里**不再**摘掉父级监听：以前拿到响应头就 removeEventListener，于是
      // 「头已到、正文还在流」或「正在跑工具」时点停止，信号传不到 fetchController，
      // 这一轮照旧跑完。监听留到整轮结束（下一轮开头的 throwIfAborted 收口），
      // 每轮最多一个监听、会话结束后随 controller 一起回收，无泄漏风险。
    }

    if (!res || !res.ok || !res.body) {
      const errText = res ? await res.text().catch(() => '') : ''
      let msg = `HTTP ${res?.status}`
      try { msg = JSON.parse(errText)?.error?.message || msg } catch {}
      throw new Error(msg)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      // 流式阶段也要能停：父级监听已留在整轮上（推送 abort 给 fetchController），
      // 这里再兜一道 —— 上游 SSE 有时不会因为 abort 立刻让流报错
      throwIfAborted(controller.signal)
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const data = trimmed.slice(5).trim()
        if (data === '[DONE]') continue
        let json: any
        try { json = JSON.parse(data) } catch { continue }
        // 某些上游会把错误包在 SSE data 里返回
        if (json.error) {
          throw new Error(json.error.message || JSON.stringify(json.error))
        }
        const delta = json.choices?.[0]?.delta || {}
        // 思维链只在内部累积，不推给界面（没有「展开思考过程」的需求，多推一份就多一份噪音）。
        // 注意要判断 **是否出现过该字段**（含空串）而不是「非空」：上游对「没带回来」和
        // 「带回来但是空的」是两种判定，前者 400、后者放行 —— 这也是 opencode 那两个 PR 的修法。
        const rDelta = delta.reasoning_content ?? delta.reasoning
        if (typeof rDelta === 'string') {
          sawReasoning = true
          reasoning += rDelta
        }
        if (delta.content) {
          content += delta.content
          send({ type: 'delta', conversationId, messageId: assistantMessageId, content: delta.content })
        }
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0
            toolCalls[idx] = toolCalls[idx] || { id: tc.id || `call_${randomUUID()}`, type: 'function', function: { name: '', arguments: '' } }
            if (tc.id) toolCalls[idx].id = tc.id
            if (tc.function?.name) toolCalls[idx].function.name += tc.function.name
            if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments
          }
        }
        if (json.usage) usage = json.usage
      }
    }
    } catch (e: any) {
      // 1.0.74 决策 B 降级：部分网关不接受「tool 结果之后紧跟多模态 user 消息」。
      // 整组移除图片消息再重试本轮（round-- 不白耗一次工具轮次）；工具结果里的
      // localPath 仍在，工具链不中断，也不会假装看过图。只降一次，二次失败真抛。
      const aborted = e?.name === 'AbortError' || /aborted/i.test(String(e?.message || ''))
      if (!aborted && !mediaDropped && mediaMsgs.size
        && /tool|role|content|image|messages|400|invalid/i.test(String(e?.message || e))) {
        mediaDropped = true
        for (let i = conversation.length - 1; i >= 0; i--) {
          if (mediaMsgs.has(conversation[i])) conversation.splice(i, 1)
        }
        mediaMsgs.clear()
        // 明确告诉模型「图已撤回」，否则它会照着提示词里「图片已直接给你」假装看过图
        conversation.push({
          role: 'user',
          content: '【系统提示】当前模型网关不接受工具下载的图片消息，图片已从上下文移除。' +
            '请基于工具结果里的 localPath / textPreview 作答；确实需要看图时提示用户把图片拖进输入框，不要假装看过图。'
        })
        aiLog(`[AI] media downgrade: removed tool images after gateway error: ${String(e?.message || e).slice(0, 160)}`)
        round--
        continue
      }
      throw e
    }

    // 每轮都记一行思维链状态：下一轮是否回传、回传了多少字符，全靠这两行定位
    // （`passback=yes` 表示这轮的 reasoning_content 已随 assistant(tool_calls) 带回历史）。
    aiLog(sawReasoning
      ? `[AI] round ${round + 1}: reasoning=${reasoning.length} chars, passback=${toolCalls.length ? 'yes' : 'n/a(no tool_call)'}`
      : `[AI] round ${round + 1}: no reasoning_content in stream`)

    if (!toolCalls.length) {
      updateMessage(assistantMessageId, {
        content,
        // 思维链落库：同模型继续追问时（甚至切会话继续）仍能原样回传，不必再猜。
        ...(sawReasoning ? { reasoning } : {}),
        inputTokens: usage?.prompt_tokens,
        outputTokens: usage?.completion_tokens
      })
      return
    }

    // 已达轮次上限：不再执行工具，基于已生成内容收尾，避免把「轮次过多」错误抛给用户。
    if (isLastRound) {
      updateMessage(assistantMessageId, {
        content: content || '（已达到工具调用轮次上限，模型未能在限定步数内完成。请尝试将任务拆分、或先用 file_search / file_list 缩小范围后再读取。）',
        ...(sawReasoning ? { reasoning } : {}),
        inputTokens: usage?.prompt_tokens,
        outputTokens: usage?.completion_tokens
      })
      return
    }

    // 关键：把本轮思维链随 assistant(tool_calls) 轮一起放回历史。缺了它，下一轮请求必 400。
    // 只在「确实出现过该字段」时才带 —— 非 thinking 模型（OpenAI/多数 GLM 端点）不认这个字段，
    // 无脑加上反而可能被判成非法参数。存成 reasoning，由下面的 messages 映射统一转成
    // reasoning_content，避免同一件事两套字段名、后续又漏改一处。
    const assistantToolMessage: any = { role: 'assistant', content, tool_calls: toolCalls }
    if (sawReasoning) assistantToolMessage.reasoning = reasoning
    conversation.push(assistantToolMessage)
    const toolController = new AbortController()
    toolControllers.set(conversationId, toolController)
    try {
      // 1.0.74：本轮所有工具下载的图片，等全部 tool 消息 push 完再统一注入一条
      // 多模态 user 消息（OpenAI 要求 assistant(tool_calls) 之后必须紧接 tool 消息）。
      const pendingMedia: MediaImage[] = []
      const pendingMediaTools = new Set<string>()
      for (const call of toolCalls) {
        // 工具是逐个执行的：每个之前查一次，停止后不再启动下一个工具
        throwIfAborted(controller.signal)
        let parsed: any
        try {
          parsed = JSON.parse(call.function.arguments || '{}')
        } catch {
          // 1.0.69：以前这里静默吞成 {}，工具只能报「参数不能为空」之类，模型和日志都看不出
          // 是我们没解析成功。现在把原文片段记进日志，并把真实原因回给模型让它重新生成。
          const raw = String(call.function.arguments || '')
          aiLog(`[AI] tool ${call.function.name} arguments 不是合法 JSON（${raw.length} chars）：${raw.slice(0, 300)}`)
          const tip = {
            ok: false,
            error: `工具调用参数不是合法 JSON（收到 ${raw.length} 字符，解析失败）。` +
              `请把参数重新生成为完整、合法的 JSON 对象后再次调用；不要留空或截断。`
          }
          conversation.push(openAIToolResponse(call.id, tip))
          continue
        }
        // MCP 工具单独归类（1.0.46），卡片上与 物料 / 文件 区分
        const runType = isMcpTool(call.function.name)
          ? 'mcp'
          : call.function.name.startsWith('file_') || call.function.name === 'open_folder' ? 'file' : 'material'
        const runningRun = appendToolRun(assistantMessageId, {
          type: runType,
          toolName: call.function.name,
          input: parsed,
          status: 'running',
          summary: `正在调用 ${call.function.name}`
        })
        send({ type: 'tool-start', conversationId, messageId: assistantMessageId, run: runningRun })
        const startedAt = Date.now()
        aiLog(`[AI] tool ${call.function.name} start ${toolArgBrief(call.function.name, parsed)}`)
        const toolCtx: ToolContext = {
          signal: toolController.signal,
          allowedRoots,
          enabledSkills: payload.enabledSkills || [],
          requestRoot: (pp: string) => requestRoot(conversationId, pp),
          onRun: persistedRun => {
            // runMcQuery 会回调两次：开始时登记 running 态、结束时回传终态。
            // 首次回调不能落「完成」态，否则工具刚起跑 UI 就把转圈收掉了。
            if (persistedRun.status !== 'running') {
              completeToolRun(runningRun.id, {
                output: persistedRun.output,
                summary: persistedRun.summary,
                status: persistedRun.status,
                durationMs: persistedRun.durationMs
              })
              send({ type: 'tool-end', conversationId, messageId: assistantMessageId, run: { ...runningRun, ...persistedRun, id: runningRun.id } })
            }
            // 本调用方已在外部用 appendToolRun 建好 run，故回传既有 id 即可。
            return { id: runningRun.id }
          }
        }
        try {
          let result = await dispatchTool(call.function.name, parsed, toolCtx)
          // 1.0.74 #1 P1：参数类 / 网络类失败自动重试一次，不依赖模型自觉、不打扰用户。
          // 只重试 mc_query：其它工具的重试语义（写文件 / 发邮件 / 建单）各不相同，不能一刀切。
          if (isRetryableMcResult(result) && call.function.name === 'mc_query') {
            aiLog(`[AI] tool mc_query auto-retry code=${result.error_code}`)
            const retryInput = result.retryArgs || parsed
            result = await dispatchTool(call.function.name, retryInput, toolCtx)
            result = { ...result, retried: true }
          }
          // 1.0.74 #2 决策 B：必须在序列化 / 写调用日志**之前**摘掉 _images，
          // 否则本地路径列表会占掉工具结果预算，还会被写进 tool_card。
          const media = extractMedia(result)
          if (media.length) {
            pendingMedia.push(...media)
            pendingMediaTools.add(call.function.name)
          }
          conversation.push(openAIToolResponse(call.id, result))
          aiLog(`[AI] tool ${call.function.name} end ${Date.now() - startedAt}ms ${toolResultBrief(result)}`)
        } catch (e: any) {
          if (e.name === 'AbortError' || /aborted/i.test(e.message)) {
            aiLog(`[AI] tool ${call.function.name} aborted ${Date.now() - startedAt}ms`)
            throw e
          }
          aiLog(`[AI] tool ${call.function.name} FAILED ${Date.now() - startedAt}ms: ${String(e?.message || e).slice(0, 200)}`)
          conversation.push(openAIToolResponse(call.id, { error: e.message }))
        }
      }
      // mediaDropped 之后不再注入，否则同一网关错误会反复触发
      if (!mediaDropped && pendingMedia.length) {
        const im = buildToolMediaMessage(pendingMedia, [...pendingMediaTools].join(', ') || 'tool', attachDir)
        if (im) {
          conversation.push(im)
          mediaMsgs.add(im)
          aiLog(`[AI] injected ${pendingMedia.length} tool image(s) as multimodal user message`)
        }
      }
    } finally {
      toolControllers.delete(conversationId)
    }
    send({ type: 'delta', conversationId, messageId: assistantMessageId, content: '\n\n' })
  }
}

export async function sendMessage(payload: AISendPayload): Promise<void> {
  if (!payload.content.trim()) throw new Error('消息不能为空')
  const provider = getProvider(payload.providerId)
  if (!provider.apiKey && payload.providerId !== 'ollama') throw new Error('请先配置 API Key')

  // AI 配置是全局的：记住本次使用的服务商 / 模型，下次打开 app 直接回来
  savePreferences({ lastProviderId: payload.providerId, lastModelId: payload.modelId })

  let conversationId = payload.conversationId
  if (!conversationId) {
    const title = payload.content.slice(0, 30).replace(/\s+/g, ' ') || '新对话'
    const conv = createConversation(payload.providerId, payload.modelId, title)
    conversationId = conv.id
    send({ type: 'conversation-created', conversationId, message: conv.id })
  }
  const existing = getConversation(conversationId)
  // 用 UI 选择的工作区 / 额外目录初始化本会话白名单（运行时 open_folder 可再追加）
  sessionRoots.set(conversationId, mergeRoots(sessionRoots.get(conversationId) || [], payload))
  // 1.0.71：粘贴的图片只有 dataUrl、没有本机路径，工单 / 评论的 attachments 就无从填起。
  // 先把附件落盘并把 path 写回附件对象（随历史持久化），再决定要不要回退用上一轮的附件：
  // 本轮有附件 → 用本轮；本轮没附件但用户只说「确认」→ 复用上一轮（1 小时内）。
  const prevSaved = recallAttachments(conversationId)
  const savedNow = persistAttachments(payload.attachments)
  if (savedNow.length) rememberAttachments(conversationId, savedNow)
  const prevAttachNote = savedNow.length ? '' : previousAttachNote(prevSaved, payload.content)
  appendMessage({
    conversationId,
    role: 'user',
    content: payload.content,
    attachments: payload.attachments,
    inlineMarks: payload.inlineMarks
  })
  const assistant = appendMessage({
    conversationId,
    role: 'assistant',
    content: '',
    providerId: payload.providerId,
    modelId: payload.modelId
  })
  const controller = createAbortController(conversationId)
  activeMessageIds.set(assistant.id, controller)
  if (payload.requestId) requestToConversation.set(payload.requestId, conversationId)
  // 竞态兜底：用户在请求注册前就点了停止
  if (payload.requestId && pendingStops.has(payload.requestId)) {
    pendingStops.delete(payload.requestId)
    controller.abort()
  }
  send({ type: 'message-created', conversationId, messageId: assistant.id, message: assistant.id })

  try {
    const messages = existing.messages
    if (provider.config.protocol === 'openai-compatible') {
      await streamOpenAICompatible({
        payload, conversationId,
        messages: [...messages, { role: 'user', content: buildUserContent({ ...payload, prevAttachNote }) }],
        assistantMessageId: assistant.id,
        controller
      })
    } else {
      throw new Error('Anthropic adapter 将在后续版本启用，请先选择 OpenAI-compatible Provider')
    }
    send({ type: 'done', conversationId, messageId: assistant.id })
  } catch (e: any) {
    if (e.name === 'AbortError') {
      const reason: 'stopped' | 'timeout' = controller.timedOut ? 'timeout' : 'stopped'
      aiLog(`[AI] aborted conv=${conversationId} reason=${reason}`)
      send({ type: 'done', conversationId, messageId: assistant.id, reason })
      return
    }
    // thinking 模型的思维链要求（1.0.56）：本版已改为「逐轮回传 + 落库」，新会话不会再触发；
    // 但旧版本建的老会话里确实可能留下「缺 reasoning 的轮次」，那种历史重发只会一直 400。
    // 这时给一句能操作的指引，而不是把上游英文原文丢给用户。
    const errMsg = String(e?.message || e)
    if (/reasoning_content/i.test(errMsg)) {
      aiLog('[AI] thinking-mode reasoning missing: ' + errMsg)
      send({
        type: 'error',
        conversationId,
        messageId: assistant.id,
        message: '当前模型是 thinking 模式（如 DeepSeek V4.1 Flash），这条会话的历史里缺少思维链，继续追问会一直失败。'
          + '请点「新对话」重开一个会话再问一次（本版已修复该问题，新会话不会再出现）。'
      })
      return
    }
    send({ type: 'error', conversationId, messageId: assistant.id, message: errMsg })
  } finally {
    // 记录 AI 回复的完成时间（含停止/出错），让会话时间戳反映「回复完成」而非「请求发起」。
    try { updateMessage(assistant.id, { createdAt: Date.now() }) } catch { /* 落库失败不影响本次回复 */ }
    controllers.delete(conversationId)
    toolControllers.delete(conversationId)
    activeMessageIds.delete(assistant.id)
    if (payload.requestId) {
      requestToConversation.delete(payload.requestId)
      pendingStops.delete(payload.requestId)
    }
  }
}
