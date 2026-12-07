import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { AI_IPC } from '@shared/ai-types'
import { IPC } from '@shared/types'
import type { HolidayPlan } from '@shared/types'

// 当前界面语言，随 setUiLang 更新，供原生弹窗（dialog:message/confirm）自动带上，
// 确保按钮与标题跟随界面语言，无需每个调用点手动传 lang。
let currentLang: 'zh' | 'en' = 'zh'

/**
 * 订阅主进程事件并返回「取消订阅」函数。
 *
 * 1.0.42 性能优化：原先这些 on* 直接 `return ipcRenderer.on(...)`，返回的是 IpcRenderer
 * 对象（不可调用）—— 渲染层既无法清理监听，也不能把它当 cleanup 用；React StrictMode 下
 * effect 会「挂载→卸载→再挂载」，没有 cleanup 就会注册两份监听，同一条事件被处理两次
 * （登录态、更新进度都会重复触发）。统一收敛成返回 disposer。
 *
 * 1.0.50 再修一层（`MaxListenersExceededWarning: 11 mc-download-progress listeners`）：
 * 即便每个调用点都正确cleanup，**IpcRenderer 上的 listener 数仍会单调增长** ——
 * `mc-download-progress` 在列表页与 AI 面板各有一处订阅，而这两个面板都会随视图切换反复挂载，
 * 一旦某次挂载的 cleanup 没配平（dev 下 HMR / StrictMode 叠加），listener 就只增不减，
 * 于是：① Node 打警告；② 每条进度事件被 N 个已废弃的回调重复处理（纯浪费 CPU）。
 *
 * 改成「**每个 channel 在 IpcRenderer 上永远只有 1 个真实 listener**，内部用订阅者集合分发」。
 * 这样注册多少次对外都只占1 个槽位，最后一个订阅者退订时才真正摘掉 listener。
 */
const channelSubs = new Map<string, { listener: (...args: any[]) => void; subs: Set<(...args: any[]) => void> }>()

function subscribe(channel: string, cb: (...args: any[]) => void): () => void {
  let entry = channelSubs.get(channel)
  if (!entry) {
    const subs = new Set<(...args: any[]) => void>()
    const listener = (_e: unknown, ...args: any[]) => {
      // 复制一份再遍历：回调里可能会退订自己（setState 触发卸载），直接遍历会跳元素
      for (const fn of Array.from(subs)) {
        try { fn(...args) } catch (err) { console.error('[preload] listener error', err) }
      }
    }
    ipcRenderer.on(channel, listener)
    entry = { listener, subs }
    channelSubs.set(channel, entry)
  }
  entry.subs.add(cb)
  let done = false
  return () => {
    if (done) return
    done = true
    const cur = channelSubs.get(channel)
    if (!cur) return
    cur.subs.delete(cb)
    if (cur.subs.size === 0) {
      ipcRenderer.removeListener(channel, cur.listener)
      channelSubs.delete(channel)
    }
  }
}

