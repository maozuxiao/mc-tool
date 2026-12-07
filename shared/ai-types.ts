export type AIProtocol = 'openai-compatible' | 'anthropic'

export interface AIProviderPreset {
  id: string
  name: string
  protocol: AIProtocol
  baseUrl: string
  defaultModel: string
  suggestedModels: string[]
}

export interface AIProviderConfig {
  id: string
  // 展示名（下拉框、设置面板标题用）。每条 config 都由 PROVIDER_PRESETS 派生，故必带。
  // 之前此类型缺 name，而 ChatPanel 直接读 provider.name，导致类型与实现不同步。
  name: string
  baseUrl: string
  defaultModel: string
  // 接口协议。内置预设与自定义供应商都带，chatService / providerApi 据此选择调用方式。
  // 当前仅 openai-compatible 已实现，anthropic 先占字段、后续再实现，避免本次过度膨胀。
  protocol: AIProtocol
  // 自定义供应商标记：true 表示用户新增（可删除）；内置预设为 false / 缺省。
  isCustom?: boolean
  hasApiKey: boolean
  enabled: boolean
  // 自定义供应商才有的推荐模型（内置供应商建议模型来自 preset，不在此字段）
  suggestedModels?: string[]
}

/** 调用方选择的协议标签展示用 */
export const AI_PROTOCOL_LABELS: Record<AIProtocol, string> = {
  'openai-compatible': 'OpenAI 兼容',
  anthropic: 'Anthropic'
}

/** 新增自定义供应商入参 */
export interface AddCustomProviderInput {
  name: string
  protocol: AIProtocol
  baseUrl: string
  defaultModel: string
  apiKey?: string
}

/** 重置返回值：返回重置后的配置，便于渲染层直接回写 */
export interface ResetProviderResult {
  config: AIProviderConfig
}

export interface AIModelInfo {
  id: string
  name: string
  contextLength?: number
  maxOutputTokens?: number
}

export interface AIConversation {
  id: string
  title: string
  providerId: string
  modelId: string
  createdAt: number
  updatedAt: number
  /**
   * 本会话启用的技能键（`来源:id`），1.0.46 起**按会话持久化**。
   *
   * 为什么存这里：勾选一直是「按会话独立」的（新会话从零开始，见 skillRegistry 注释），
   * 但此前只存在渲染层内存里 —— **进程重启后全部清空**，而会话历史还在。用户在同一条会话里
   * 继续提问时会突然被回「该技能未启用，请去 Skills 勾选」，而界面上看不出勾选已经没了。
   * 存进会话记录既不破坏「按会话独立」，又能做到「重启 / 切回旧会话恢复原样」。
   */
  enabledSkills?: string[]
  /**
   * 本会话上次使用的模式（ask / mc / build），1.0.51 起**按会话持久化**。
   *
   * 此前 mode 是纯渲染层 `useState('mc')`，**从不落盘**（代码里写着「刻意不做持久化：
   * Build 是高风险模式，每次启动都回到 mc」）。但这个顾虑在「按会话恢复」的语义下并不成立：
   * 恢复只发生在**用户主动打开该会话时**，不会变成「一启动就是 Build」。
   *
   * 不修的实际后果（用户反馈「重启后打开历史对话，模式变回物料」）：同一个会话里
   * 技能勾选会恢复、模式却不恢复 —— 两边行为不一致。用户看到的是「明明选了 Build 和技能，
   * 重启后工具栏却显示物料」，而下轮提问就因为模式不对下发不了文件工具，白跑一轮。
   */
  mode?: AIAgentMode
}

/**
 * 内联附件在正文里的位置（落在第几个字符之后）。
 *
 * 用户把附件放在某句话中间时（「按 README.md 的说明改一下这里：…」），
 * 只把附件当独立列表发给模型是看不出指向关系的。这份位置信息两边都用：
 *  - 渲染层：消息气泡按原位把 chip 摆回文字中间；
 *  - 主进程：把 `【附件：名字】` 标记插到同一个位置再发给模型。
 */
export interface AIInlineMark {
  at: number
  id: string
  name: string
}

export type AIMessageRole = 'user' | 'assistant' | 'tool'

export interface AIToolRun {
  id: string
  /** 工具类别，用于 UI 区分渲染：material（MC 物料）/ file（本地文件）等 */
  type?: string
  toolName: string
  input: unknown
  output?: unknown
  summary?: string
  status: 'running' | 'done' | 'error'
  durationMs?: number
}