const mcApi = {
  openOALogin: () => ipcRenderer.invoke(IPC.OA_NAVIGATE),
  reloadLogin: () => ipcRenderer.invoke(IPC.OA_RELOAD),
  getLoginUrl: (): Promise<string> => ipcRenderer.invoke(IPC.OA_GET_LOGIN_URL),
  clearLogin: () => ipcRenderer.invoke(IPC.COOKIE_CLEAR),
  onLoginChecked: (cb: (s: { loggedIn: boolean }) => void) => subscribe(IPC.OA_CHECK_LOGGED, cb),
  onLoginReady: (cb: (s: { loggedIn: boolean }) => void) => subscribe(IPC.OA_LOGIN_READY, cb),
  onLoginState: (cb: (s: { state: string }) => void) => subscribe(IPC.OA_LOGIN_STATE, cb),
  onLoginLanding: (cb: () => void) => subscribe(IPC.OA_LOGIN_LANDING, cb),
  // 1.0.75：扫码 / 账密登录成功后主进程主动通知，渲染层提示「登录态已恢复」，
  // 不用用户自己去点「登录态自检」（同步有几秒延迟，之前容易被误看成 ❌）。
  onWjxtSessionRestored: (cb: () => void) => subscribe(IPC.WJXT_SESSION_RESTORED, cb),
  // 1.0.75：主进程来的通用提示（如「已登录，无需重复扫码」），不再静默无反馈
  onMcNotice: (cb: (message: string) => void) => subscribe(IPC.MC_NOTICE, cb),
  // 1.0.75：AI 写已有文件前，主进程把确认内容交给渲染层的暖米色 Modal；
  // 用户点完用 send 回传，主进程按 id 唤起等待中的工具调用。
  onWriteConfirm: (cb: (payload: any) => void) => subscribe(IPC.WRITE_CONFIRM, cb),
  replyWriteConfirm: (id: string, ok: boolean): void =>
    ipcRenderer.send(IPC.WRITE_CONFIRM_REPLY, { id, ok }),

  fetchOA: (url: string): Promise<any> => ipcRenderer.invoke(IPC.OA_FETCH, url),
  // id 可选：带上它就订阅得到这次下载的进度（见 onDownloadProgress），用于链接上显示百分比
  downloadFile: (payload: { url: string; filename?: string; id?: string }): Promise<any> =>
    ipcRenderer.invoke(IPC.OA_FILE_DOWNLOAD, payload),
  // 流式下载进度：主进程边下边写，这里按块收到 { id, received, total }；结束/失败另有 done / error
  onDownloadProgress: (cb: (p: { id: string; received?: number; total?: number; done?: boolean; size?: number; error?: string }) => void) =>
    subscribe('mc-download-progress', cb),
  refreshOaSession: (): Promise<any> => ipcRenderer.invoke(IPC.OA_REFRESH_SESSION),
  startQrLogin: (forceQr?: boolean): Promise<any> => ipcRenderer.invoke(IPC.OA_QR_LOGIN_START, { forceQr: !!forceQr }),
  pollQrLogin: (payload: { qrToken: string; authChainCode: string; lck: string; entityId?: string }): Promise<any> =>
    ipcRenderer.invoke(IPC.OA_QR_LOGIN_POLL, payload),
  // 渲染层每次（重新）挂载报到一次。主进程用它复位 loginViewShown ——
  // 否则 dev 下 HMR 整页重载后，主进程仍认为「登录层已展示」，后续所有
  // requestLoginView 都被 skip，新实例的登录层状态与主进程彻底错位。
  rendererReady: (): Promise<boolean> => ipcRenderer.invoke(IPC.OA_RENDERER_READY),

  logError: (msg: string) => ipcRenderer.send(IPC.LOG_ERROR, msg),

  checkForUpdates: () => ipcRenderer.invoke(IPC.CHECK_UPDATE),
  startDownload: () => ipcRenderer.invoke(IPC.START_DOWNLOAD),
  onUpdateAvailable: (cb: (p: any) => void) => subscribe('update-available', cb),
  onUpdateDownloaded: (cb: (p: any) => void) => subscribe('update-downloaded', cb),
  onUpdateProgress: (cb: (p: { percent: number; transferred: number; total: number }) => void) =>
    subscribe('update-progress', cb),
  onUpdateNotAvailable: (cb: (p: any) => void) => subscribe('update-not-available', cb),
  onUpdateError: (cb: (p: any) => void) => subscribe('update-error', cb),
  installUpdate: () => ipcRenderer.invoke(IPC.INSTALL_UPDATE),
  // 托盘右键菜单「检查更新」：通知渲染层复用已有的 checkUpdate() 流程（含完整 UI 反馈）
  onTrayCheckUpdate: (cb: () => void) => subscribe('tray:check-update', cb),

  saveCsv: (content: string, defaultName: string) =>
    ipcRenderer.invoke('dialog:saveCsv', content, defaultName),

  // 提示框一律走主进程 dialog.showMessageBox，不要用 window.alert / window.confirm。
  // 那两个是同步阻塞渲染进程的：弹窗一旦被主窗口挡住或用户没注意到，
  // 整个界面就会表现为「全局无法输入」，只能重启应用才恢复。
  showMessage: (opts: {
    message: string
    title?: string
    type?: 'none' | 'info' | 'error' | 'warning' | 'question'
    // 显式指定弹窗语言（优先于 currentLang）：调用方直接把界面语言带上，杜绝同步竞态
    lang?: 'zh' | 'en'
  }): Promise<void> => ipcRenderer.invoke('dialog:message', { ...opts, lang: opts.lang ?? currentLang }),
  showConfirm: (opts: { message: string; title?: string; lang?: 'zh' | 'en' }): Promise<boolean> =>
    ipcRenderer.invoke('dialog:confirm', { ...opts, lang: opts.lang ?? currentLang }),
  // 同步当前界面语言给主进程：dialog.showMessageBox 的按钮（确定/OK、取消/Cancel）
  // 与默认标题随语言切换（原生弹窗不会自己跟随应用内语言设置）
  setUiLang: (lang: 'zh' | 'en'): void => { currentLang = lang === 'en' ? 'en' : 'zh'; ipcRenderer.send('dialog:setLang', lang) },

  // 托盘 / 偏好设置（设置面板：最小化到托盘、关闭按钮行为、开机自启；持久化在主进程 app-prefs.json）
  getAppPrefs: (): Promise<{ minimizeToTray: boolean; closeToTray: boolean; autoLaunch: boolean; theme?: string }> =>
    ipcRenderer.invoke('app:getPrefs'),
  // 1.0.75：主题持久化到 userData/app-prefs.json（更新版本/跨 origin 都不丢）
  setThemePref: (id: string): void => ipcRenderer.send('app:setTheme', id),
  setSetting: (key: 'minimizeToTray' | 'closeToTray' | 'autoLaunch', v: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('app:setSetting', key, v),
  // 托盘右键菜单「物料查询 / AI 助手」→ 渲染层切换视图
  onTraySwitchView: (cb: (v: 'query' | 'ai') => void) => subscribe('tray:switch-view', cb),

  // 中国法定节假日安排：主进程联网拉取 + 落盘缓存（见 src/main/holidaySync.ts）。
  // 拿不到时返回 null，渲染层回退 @shared/holidays 的内置兜底表。
  getHolidays: (year: number): Promise<HolidayPlan | null> => ipcRenderer.invoke(IPC.HOLIDAY_GET, year),

  appVersion: (): string => ipcRenderer.sendSync(IPC.APP_VERSION),

  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('mc-open-external', url),

  /**
   * 取拖拽/粘贴进来的 File 的本机绝对路径（1.0.43，附件用）。
   * Electron 32+ 移除了 File.path，官方推荐用 webUtils.getPathForFile；
   * 取不到时返回空串，调用方按「不支持的附件」处理。
   */
  getPathForFile: (file: File): string => {
    try { return webUtils.getPathForFile(file) } catch { return '' }
  },
  // 应用内打开内网地址（新窗口共用登录 partition，因此免登录）。
  // 不传 url = OA 工作台首页；传 url = 在应用内窗口打开该 streamax 内网地址（外部地址会退回系统浏览器）。
  // 系统浏览器不共享本应用登录态，所以内网链接一律走这里，绝不能交给 openExternal。
  openOaWindow: (url?: string): Promise<boolean> => ipcRenderer.invoke('mc-open-oa-window', url),
  // 鸿翼文件系统：按 fileGuid 弹「另存为」下载**原始文件**（AI 回复里的「下载」链接走这里）。
  // 与「预览」分开：预览用 openOaWindow 在应用内窗口看站点预览页，不触发下载。
  wjxtDownload: (payload: { fileGuid: string; name?: string; id?: string }): Promise<any> =>
    ipcRenderer.invoke('mc-wjxt-download', payload),
  // 打开「登录文件系统（账号密码）」窗口（H5 登录页）：会话缺失/失效时的登录方式之一，
  // 成功后窗口自动关闭。注意：登录方式由用户在 AI 回复里选择（账号密码 / 扫码），
  // 本应用**不保存**账号密码（那是浏览器行为），也不再有「记住账号密码」提示。
  wjxtLogin: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('mc-wjxt-login'),
  // 「一键自检」：体检「OA 物料查询 / IAM 会话 / 鸿翼 edoc2」三条线，返回一行结论 + 明细。
  // 结论与明细由主进程按**界面语言**生成，所以这里把当前语言带过去（同 showMessage 的做法）。
  wjxtDiagnose: (lang?: 'zh' | 'en'): Promise<{ ok: boolean; verdict: string; detail: string }> =>
    ipcRenderer.invoke('mc-wjxt-diagnose', lang ?? currentLang),
  getZoom: (): Promise<number> => ipcRenderer.invoke('mc-get-zoom'),
  setZoom: (factor: number): Promise<void> => ipcRenderer.invoke('mc-set-zoom', factor),
  resetZoom: (): Promise<void> => ipcRenderer.invoke('mc-reset-zoom'),

  ai: {
    getProviders: () => ipcRenderer.invoke(AI_IPC.GET_PROVIDERS),
    saveProvider: (input: any) => ipcRenderer.invoke(AI_IPC.SAVE_PROVIDER, input),
    // 1.0.75：切换服务商/模型即写回偏好，翻译等功能才能跟随当前选择
    setCurrentSelection: (sel: { providerId?: string; modelId?: string }) =>
      ipcRenderer.invoke(AI_IPC.SET_CURRENT_SELECTION, sel),
    setWriteLevel: (level: 'default' | 'auto' | 'full') =>
      ipcRenderer.invoke(AI_IPC.SET_WRITE_LEVEL, level),
    addCustomProvider: (input: any) => ipcRenderer.invoke(AI_IPC.ADD_CUSTOM_PROVIDER, input),
    deleteCustomProvider: (id: string) => ipcRenderer.invoke(AI_IPC.DELETE_CUSTOM_PROVIDER, id),
    resetProvider: (id: string) => ipcRenderer.invoke(AI_IPC.RESET_PROVIDER, id),
    listModels: (providerId: string) => ipcRenderer.invoke(AI_IPC.LIST_MODELS, providerId),
    testProvider: (input: { providerId: string; modelId?: string }) => ipcRenderer.invoke(AI_IPC.TEST_PROVIDER, input),
    listConversations: () => ipcRenderer.invoke(AI_IPC.LIST_CONVERSATIONS),
    getConversation: (id: string) => ipcRenderer.invoke(AI_IPC.GET_CONVERSATION, id),
    renameConversation: (id: string, title: string) => ipcRenderer.invoke(AI_IPC.RENAME_CONVERSATION, id, title),
    deleteConversation: (id: string) => ipcRenderer.invoke(AI_IPC.DELETE_CONVERSATION, id),
  // 记住本会话启用的技能（1.0.46）：按会话独立，但重启/切回旧会话要能恢复
  setConvSkills: (id: string, keys: string[]) => ipcRenderer.invoke(AI_IPC.SET_CONV_SKILLS, id, keys),
  setConvMode: (id: string, mode: string) => ipcRenderer.invoke(AI_IPC.SET_CONV_MODE, id, mode),
    sendMessage: (payload: any) => ipcRenderer.invoke(AI_IPC.SEND_MESSAGE, payload),
    stopMessage: (conversationId: string) => ipcRenderer.invoke(AI_IPC.STOP_MESSAGE, conversationId),
    selectWorkspace: (): Promise<any> => ipcRenderer.invoke(AI_IPC.SELECT_WORKSPACE),
    clearWorkspace: (): Promise<any> => ipcRenderer.invoke(AI_IPC.CLEAR_WORKSPACE),
    addExtraRoot: (): Promise<any> => ipcRenderer.invoke(AI_IPC.ADD_EXTRA_ROOT),
    removeExtraRoot: (input: { alias?: string; path?: string }): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.REMOVE_EXTRA_ROOT, input),
    listPrompts: (): Promise<any> => ipcRenderer.invoke(AI_IPC.LIST_PROMPTS),
    savePrompt: (input: { text: string; title?: string }): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.SAVE_PROMPT, input),
    updatePrompt: (input: { id: string; text: string; title?: string }): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.UPDATE_PROMPT, input),
    deletePrompt: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.DELETE_PROMPT, id),
    // 技能（1.0.43）：列表 / 导入（zip 或文件夹）/ 删除
    // 勾选状态不落主进程：按会话存在渲染层，随消息用 enabledSkills 下发
    listSkills: (): Promise<any> => ipcRenderer.invoke(AI_IPC.SKILLS_LIST),
    importSkill: (kind: 'zip' | 'dir'): Promise<any> => ipcRenderer.invoke(AI_IPC.SKILL_IMPORT, kind),
    removeSkill: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.SKILL_REMOVE, id),
    // 增强提示词：用当前供应商把草稿改写成更明确的提示词
    optimizePrompt: (input: { providerId: string; modelId?: string; text: string; lang?: string }): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.OPTIMIZE_PROMPT, input),
    // 物料描述批量翻译（「翻译物料描述」按钮）：用当前供应商把一批中文描述译成英文，
    // 一次性请求不落历史；返回 items 与 texts 等长同序
    translateDescs: (input: { providerId: string; modelId?: string; texts: string[]; taskId?: string }): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.TRANSLATE_DESCS, input),
    // 中断进行中的翻译（按 taskId）：在途请求立刻失败，不用等当前批次跑完
    cancelTranslate: (taskId: string): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.TRANSLATE_CANCEL, taskId),
    // ── MCP 服务（1.0.46）：登记 / 启停 / 测试连接 / 一键准备依赖 / 日志 ──
    mcpList: (): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_LIST),
    mcpSave: (input: any): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_SAVE, input),
    mcpDelete: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_DELETE, id),
    mcpSetEnabled: (id: string, enabled: boolean): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.MCP_SET_ENABLED, id, enabled),
    mcpImportJson: (text: string, skillKey?: string): Promise<any> =>
      ipcRenderer.invoke(AI_IPC.MCP_IMPORT_JSON, text, skillKey),
    mcpTest: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_TEST, id),
    mcpDisconnect: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_DISCONNECT, id),
    mcpStatus: (): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_STATUS),
    // 依赖安装：立即返回「已启动」，进度与结果经 onMcpEvent 推送（install-log / install-done）
    mcpPrepare: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_PREPARE, id),
    mcpCancelPrepare: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_PREPARE_CANCEL, id),
    mcpOpenLog: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_OPEN_LOG, id),
    mcpSelectDir: (): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_SELECT_DIR),
  // 生成本机运行配置：剔除他人 Cookie、把写死的别人家路径改指本机，并回写登记里的配置环境变量
  mcpGenConfig: (id: string): Promise<any> => ipcRenderer.invoke(AI_IPC.MCP_GEN_CONFIG, id),
    onMcpEvent: (cb: (event: any) => void) => {
      const listener = (_e: any, event: any) => cb(event)
      ipcRenderer.on(AI_IPC.MCP_EVENT, listener)
      // cleanup 返回 void（EffectCallback 约束，见 onEvent 的注释）
      return () => { ipcRenderer.removeListener(AI_IPC.MCP_EVENT, listener) }
    },
    onEvent: (cb: (event: any) => void) => {
      const listener = (_e: any, event: any) => cb(event)
      ipcRenderer.on(AI_IPC.EVENT, listener)
      // 清理函数必须返回 void：removeListener 会返回 IpcRenderer，
      // 直接返回会让 React 的 useEffect 把它当成非法 cleanup 返回值（EffectCallback 不匹配）。
      return () => { ipcRenderer.removeListener(AI_IPC.EVENT, listener) }
    }
  }
}

contextBridge.exposeInMainWorld('mcApi', mcApi)

// 渲染层在 src/renderer/src/global.d.ts 中引用此类型。
// 从 preload 推导而非手写：preload 增删方法时类型自动跟随，不会像手写声明那样腐化。
export type McApi = typeof mcApi