export interface AIMessage {
  id: string
  conversationId: string
  role: AIMessageRole
  content: string
  reasoning?: string
  toolRuns?: AIToolRun[]
  /** 随消息发出的附件（1.0.43）：历史里保留下 payload，便于后续追问仍能引用 */
  attachments?: AIAttachment[]
  /** 附件在正文里的原始位置（2026-10-30）：气泡回显时把 chip 摆回文字中间 */
  inlineMarks?: AIInlineMark[]
  providerId?: string
  modelId?: string
  inputTokens?: number
  outputTokens?: number
  createdAt: number
}

/**
 * 随消息发出的附件（1.0.43）。
 *
 * 三类处理方式不同：
 * - image：内联成 dataUrl，作为视觉消息发给模型（要求所选模型支持图片）；
 * - text ：读成文本内联进用户消息（限大小，超出会被截断）；
 * - file ：只带本机路径，交给模型用 file_read 工具读取（仅 Build 模式可用）。
 */
export interface AIAttachment {
  id: string
  name: string
  kind: 'image' | 'text' | 'file'
  mime?: string
  /** 原始字节数 */
  size?: number
  /** kind=image：data:image/...;base64,... */
  dataUrl?: string
  /** kind=text：文件文本内容（可能被截断） */
  text?: string
  /**
   * 本机绝对路径。
   * kind=file 时由渲染层给出；kind=image 时由主进程落盘补齐（1.0.71）——
   * 粘贴的截图只有 dataUrl，落盘后才能作为工单 / 评论附件传给工具。
   */
  path?: string
  /** 文本附件是否被截断（UI 提示用） */
  truncated?: boolean
}

/**
 * 技能（内置 + 导入），供 Skills 面板展示与勾选。
 *
 * 注意：**启用状态不在这里** —— 技能是**按会话独立**选择的（1.0.43 调整：早先是全局持久化，
 * 结果新会话会继承上一个会话的勾选），选择存在渲染层当前会话的内存状态里，
 * 下发时通过 `enabledSkills` 随消息带给主进程。
 */
export interface AISkillInfo {
  id: string
  name: string
  description: string
  source: 'builtin' | 'user'
  /** 技能目录（内置在 resources/skills，导入在 userData/skills） */
  dir: string
  /** 该技能的 SKILL.md 提到 MCP 工具（如 chat_* / mcp_auth_*），需要登记 MCP 服务才能用（1.0.46） */
  needsMcp?: boolean
  /** 是否已有登记并绑定到该技能的 MCP 服务 */
  mcpBound?: boolean
}

/**
 * 技能的唯一键 = `来源:id`。
 *
 * 内置技能与导入技能**可能同名**（例如用户把内置的 `wjxt-file-download` 又导入了一份），
 * 两者在面板里要各自成行、勾选状态互相独立，因此凡是「按技能标识」的地方
 * （勾选、注入提示词、下发工具）都用这个键，而不是裸 id。
 */
export function skillKey(s: Pick<AISkillInfo, 'source' | 'id'>): string {
  return `${s.source}:${s.id}`
}

/** 从技能键里取回裸 id（兼容直接传裸 id 的旧调用） */
export function bareSkillId(key: string): string {
  const k = String(key || '')
  const i = k.indexOf(':')
  return (i >= 0 ? k.slice(i + 1) : k).trim()
}

/**
 * 已授权目录（白名单）。alias 为空字符串表示主工作区（裸相对路径）；
 * 其余为额外目录的别名，模型用「别名/路径」引用。
 */
export interface AIExtraRoot {
  alias: string
  path: string
}

/**
 * 运行模式。决定下发哪些工具、用哪套系统提示语。
 * - ask：纯对话，不下发任何工具（模型不会去调不存在的工具而编造结果）
 * - mc：只下发 mc_query，查 OA 物料数据
 * - build：下发文件读写与命令工具，所有操作限制在 workspaceRoot 内
 */
export type AIAgentMode = 'ask' | 'mc' | 'build'

/**
 * 文件写入权限等级（用户级全局偏好，独立于会话 mode）。
 * - default：覆盖已有文件每次都弹写入确认（出厂默认）
 * - auto：已授权目录内自动放行覆盖写入，仅高风险操作确认
 * - full：跳过逐次确认与工作区授权，仍受 rootGuard 硬保护目录约束
 */
export type FileWriteLevel = 'default' | 'auto' | 'full'

export interface AISendPayload {
  conversationId?: string
  // 渲染层为每次发送生成的 id。新会话在服务端落地前 conversationId 还是空的，
  // 用 requestId 才能立刻定位到这次请求并取消（否则「停止」点不动）。
  requestId?: string
  providerId: string
  modelId: string
  content: string
  mode?: AIAgentMode
  /**
   * @deprecated 由 mode 取代。仅当 mode 缺失时用于推导（兼容旧渲染层/已排队请求），
   * 渲染层不必再传。
   */
  useMcSkill?: boolean
  // Build 模式的工作区根目录：文件与命令操作都被限制在其中。
  // 由渲染层在用户选目录后传入，未选择时 Build 模式仍可用（模型可用 open_folder 打开目录）。
  workspaceRoot?: string
  // 会话级「额外可访问目录」白名单（工作区之外），由 UI 添加、跨启动持久化。
  // 模型用 alias 前缀引用其中的文件，如 shared/report.xlsx。
  extraRoots?: AIExtraRoot[]
  // 应用界面语言（zh / en），仅作为「提问语言无法判断时」的兜底
  lang?: string
  // 随消息发出的附件（图片 / 文本 / 其他文件），见 AIAttachment
  attachments?: AIAttachment[]
  // 附件在提问正文里的位置：主进程据此把「【附件：名字】」插到同一位置再发给模型
  inlineMarks?: AIInlineMark[]
  // 本会话启用的技能 id（内置 + 导入）。build 模式下会把它们的 SKILL.md 注入系统提示，
  // 并按其声明下发对应工具（如鸿翼文件查询）。
  enabledSkills?: string[]
}

/** 由 mode / 旧字段推导出实际模式，保证新旧渲染层都能正确工作 */
export function resolveMode(payload: Pick<AISendPayload, 'mode' | 'useMcSkill'>): AIAgentMode {
  if (payload.mode === 'ask' || payload.mode === 'mc' || payload.mode === 'build') return payload.mode
  return payload.useMcSkill ? 'mc' : 'ask'
}

/** 用户存储的自定义提示词（快捷调用） */
export interface SavedPrompt {
  id: string
  title: string
  text: string
  createdAt: number
}

export const AI_IPC = {
  GET_PROVIDERS: 'ai:get-providers',
  // 新增 / 删除 / 重置自定义供应商：自定义供应商存于 ai-providers.json 的 __custom 数组
  ADD_CUSTOM_PROVIDER: 'ai:add-custom-provider',
  DELETE_CUSTOM_PROVIDER: 'ai:delete-custom-provider',
  RESET_PROVIDER: 'ai:reset-provider',
  SAVE_PROVIDER: 'ai:save-provider',
  /** 1.0.75：AI 助手面板切换服务商/模型时同步当前选择（供物料查询页翻译等读取） */
  SET_CURRENT_SELECTION: 'ai:set-current-selection',
  /** 用户级文件写入权限等级（default / auto / full） */
  SET_WRITE_LEVEL: 'ai:set-write-level',
  LIST_MODELS: 'ai:list-models',
  TEST_PROVIDER: 'ai:test-provider',
  LIST_CONVERSATIONS: 'ai:list-conversations',
  GET_CONVERSATION: 'ai:get-conversation',
  RENAME_CONVERSATION: 'ai:rename-conversation',
  DELETE_CONVERSATION: 'ai:delete-conversation',
  // 记住某会话启用的技能（1.0.46）：勾选按会话独立，但要跨重启/切回保留
  SET_CONV_SKILLS: 'ai:set-conv-skills',
  /** 记录会话上次使用的模式（1.0.51，按会话持久化，与 SET_CONV_SKILLS 同构） */
  SET_CONV_MODE: 'ai:set-conv-mode',
  SEND_MESSAGE: 'ai:send-message',
  STOP_MESSAGE: 'ai:stop-message',
  // Build 模式的工作区根目录：由主进程弹系统目录选择框，避免渲染层直接操作 fs
  SELECT_WORKSPACE: 'ai:select-workspace',
  CLEAR_WORKSPACE: 'ai:clear-workspace',
  // 额外可访问目录（工作区之外）白名单：由主进程弹系统目录框选择，持久化到偏好
  ADD_EXTRA_ROOT: 'ai:add-extra-root',
  REMOVE_EXTRA_ROOT: 'ai:remove-extra-root',
  // 用户自定义提示词（快捷调用）：列表 / 保存 / 删除，持久化到 userData
  LIST_PROMPTS: 'ai:list-prompts',
  SAVE_PROMPT: 'ai:save-prompt',
  UPDATE_PROMPT: 'ai:update-prompt',
  DELETE_PROMPT: 'ai:delete-prompt',
  // 技能（1.0.43）：列表 / 导入（zip 或文件夹）/ 删除
  // 注：没有「启用停用」通道 —— 勾选是按会话存在渲染层的（见 AISkillInfo 注释）
  SKILLS_LIST: 'ai:skills-list',
  SKILL_IMPORT: 'ai:skill-import',
  SKILL_REMOVE: 'ai:skill-remove',
  // 增强提示词：用当前供应商把草稿改写成更明确的提示词（一次性请求，不落历史）
  OPTIMIZE_PROMPT: 'ai:optimize-prompt',
  // 物料描述批量翻译（1.0.54，「翻译物料描述」按钮）：用当前供应商把一批中文描述译成英文，
  // 一次性请求、不落历史（与 OPTIMIZE_PROMPT 同构）
  TRANSLATE_DESCS: 'ai:translate-descs',
  // 中断一次进行中的翻译（按 taskId）：让在途的 HTTP 请求立刻失败，
  // 而不是等当前批次跑完才停（用户点了「取消」要马上见效）
  TRANSLATE_CANCEL: 'ai:translate-cancel',
  // MCP 服务（1.0.46）：登记 stdio 服务 → 自动拉起 → 工具下发给模型 → tools/call 转发
  MCP_LIST: 'ai:mcp-list',
  MCP_SAVE: 'ai:mcp-save',
  MCP_DELETE: 'ai:mcp-delete',
  MCP_SET_ENABLED: 'ai:mcp-set-enabled',
  MCP_IMPORT_JSON: 'ai:mcp-import-json',
  MCP_TEST: 'ai:mcp-test',
  MCP_DISCONNECT: 'ai:mcp-disconnect',
  MCP_STATUS: 'ai:mcp-status',
  MCP_PREPARE: 'ai:mcp-prepare',
  MCP_PREPARE_CANCEL: 'ai:mcp-prepare-cancel',
  MCP_OPEN_LOG: 'ai:mcp-open-log',
  MCP_SELECT_DIR: 'ai:mcp-select-dir',
  // 生成本机运行配置（技能包里写死别人本机路径 / 带他人 Cookie 时的自救入口）
  MCP_GEN_CONFIG: 'ai:mcp-gen-config',
  // MCP 状态 / 安装进度事件（主进程 → 渲染层，独立于 ai:event，避免混入消息流）
  MCP_EVENT: 'ai:mcp-event',
  EVENT: 'ai:event'
} as const

// ── MCP 服务（1.0.46）────────────────────────────────────────────────────────────

/** 一个已登记的 stdio MCP 服务 */
/**
 * IAM 会话判定结果（1.0.51）：`true` 已登录 / `false` 明确失效 / `null` **无法判定**。
 *
 * 为什么要三态：主进程的 IAM 探针过去只有boolean，而它的判据依赖 IAM 的响应形态。
 * 2026-10-10 实测 IAM 对同一端点改返回 `200 +无 Location`（此前是 `302 + Location`），
 * 于是 `location` 为空 → 判定恒为 false—— 同一时刻 `probeOaSession` 却报 `ok=true`，
 * **探针与事实矛盾**。二值模型里「判不出来」只能被塞进 false，进而让所有依赖它的
 * gating（鸿翼 SSO 登录入口、启动自检诊断）把能用的路径当成失效。
 *
 * 定在共享类型里：主进程（index.ts 产出）与技能侧（wjxtSkill.ts 消费）都要用，
 * 放index.ts 会造成 wjxtSkill → index 的循环依赖。
 */
export type IamAlive = boolean | null

export interface McpServerConfig {
  id: string
  /** 展示名（也是日志文件名的一部分） */
  name: string
  /** 绑定的技能键（来源:id）。空字符串 = 不绑定（仅手动「测试连接」用，不随技能下发） */
  skillKey: string
  transport: 'stdio'
  /** 启动命令。填 `node` 时由主进程解析真实 node（自举的 Node 22 或 Electron 伪装） */
  command: string
  args: string[]
  /** 敏感值以 enc: / plain: 前缀存储（沿用 providerStore 的约定），读取时解密 */
  env: Record<string, string>
  /** 服务工作目录（MCP 的相对配置路径都基于它解析） */
  cwd: string
  enabled: boolean
  /** 可选：覆盖默认安装参数（默认 ['install','--no-audit','--no-fund']） */
  installArgs?: string[]
  /** 可选：单次 tools/call 超时（毫秒），默认 60000 */
  timeoutMs?: number
  createdAt?: number
}

export type McpState = 'stopped' | 'connecting' | 'connected' | 'failed'

export interface McpStatus {
  id: string
  name: string
  skillKey: string
  enabled: boolean
  state: McpState
  toolCount: number
  /** 暴露给模型的工具名（已处理重名加前缀） */
  tools?: string[]
  /** 失败原因（含「疑似缺少依赖」判定） */
  error?: string
  /** 工作目录有 package.json 但没有 node_modules → 提示一键准备 */
  needsInstall?: boolean
}

/** 粘贴 JSON 导入的结果 */
export interface McpImportResult {
  ok: boolean
  message?: string
  imported?: number
  servers?: McpServerConfig[]
}

/** MCP 事件（主进程 → 渲染层） */
export type McpEvent =
  | { type: 'status'; id: string; status: McpStatus }
  | { type: 'install-log'; id: string; line: string }
  | { type: 'install-done'; id: string; ok: boolean; error?: string }
