import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildExplorerShortLink,
  detectLanIpv4,
  renderQrSvg,
  startDevServer,
  type DevServerHandle,
} from '@tiny-devkit/cli'
import { createIncrementalCompiler, type CompileResult } from '@tiny-devkit/compiler'
import {
  DEFAULT_PREVIEW_DEVICE_ID,
  previewContentHeight,
  previewMenuButtonRect,
  previewSystemInfo,
  resolvePreviewDevice,
  type SimulatorSurfaceLayout,
  type SimulatorTabBarState,
} from '@tiny-devkit/devtool-simulator'
import { pageBehaviorOf, resolvePageRenderer, type Manifest, type RendererKind } from '@tiny-devkit/manifest'
import { normalizeTransportDiagnostic, type RuntimeDiagnostic } from '@tiny-devkit/runtime'
import {
  DESKTOP_IPC,
  type AppDataPanelSnapshot,
  type CompileCondition,
  type DesktopHostDialogRequest,
  type DesktopHostPickerRequest,
  type DesktopHostPickerResult,
  type DesktopHmrNotice,
  type DesktopLifecycleEntry,
  type DesktopPageEntry,
  type DesktopRendererKind,
  type DesktopSessionSnapshot,
  type DesktopSkylineFrameNotice,
  type DesktopSkylineImeNotice,
  type DesktopSkylinePointerPayload,
  type ExternalEditorKind,
  type NativeDevToolsTargetKind,
  type NetworkMockRule,
  type NetworkRecord,
  type NetworkThrottleProfile,
  type ProjectDetailsSummary,
  type SensorSimulationState,
  type StoragePanelSnapshot,
  type TraceFileEntry,
  type TracePanelSnapshot,
  type WxmlBoxRect,
  type WxmlInspectNode,
  type WxssStyleInspection,
} from '../shared/protocol.js'
import type { SkylineWorkerCommand } from '../utility/skyline-session.js'
import { DesktopDevToolsDock, type DevToolsInspectableWebContents } from './devtools-dock.js'
import { resolveMacOsFlutterArtifacts } from './flutter-assets.js'
import { createDesktopHostCore, type DesktopHostCoreInstance, type HostCoreAction } from './host-core-loader.js'
import {
  createDefaultSensorState,
  ProjectNetworkProxy,
  ProjectStorageStore,
  ProjectVirtualFs,
} from './platform-adapters.js'
import {
  computeDirectorySizeBytes,
  openInExternalEditor,
  parseMiniProgramProjectConfig,
  projectHashId,
  saveProjectPrivateConfig,
  type ParsedMiniProgramConfig,
} from './project-config.js'
import { installTinyAppProtocolHandler, readSafeFileResponse } from './tinyapp-protocol.js'
import { findWxmlNodeById, projectUnifiedWxmlTree, summarizeTraceExport } from './wxml-projector.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '../..')

const SKYLINE_INSPECT_PROPS = [
  'display',
  'position',
  'width',
  'height',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border-radius',
  'background-color',
  'color',
  'font-size',
  'font-weight',
  'flex-direction',
  'justify-content',
  'align-items',
  'opacity',
]

export interface ElectronRuntimeApis {
  BrowserWindow: (new (opts: Record<string, unknown>) => any) & {
    getFocusedWindow?(): any
  }
  WebContentsView: new (opts: Record<string, unknown>) => any
  MessageChannelMain: new () => { port1: any; port2: any }
  session: {
    fromPartition(partition: string): {
      protocol: {
        handle(scheme: string, handler: (req: Request) => Promise<Response>): void
      }
      clearCache?(): Promise<void>
    }
  }
  webContents: {
    fromId(id: number): any
  }
  utilityProcess: {
    fork(
      modulePath: string,
      args?: string[],
      options?: { serviceName?: string; env?: NodeJS.ProcessEnv; stdio?: string },
    ): any
  }
  dialog: {
    showOpenDialog(win: any, opts: Record<string, unknown>): Promise<{ canceled: boolean; filePaths: string[] }>
  }
  clipboard: {
    readText(): string
    writeText(text: string): void
  }
}

export class DesktopProjectSession {
  readonly sessionId: string
  readonly partition: string
  readonly projectHash: string
  readonly outputDir: string
  readonly projectDataDir: string
  readonly tracesDir: string

  private config: ParsedMiniProgramConfig
  private readonly storageStore: ProjectStorageStore
  private readonly virtualFs: ProjectVirtualFs
  private readonly networkProxy: ProjectNetworkProxy
  private sensorState: SensorSimulationState = createDefaultSensorState()

  private manifest: Manifest | null = null
  private compiler: ReturnType<typeof createIncrementalCompiler> | null = null
  private watcher: fs.FSWatcher | null = null
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null
  private pendingChanges = new Set<string>()
  private building = false

  private hostCore: DesktopHostCoreInstance | null = null
  private serviceWindow: any | null = null
  private serviceReady = false
  private readonly queuedServiceFrames: string[] = []
  private skylineWorker: any | null = null
  private nextSkylineRpcId = 1
  private readonly skylineRpcWaiters = new Map<number, (val: any) => void>()
  private skylineShm: { shmPath: string; slotCapacityBytes: number } | null = null

  private readonly guestWebContents = new Map<string, any>()
  private readonly readyGuestPages = new Set<string>()
  private readonly pendingGuestFrames = new Map<string, string[]>()
  private readonly wcIdToPageId = new Map<number, string>()

  private readonly commandWaiters = new Map<string, Array<(val: unknown) => void>>()
  private readonly debugEvalWaiters = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private readonly domInspectWaiters = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private readonly pickerWaiters = new Map<string, (res: DesktopHostPickerResult) => void>()
  private readonly pickerColumnEvents = new Map<string, Array<{ column: number; value: number }>>()
  private readonly dialogWaiters = new Map<string, (res: Record<string, unknown>) => void>()
  private readonly skylineCanvasPages = new Set<string>()
  private lastCanvasRectsSyncMs = 0
  private evalReqSeq = 0

  private devtoolsDock: DesktopDevToolsDock
  private lanServer: DevServerHandle | null = null
  private lanInfo: DesktopSessionSnapshot['lanPreview'] = { active: false }

  private deviceId: string = DEFAULT_PREVIEW_DEVICE_ID
  private orientation: 'portrait' | 'landscape' = 'portrait'
  private lastLayout: SimulatorSurfaceLayout = {
    screen: { x: 0, y: 0, width: 375, height: 812 },
    content: { x: 0, y: 88, width: 375, height: 724 },
    scale: 1,
    devicePixelRatio: 2,
  }

  private status: DesktopSessionSnapshot['status'] = 'idle'
  private buildErrors: string[] = []
  private lastHmr: DesktopHmrNotice | null = null
  private activeConditionId = 'default'
  private currentPage = ''
  private activePageId = ''
  private pageStack: string[] = []
  private pages: DesktopPageEntry[] = []
  private readonly navigationOverrides = new Map<string, DesktopSessionSnapshot['navigation']>()
  private tabBar: SimulatorTabBarState | null = null
  private refreshing = false
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private shareMenuVisible = true
  private diagnostics: RuntimeDiagnostic[] = []
  private lifecycle: DesktopLifecycleEntry[] = []
  private debuggerPaused: DesktopSessionSnapshot['debuggerPaused'] = null
  private debuggerVisible = true
  private savedFullWidth = 1440
  private traceRecording = false
  private lastTraceSummary: TracePanelSnapshot['lastSummary']
  private errorText = ''
  private disposed = false

  constructor(
    readonly workbenchWindow: any,
    projectDir: string,
    private readonly userDataDir: string,
    private readonly electron: ElectronRuntimeApis,
    private readonly getPreferredEditor: () => ExternalEditorKind,
    private readonly onProjectMetaUpdated: (meta: { name: string; appId: string; rendererSummary: string }) => void,
    initialDebuggerVisible = true,
    private readonly onDebuggerVisibleChanged?: (visible: boolean) => void,
  ) {
    this.debuggerVisible = initialDebuggerVisible
    this.config = parseMiniProgramProjectConfig(projectDir)
    this.projectHash = projectHashId(this.config.projectDir)
    this.sessionId = `s-${this.projectHash}-${Date.now().toString(36)}`
    this.partition = `persist:tiny-project-${this.projectHash}`
    this.projectDataDir = path.join(this.userDataDir, 'projects', this.projectHash)
    this.outputDir = path.join(os.tmpdir(), 'tiny-desktop-build', this.sessionId)
    this.tracesDir = path.join(this.config.projectDir, '.tiny-traces')
    fs.mkdirSync(this.outputDir, { recursive: true })
    fs.mkdirSync(this.projectDataDir, { recursive: true })

    this.storageStore = new ProjectStorageStore(this.projectDataDir)
    this.virtualFs = new ProjectVirtualFs(this.projectDataDir, this.config.sourceDir)
    this.networkProxy = new ProjectNetworkProxy(this.config.urlCheck, this.virtualFs, (records) => {
      this.sendToWorkbench(DESKTOP_IPC.networkEventPush, records)
    })

    this.devtoolsDock = new DesktopDevToolsDock(
      this.workbenchWindow.contentView,
      () => new this.electron.WebContentsView({
        webPreferences: { contextIsolation: true, sandbox: true },
      }),
      (paused) => {
        this.debuggerPaused = paused
        if (paused && !this.debuggerVisible) {
          this.setDebuggerVisible(true)
          return
        }
        this.pushSnapshot()
      },
    )

    const partitionSession = this.electron.session.fromPartition(this.partition)
    installTinyAppProtocolHandler(partitionSession.protocol, {
      resolveSessionRequest: (_host, pathname, params) => this.resolveTinyAppRequest(pathname, params),
    })
  }

  get projectDir(): string {
    return this.config.projectDir
  }

  get projectName(): string {
    return this.config.projectName
  }

  async initialize(): Promise<void> {
    this.status = 'compiling'
    this.pushSnapshot()

    this.compiler = createIncrementalCompiler({
      sourceDir: this.config.sourceDir,
      outputDir: this.outputDir,
      clean: true,
    })

    try {
      const result = await this.compiler.initialBuild()
      this.applyCompileOutput(result)
      if (this.buildErrors.length === 0 && this.manifest) {
        await this.bootRuntime()
      } else {
        this.status = 'error'
        this.errorText = this.buildErrors[0] ?? 'Initial compile failed'
        this.pushSnapshot()
      }
    } catch (err) {
      this.status = 'error'
      this.errorText = err instanceof Error ? err.message : String(err)
      this.buildErrors = [this.errorText]
      this.pushSnapshot()
    }

    this.startWatcher()
  }

  getSnapshot(): DesktopSessionSnapshot {
    const activePage = this.pages.find((p) => p.pageId === this.activePageId)
    const activeRenderer: DesktopRendererKind = activePage?.renderer
      ?? (this.manifest && this.currentPage ? resolvePageRenderer(this.manifest, this.currentPage) : 'webview')
    const navigation = this.computeNavigationState(this.currentPage)
    const targets: DesktopSessionSnapshot['availableDevtoolsTargets'] = [
      { id: 'service', label: 'AppService (Service Thread)', kind: 'service' },
      ...this.pages
        .filter((p) => p.renderer === 'webview')
        .map((p) => ({ id: p.pageId, label: `WebView · ${p.path} (${p.pageId})`, kind: 'webview' as const })),
    ]

    return {
      sessionId: this.sessionId,
      partition: this.partition,
      prewarmUrl: 'tinyapp://app/__host__/render.html?prewarm=1',
      projectName: this.config.projectName,
      projectDir: this.config.projectDir,
      appId: this.config.appId,
      status: this.status,
      buildErrors: [...this.buildErrors],
      lastHmr: this.lastHmr,
      deviceId: this.deviceId,
      orientation: this.orientation,
      compileConditions: [...this.config.compileConditions],
      activeConditionId: this.activeConditionId,
      firstPage: this.manifest?.pages?.[0]?.path ?? '',
      totalPages: this.manifest?.pages?.length ?? 0,
      currentPage: this.currentPage,
      activePageId: this.activePageId,
      activeRenderer,
      pageStack: [...this.pageStack],
      pages: this.pages.map((p) => ({ ...p })),
      navigation,
      tabBar: this.tabBar,
      tabBarAssetBase: 'tinyapp://app/',
      refreshing: this.refreshing,
      tracing: this.traceRecording,
      shareMenuVisible: this.shareMenuVisible,
      diagnostics: [...this.diagnostics],
      lifecycle: [...this.lifecycle],
      skylineShm: this.skylineShm,
      debuggerPaused: this.debuggerPaused,
      debuggerVisible: this.debuggerVisible,
      devtoolsTarget: this.devtoolsDock.getTargetId(),
      devtoolsUndocked: this.devtoolsDock.isUndocked(),
      availableDevtoolsTargets: targets,
      urlCheck: this.config.urlCheck,
      networkThrottle: this.networkProxy.getState().throttle,
      lanPreview: this.lanInfo,
      preferredEditor: this.getPreferredEditor(),
      ...(this.errorText ? { error: this.errorText } : {}),
    }
  }

  // --- Guest <webview> & Service IPC handlers ---

  handleServiceReady(): void {
    this.serviceReady = true
    if (this.serviceWindow && !this.serviceWindow.isDestroyed()) {
      for (const frame of this.queuedServiceFrames.splice(0)) {
        this.serviceWindow.webContents.send(DESKTOP_IPC.serviceReceiveFrame, frame)
      }
    }
  }

  handleServiceFrame(senderWcId: number, rawFrame: string): void {
    if (!this.serviceWindow || this.serviceWindow.isDestroyed()) return
    if (this.serviceWindow.webContents.id !== senderWcId) return
    if (!this.hostCore) return
    const actions = this.hostCore.handleEvent({ type: 'serviceFrame', frame: rawFrame }, Date.now())
    this.executeHostActions(actions)
  }

  handleServiceSyncCall(method: string, payloadJson: string): string {
    let params: Record<string, any> = {}
    try {
      params = payloadJson ? (JSON.parse(payloadJson) as Record<string, any>) : {}
    } catch {
      params = {}
    }
    try {
      const res = this.dispatchSyncPlatformCall(method, params)
      return JSON.stringify(res ?? {})
    } catch (err) {
      return JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
    }
  }

  handleServiceCanvas(payloadJson: string): void {
    try {
      const parsed = JSON.parse(payloadJson) as Record<string, any>
      const targetPageId = typeof parsed.pageId === 'string' && parsed.pageId
        ? parsed.pageId
        : this.activePageId
      if (!targetPageId) return
      const page = this.pages.find((p) => p.pageId === targetPageId)
      if (page?.renderer === 'skyline') {
        void this.forwardSkylineCanvasCommand(targetPageId, parsed)
        return
      }
      const wc = this.guestWebContents.get(targetPageId)
      if (wc && !wc.isDestroyed()) {
        wc.send(DESKTOP_IPC.renderHostEvent, { name: 'remoteCanvas', payload: parsed })
      }
    } catch {
      // Ignore malformed canvas batch.
    }
  }

  private async forwardSkylineCanvasCommand(pageId: string, command: Record<string, any>): Promise<void> {
    if (command.kind === 'release') {
      this.sendToWorkbench(DESKTOP_IPC.skylineCanvasCommand, { pageId, command })
      return
    }
    this.skylineCanvasPages.add(pageId)
    let nextCmd = command
    if (command.kind === 'image' && typeof command.src === 'string' && command.src.startsWith('tinyapp://')) {
      const dataUrl = await this.inlineTinyAppImageAsDataUrl(command.src)
      if (dataUrl) {
        nextCmd = { ...command, src: dataUrl }
      }
    }
    const rectInfo = await this.callSkylineWorker<{
      pageId: string
      scrollTop: number
      rects: Record<string, WxmlBoxRect>
    }>({ type: 'getCanvasRects', pageId })
    this.sendToWorkbench(DESKTOP_IPC.skylineCanvasCommand, {
      pageId,
      command: nextCmd,
      ...(rectInfo?.rects ? { rects: rectInfo.rects } : {}),
    })
  }

  private async inlineTinyAppImageAsDataUrl(rawUrl: string): Promise<string | null> {
    try {
      const parsed = new URL(rawUrl)
      const res = await this.resolveTinyAppRequest(parsed.pathname, parsed.searchParams)
      if (!res) return null
      const buf = typeof res.body === 'string' ? Buffer.from(res.body, 'utf8') : Buffer.from(res.body)
      const mime = res.contentType.split(';')[0] || 'application/octet-stream'
      return `data:${mime};base64,${buf.toString('base64')}`
    } catch {
      return null
    }
  }

  handleSkylineCanvasImageResult(payload: {
    pageId: string
    canvasId: string
    imageId: string
    width: number
    height: number
    loaded: boolean
  }): void {
    this.skylineWorker?.postMessage({
      type: 'canvasEvent',
      pageId: payload.pageId,
      method: 'imageResult',
      payload: {
        canvasId: payload.canvasId,
        imageId: payload.imageId,
        width: payload.width,
        height: payload.height,
        loaded: payload.loaded,
      },
    })
  }

  handleSkylineCanvasWebGLError(payload: { pageId: string; canvasId: string; code: number }): void {
    this.skylineWorker?.postMessage({
      type: 'canvasEvent',
      pageId: payload.pageId,
      method: 'webglError',
      payload: { canvasId: payload.canvasId, code: payload.code },
    })
  }

  resolveHostPicker(requestId: string, result: DesktopHostPickerResult): void {
    const waiter = this.pickerWaiters.get(requestId)
    if (!waiter) return
    this.pickerWaiters.delete(requestId)
    waiter(result)
  }

  pushPickerColumnChange(sessionId: string, column: number, value: number): void {
    if (!sessionId) return
    const list = this.pickerColumnEvents.get(sessionId) ?? []
    list.push({ column, value })
    this.pickerColumnEvents.set(sessionId, list)
  }

  resolveHostDialog(requestId: string, result: Record<string, unknown>): void {
    const waiter = this.dialogWaiters.get(requestId)
    if (!waiter) return
    this.dialogWaiters.delete(requestId)
    waiter(result)
  }

  handleServiceLog(level: string, message: string): void {
    this.appendDiagnostic({
      code: 'CONSOLE_LOG',
      source: 'service',
      severity: level === 'error' ? 'error' : level === 'warn' ? 'warning' : 'info',
      message,
      timestamp: Date.now(),
    })
    this.pushSnapshot()
  }

  handleServiceError(message: string): void {
    this.appendDiagnostic({
      code: 'SERVICE_ERROR',
      source: 'service',
      severity: 'error',
      message,
      timestamp: Date.now(),
    })
    this.pushSnapshot()
  }

  handleServiceDebugReply(envelope: { requestId: string; ok: boolean; result?: any; error?: string }): void {
    const waiter = this.debugEvalWaiters.get(envelope.requestId)
    if (!waiter) return
    this.debugEvalWaiters.delete(envelope.requestId)
    if (envelope.ok) waiter.resolve(envelope.result)
    else waiter.reject(new Error(envelope.error ?? 'eval failed'))
  }

  handleRenderDomInspectReply(envelope: { requestId: string; ok: boolean; result?: any; error?: string }): void {
    const waiter = this.domInspectWaiters.get(envelope.requestId)
    if (!waiter) return
    this.domInspectWaiters.delete(envelope.requestId)
    if (envelope.ok) waiter.resolve(envelope.result)
    else waiter.reject(new Error(envelope.error ?? 'dom inspect failed'))
  }

  ownsWebContents(wcId: number): boolean {
    if (this.workbenchWindow && !this.workbenchWindow.isDestroyed() && this.workbenchWindow.webContents.id === wcId) {
      return true
    }
    if (this.serviceWindow && !this.serviceWindow.isDestroyed() && this.serviceWindow.webContents.id === wcId) {
      return true
    }
    return this.wcIdToPageId.has(wcId)
  }

  registerGuestWebView(pageId: string, webContentsId: number): void {
    const wc = this.electron.webContents.fromId(webContentsId)
    if (!wc || wc.isDestroyed()) return
    this.guestWebContents.set(pageId, wc)
    this.wcIdToPageId.set(webContentsId, pageId)
    // Bind prewarmed or newly attached <webview>
    wc.send(DESKTOP_IPC.renderBindPage, { appId: this.config.appId, pageId })
    this.pushPageBehaviorToGuest(pageId, wc)
    if (this.readyGuestPages.has(pageId)) {
      const queued = this.pendingGuestFrames.get(pageId)
      if (queued && queued.length > 0) {
        this.pendingGuestFrames.delete(pageId)
        for (const frame of queued) {
          wc.send(DESKTOP_IPC.renderReceiveFrame, frame)
        }
      }
    }
  }

  private pushPageBehaviorToGuest(pageId: string, wc: any): void {
    if (!wc || wc.isDestroyed() || !this.manifest) return
    const page = this.pages.find((p) => p.pageId === pageId)
    const pagePath = page?.path || this.currentPage
    if (!pagePath) return
    const behavior = pageBehaviorOf(this.manifest, pagePath)
    const nav = this.computeNavigationState(pagePath)
    wc.send(DESKTOP_IPC.renderHostEvent, {
      name: 'pageBehavior',
      payload: {
        ...behavior,
        backgroundColor: nav.pageBackground,
        nativePullDownRefresh: false,
      },
    })
  }

  handleRenderPost(senderWcId: number, payload: Record<string, any>): void {
    const pageId = (typeof payload.pageId === 'string' && payload.pageId)
      ? payload.pageId
      : this.wcIdToPageId.get(senderWcId)
    if (!pageId || !this.hostCore) return
    if (!this.guestWebContents.has(pageId)) {
      const senderWc = this.electron.webContents.fromId(senderWcId)
      if (senderWc && !senderWc.isDestroyed()) {
        this.guestWebContents.set(pageId, senderWc)
        this.wcIdToPageId.set(senderWcId, pageId)
      }
    }
    if (payload.type === 'ready') {
      const wc = this.guestWebContents.get(pageId)
      if (wc) this.pushPageBehaviorToGuest(pageId, wc)
      if (!this.readyGuestPages.has(pageId)) {
        this.readyGuestPages.add(pageId)
        const actions = this.hostCore.handleEvent({ type: 'pageReady', pageId }, Date.now())
        this.executeHostActions(actions)
      }
      const queued = this.pendingGuestFrames.get(pageId)
      if (wc && !wc.isDestroyed() && queued && queued.length > 0) {
        this.pendingGuestFrames.delete(pageId)
        for (const frame of queued) {
          wc.send(DESKTOP_IPC.renderReceiveFrame, frame)
        }
      }
      return
    }
    if (payload.type === 'frame' && typeof payload.frame === 'string') {
      const actions = this.hostCore.handleEvent(
        { type: 'renderFrame', pageId, frame: payload.frame },
        Date.now(),
      )
      this.executeHostActions(actions)
      return
    }
    if (payload.type === 'error') {
      this.appendDiagnostic({
        code: 'RENDER_ERROR',
        source: 'render',
        severity: 'error',
        message: `[${pageId}] ${String(payload.message ?? 'render error')}`,
        timestamp: Date.now(),
      })
      this.pushSnapshot()
    }
  }

  // --- User & Automation Controls ---

  async compile(): Promise<void> {
    if (!this.compiler) return
    this.status = 'compiling'
    this.buildErrors = []
    this.errorText = ''
    this.pushSnapshot()
    const res = await this.compiler.initialBuild()
    this.applyCompileOutput(res)
    if (this.buildErrors.length === 0) {
      await this.reload()
    } else {
      this.status = 'error'
      this.errorText = this.buildErrors[0] ?? 'Compile failed'
      this.pushSnapshot()
    }
  }

  async reload(): Promise<void> {
    if (!this.manifest) {
      await this.compile()
      return
    }
    await this.teardownRuntimeOnly()
    await this.bootRuntime()
  }

  async navigate(url: string): Promise<void> {
    if (!url.trim()) return
    const normalized = url.startsWith('/') ? url : `/${url}`
    await this.sendHostCommand({ type: 'navigateTo', url: normalized })
  }

  async reLaunchHome(): Promise<void> {
    const first = this.manifest?.pages?.[0]?.path
    if (!first) return
    const normalized = first.startsWith('/') ? first : `/${first}`
    await this.sendHostCommand({ type: 'reLaunch', url: normalized })
  }

  async back(delta = 1): Promise<void> {
    await this.sendHostCommand({ type: 'navigateBack', delta: Math.max(1, delta) })
  }

  async switchTab(index: number): Promise<void> {
    const item = this.tabBar?.items?.[index]
    await this.sendHostCommand({
      type: 'switchTab',
      index,
      ...(item?.pagePath ? { url: `/${item.pagePath.replace(/^\/+/, '')}` } : {}),
    })
  }

  async setForeground(visible: boolean): Promise<void> {
    if (!this.hostCore) return
    await this.sendHostCommand({ type: 'emitEvent', name: visible ? 'appShow' : 'appHide', payload: {} })
    await this.sendHostCommand({ type: 'setPageVisible', visible })
  }

  async selectDevice(deviceId: string): Promise<void> {
    if (this.deviceId === deviceId) return
    this.deviceId = deviceId
    await this.applyLiveViewportChange()
  }

  async rotateDevice(): Promise<void> {
    this.orientation = this.orientation === 'portrait' ? 'landscape' : 'portrait'
    if (!this.debuggerVisible) {
      this.applyWindowLayoutForDebuggerVisibility(false)
    }
    await this.applyLiveViewportChange()
  }

  setDebuggerVisible(visible: boolean): void {
    const next = Boolean(visible)
    if (this.debuggerVisible === next) return
    this.debuggerVisible = next
    this.onDebuggerVisibleChanged?.(next)
    if (!next) {
      void this.devtoolsDock.syncDock({ visible: false })
    }
    this.applyWindowLayoutForDebuggerVisibility(next)
    this.pushSnapshot()
  }

  private applyWindowLayoutForDebuggerVisibility(visible: boolean): void {
    const win = this.workbenchWindow
    if (!win || win.isDestroyed?.()) return
    try {
      const isMax = typeof win.isMaximized === 'function' && win.isMaximized()
      const isFull = typeof win.isFullScreen === 'function' && win.isFullScreen()
      if (typeof win.setMinimumSize === 'function') {
        win.setMinimumSize(visible ? 980 : 440, 680)
      }
      if (isMax || isFull || typeof win.getBounds !== 'function' || typeof win.setBounds !== 'function') {
        return
      }
      const bounds = win.getBounds() as { x: number; y: number; width: number; height: number }
      if (!visible) {
        if (bounds.width >= 960) {
          this.savedFullWidth = bounds.width
        }
        const compactWidth = this.orientation === 'landscape' ? 760 : 500
        win.setBounds({ x: bounds.x, y: bounds.y, width: compactWidth, height: bounds.height }, true)
      } else {
        const restoredWidth = Math.max(1080, this.savedFullWidth || 1440)
        win.setBounds({ x: bounds.x, y: bounds.y, width: restoredWidth, height: bounds.height }, true)
      }
    } catch {
      // Ignore window resize errors in mock/headless windows.
    }
  }

  private async applyLiveViewportChange(): Promise<void> {
    const vp = this.getLogicalPageViewport()
    if (this.skylineWorker) {
      await this.callSkylineWorker({ type: 'resize', width: vp.width, height: vp.height, dpr: vp.dpr })
    }
    this.pushSystemSnapshotToService()
    this.pushSnapshot()
    if (this.hostCore && this.status === 'running') {
      void this.sendHostCommand({ type: 'resize', width: vp.width, height: vp.height }).catch(() => {})
    }
  }

  private getLogicalPageViewport(targetPath?: string): { width: number; height: number; dpr: number } {
    const device = resolvePreviewDevice(this.deviceId, this.orientation)
    const nav = this.computeNavigationState(targetPath ?? this.currentPage)
    const height = previewContentHeight(
      {
        customNavigation: Boolean(nav.custom),
        tabBarVisible: Boolean(this.tabBar?.visible),
        tabBarPosition: this.tabBar?.position,
      },
      device,
    )
    return {
      width: Math.max(1, Math.round(device.screenWidth)),
      height: Math.max(1, Math.round(height)),
      dpr: device.pixelRatio > 0 ? device.pixelRatio : 2,
    }
  }

  async updateViewport(layout: SimulatorSurfaceLayout): Promise<void> {
    this.lastLayout = layout
    const vp = this.getLogicalPageViewport()
    if (this.skylineWorker) {
      await this.callSkylineWorker({ type: 'resize', width: vp.width, height: vp.height, dpr: vp.dpr })
    }
    this.pushSystemSnapshotToService()
    if (this.hostCore && this.status === 'running') {
      void this.sendHostCommand({ type: 'resize', width: vp.width, height: vp.height }).catch(() => {})
    }
  }

  tapStatusBar(): void {
    const wc = this.guestWebContents.get(this.activePageId)
    if (wc && !wc.isDestroyed()) {
      wc.send(DESKTOP_IPC.renderHostEvent, { name: 'statusBarTap', payload: {} })
    }
  }

  async triggerPullDownRefresh(): Promise<void> {
    this.refreshing = true
    this.pushSnapshot()
    const wc = this.guestWebContents.get(this.activePageId)
    if (wc && !wc.isDestroyed()) {
      wc.send(DESKTOP_IPC.renderHostEvent, { name: 'pullDownRefresh', payload: {} })
    }
  }

  async share(kind: 'appMessage' | 'timeline' | 'favorites'): Promise<unknown> {
    return this.sendHostCommand({ type: 'share', shareType: kind, from: 'menu' })
  }

  async clearCache(scope: 'storage' | 'files' | 'compile' | 'all'): Promise<void> {
    if (scope === 'storage' || scope === 'all') {
      this.storageStore.clear()
    }
    if (scope === 'files' || scope === 'all') {
      this.virtualFs.clearAll()
    }
    if (scope === 'compile' || scope === 'all') {
      const partitionSession = this.electron.session.fromPartition(this.partition)
      await partitionSession.clearCache?.().catch(() => {})
      await this.compile()
      return
    }
    this.pushSnapshot()
  }

  async saveCondition(cond: Omit<CompileCondition, 'id'> & { id?: string }): Promise<void> {
    const id = cond.id ?? `cond-${Date.now()}`
    const normalized: CompileCondition = {
      id,
      name: cond.name.trim() || cond.pathName,
      pathName: cond.pathName.trim().replace(/^\/+/, ''),
      query: cond.query.trim(),
      scene: Number(cond.scene) || 1001,
    }
    const idx = this.config.compileConditions.findIndex((c) => c.id === id)
    if (idx >= 0) this.config.compileConditions[idx] = normalized
    else this.config.compileConditions.push(normalized)
    saveProjectPrivateConfig(this.config.projectDir, {
      compileConditions: this.config.compileConditions,
    })
    this.activeConditionId = id
    await this.reload()
  }

  async deleteCondition(conditionId: string): Promise<void> {
    this.config.compileConditions = this.config.compileConditions.filter((c) => c.id !== conditionId)
    if (this.activeConditionId === conditionId) this.activeConditionId = 'default'
    saveProjectPrivateConfig(this.config.projectDir, {
      compileConditions: this.config.compileConditions,
    })
    this.pushSnapshot()
  }

  async selectCondition(conditionId: string): Promise<void> {
    this.activeConditionId = conditionId
    await this.reload()
  }

  getProjectDetails(): ProjectDetailsSummary {
    const pages = this.manifest?.pages ?? []
    const pageInventory = pages.map((p) => ({
      path: p.path,
      renderer: this.manifest ? (resolvePageRenderer(this.manifest, p.path) as DesktopRendererKind) : 'webview',
    }))
    const skylinePages = pageInventory.filter((p) => p.renderer === 'skyline').length
    const subPackages = (this.manifest?.subPackages ?? []).map((sp) => ({
      root: sp.root,
      pages: sp.pages.length,
      sizeBytes: computeDirectorySizeBytes(path.join(this.config.sourceDir, sp.root)),
    }))
    return {
      appId: this.config.appId,
      projectName: this.config.projectName,
      projectDir: this.config.projectDir,
      sourceDir: this.config.sourceDir,
      outputDir: this.outputDir,
      urlCheck: this.config.urlCheck,
      totalPages: pageInventory.length + subPackages.reduce((acc, s) => acc + s.pages, 0),
      skylinePages,
      webviewPages: pageInventory.length - skylinePages,
      mainPackageBytes: computeDirectorySizeBytes(this.outputDir),
      subPackages,
      pageInventory,
    }
  }

  setUrlCheck(enabled: boolean): void {
    this.config.urlCheck = enabled
    this.networkProxy.setUrlCheck(enabled)
    saveProjectPrivateConfig(this.config.projectDir, { urlCheck: enabled })
    this.pushSnapshot()
  }

  async toggleLanPreview(enabled?: boolean): Promise<DesktopSessionSnapshot['lanPreview']> {
    const next = enabled ?? !this.lanInfo.active
    if (!next) {
      await this.lanServer?.stop().catch(() => {})
      this.lanServer = null
      this.lanInfo = { active: false }
      this.pushSnapshot()
      return this.lanInfo
    }
    if (!this.lanServer) {
      this.lanServer = await startDevServer({
        sourceDir: this.config.sourceDir,
        lan: true,
        port: 0,
        stdout: () => {},
        stderr: () => {},
      })
    }
    const parsedUrl = new URL(this.lanServer.url)
    const lanIp = detectLanIpv4() ?? parsedUrl.hostname
    const lanOrigin = `http://${lanIp}:${parsedUrl.port}`
    const shortLink = buildExplorerShortLink(lanOrigin, 'local')
    this.lanInfo = {
      active: true,
      lanOrigin,
      explorerUrl: shortLink,
      qrSvg: renderQrSvg(shortLink, 8),
    }
    this.pushSnapshot()
    return this.lanInfo
  }

  openEditor(target?: { filePath?: string; line?: number; column?: number }): { ok: boolean; error?: string } {
    if (!target?.filePath && this.currentPage) {
      const candidates = [
        `${this.currentPage}.wxml`,
        `${this.currentPage}.ts`,
        `${this.currentPage}.js`,
      ]
      const hit = candidates.find((rel) => fs.existsSync(path.join(this.config.sourceDir, rel)))
      if (hit) {
        return openInExternalEditor(this.getPreferredEditor(), this.config.projectDir, {
          filePath: path.join(this.config.sourceDir, hit),
          line: 1,
          column: 1,
        })
      }
    }
    return openInExternalEditor(this.getPreferredEditor(), this.config.projectDir, target)
  }

  // --- Skyline & DevTools Dock forwarding ---

  async skylineEnsurePage(pageId: string, width: number, height: number, dpr: number): Promise<{ shmPath: string; slotCapacityBytes: number }> {
    const info = await this.callSkylineWorker<{ shmPath: string; slotCapacityBytes: number }>({
      type: 'ensurePage',
      pageId,
      width,
      height,
      dpr,
    })
    this.skylineShm = info
    return info
  }

  async skylineResize(width: number, height: number, dpr: number): Promise<void> {
    await this.callSkylineWorker({ type: 'resize', width, height, dpr })
  }

  async skylineFocusPage(pageId: string): Promise<void> {
    await this.callSkylineWorker({ type: 'focusPage', pageId })
  }

  async skylineDestroyPage(pageId: string): Promise<void> {
    await this.callSkylineWorker({ type: 'destroyPage', pageId })
  }

  skylineSendPointer(payload: DesktopSkylinePointerPayload): void {
    this.skylineWorker?.postMessage({ type: 'pointer', payload })
  }

  skylineSendTextInput(jsonPayload: string): void {
    this.skylineWorker?.postMessage({ type: 'textInput', jsonPayload })
  }

  skylineSetHighlight(pageId: string, nodeId: number, visible: boolean): void {
    this.skylineWorker?.postMessage({ type: 'setHighlight', pageId, nodeId, visible })
  }

  async syncDevToolsDock(params: {
    visible: boolean
    panel?: 'console' | 'sources' | 'memory'
    bounds?: { x: number; y: number; width: number; height: number }
  }): Promise<void> {
    await this.devtoolsDock.syncDock(params)
  }

  setDevToolsTarget(targetId: NativeDevToolsTargetKind): void {
    if (targetId === 'service') {
      this.devtoolsDock.attachTarget('service', this.serviceWindow?.webContents ?? null)
    } else {
      this.devtoolsDock.attachTarget(targetId, this.guestWebContents.get(targetId) ?? null)
    }
    this.pushSnapshot()
  }

  setDevToolsUndocked(undocked: boolean): void {
    this.devtoolsDock.setUndocked(undocked)
    this.pushSnapshot()
  }

  async debuggerResume(): Promise<void> {
    await this.devtoolsDock.debuggerResume()
  }

  async debuggerStepOver(): Promise<void> {
    await this.devtoolsDock.debuggerStepOver()
  }

  // --- Semantic Inspector Panels (WXML, AppData, Network, Storage, Trace, Sensor) ---

  async getWxmlTree(): Promise<WxmlInspectNode | null> {
    if (!this.activePageId || !this.hostCore) return null
    const page = this.pages.find((p) => p.pageId === this.activePageId)
    if (page?.renderer === 'skyline') {
      const raw = await this.callSkylineWorker({ type: 'inspectTree', pageId: this.activePageId })
      return projectUnifiedWxmlTree(raw)
    }
    const raw = await this.sendHostCommand({ type: 'inspectTree', pageId: this.activePageId })
    return projectUnifiedWxmlTree(raw)
  }

  async inspectPoint(x: number, y: number): Promise<{ nodeId: string; tag?: string; rect?: WxmlBoxRect } | null> {
    if (!this.activePageId) return null
    const page = this.pages.find((p) => p.pageId === this.activePageId)
    if (page?.renderer === 'skyline') {
      return this.callSkylineWorker({ type: 'inspectPoint', pageId: this.activePageId, x, y })
    }
    return this.evalInActiveWebView('inspectPoint', { x, y })
  }

  async inspectNode(nodeId: string): Promise<WxssStyleInspection | null> {
    if (!this.activePageId) return null
    const tree = await this.getWxmlTree()
    const treeNode = findWxmlNodeById(tree, nodeId)
    void this.evalInService('bindConsoleNode', { nodeId }).catch(() => {})

    const basePath = treeNode?.componentPath || this.currentPage
    const sourceFiles = basePath
      ? {
          ...(fs.existsSync(path.join(this.config.sourceDir, `${basePath}.wxml`)) ? { wxml: `${basePath}.wxml` } : {}),
          ...(fs.existsSync(path.join(this.config.sourceDir, `${basePath}.wxss`)) ? { wxss: `${basePath}.wxss` } : {}),
          ...(fs.existsSync(path.join(this.config.sourceDir, `${basePath}.ts`))
            ? { script: `${basePath}.ts` }
            : fs.existsSync(path.join(this.config.sourceDir, `${basePath}.js`))
              ? { script: `${basePath}.js` }
              : {}),
        }
      : undefined

    const page = this.pages.find((p) => p.pageId === this.activePageId)
    if (page?.renderer === 'skyline') {
      const styleInfo = await this.callSkylineWorker<{ computed: Record<string, string>; rect?: WxmlBoxRect } | null>({
        type: 'getComputedStyle',
        pageId: this.activePageId,
        nodeId,
        props: SKYLINE_INSPECT_PROPS,
      })
      return {
        nodeId,
        tag: treeNode?.tag ?? 'view',
        ...(treeNode?.componentPath ? { componentPath: treeNode.componentPath } : {}),
        inlineStyle: treeNode?.inlineStyle ?? '',
        computed: styleInfo?.computed ?? {},
        ...(styleInfo?.rect ? { rect: styleInfo.rect } : treeNode?.rect ? { rect: treeNode.rect } : {}),
        properties: treeNode?.attributes,
        sourceFiles,
      }
    }

    const domInfo = await this.evalInActiveWebView<{
      nodeId: string
      tag: string
      inlineStyle: string
      computed: Record<string, string>
      rect?: WxmlBoxRect
    } | null>('inspectNodeStyle', { nodeId })
    return {
      nodeId,
      tag: treeNode?.tag ?? domInfo?.tag ?? 'view',
      ...(treeNode?.componentPath ? { componentPath: treeNode.componentPath } : {}),
      inlineStyle: domInfo?.inlineStyle ?? treeNode?.inlineStyle ?? '',
      computed: domInfo?.computed ?? {},
      ...(domInfo?.rect ? { rect: domInfo.rect } : {}),
      properties: treeNode?.attributes,
      sourceFiles,
    }
  }

  async setInlineStyle(nodeId: string, inlineStyle: string): Promise<WxssStyleInspection | null> {
    if (!this.activePageId) return null
    const page = this.pages.find((p) => p.pageId === this.activePageId)
    if (page?.renderer === 'skyline') {
      await this.callSkylineWorker({
        type: 'setInlineStyle',
        pageId: this.activePageId,
        nodeId,
        inlineStyle,
      })
      return this.inspectNode(nodeId)
    }
    await this.evalInActiveWebView('setInlineStyle', { nodeId, inlineStyle })
    return this.inspectNode(nodeId)
  }

  async highlightNode(nodeId: string | null): Promise<WxmlBoxRect | null> {
    if (!this.activePageId) return null
    const page = this.pages.find((p) => p.pageId === this.activePageId)
    if (!nodeId) {
      if (page?.renderer === 'skyline') {
        this.skylineSetHighlight(this.activePageId, 0, false)
      }
      return null
    }
    if (page?.renderer === 'skyline') {
      const numeric = Number(nodeId)
      if (Number.isInteger(numeric) && numeric > 0) {
        this.skylineSetHighlight(this.activePageId, numeric, true)
      }
      const res = await this.callSkylineWorker<{ computed: Record<string, string>; rect?: WxmlBoxRect } | null>({
        type: 'getComputedStyle',
        pageId: this.activePageId,
        nodeId,
        props: ['width', 'height'],
      })
      return res?.rect ?? null
    }
    return this.evalInActiveWebView<WxmlBoxRect | null>('getNodeBox', { nodeId })
  }

  async getAppData(): Promise<AppDataPanelSnapshot | null> {
    if (!this.activePageId) return null
    const evalRes = await this.evalInService<{ path: string; data: Record<string, unknown> } | null>('getAppData', {})
    if (evalRes && evalRes.data) {
      return {
        pageId: this.activePageId,
        path: evalRes.path || this.currentPage,
        data: evalRes.data,
        components: [],
      }
    }
    const snapshots = await this.sendHostCommand({ type: 'snapshotPageState' }) as Array<{
      pageId: string
      path: string
      data: Record<string, unknown>
    }>
    const hit = Array.isArray(snapshots)
      ? (snapshots.find((s) => s.pageId === this.activePageId) ?? snapshots.at(-1))
      : null
    if (!hit) return null
    return {
      pageId: hit.pageId,
      path: hit.path,
      data: hit.data ?? {},
      components: [],
    }
  }

  async setAppData(target: { nodeId?: string; patch: Record<string, unknown> }): Promise<AppDataPanelSnapshot | null> {
    await this.evalInService('setAppData', target)
    return this.getAppData()
  }

  getNetworkState(): { records: NetworkRecord[]; mocks: NetworkMockRule[]; throttle: NetworkThrottleProfile; urlCheck: boolean } {
    return this.networkProxy.getState()
  }

  clearNetwork(): void {
    this.networkProxy.clearRecords()
  }

  setNetworkThrottle(profile: NetworkThrottleProfile): void {
    this.networkProxy.setThrottle(profile)
    this.pushSnapshot()
  }

  saveNetworkMock(rule: Omit<NetworkMockRule, 'id'> & { id?: string }): NetworkMockRule[] {
    return this.networkProxy.saveMock(rule)
  }

  deleteNetworkMock(ruleId: string): NetworkMockRule[] {
    return this.networkProxy.deleteMock(ruleId)
  }

  getStorageSnapshot(): StoragePanelSnapshot {
    return this.storageStore.getPanelSnapshot(this.virtualFs.listSandboxFiles())
  }

  setStorageItem(key: string, valueJson: string): StoragePanelSnapshot {
    let parsed: unknown = valueJson
    try {
      parsed = JSON.parse(valueJson)
    } catch {
      parsed = valueJson
    }
    this.storageStore.set(key, parsed)
    return this.getStorageSnapshot()
  }

  removeStorageItem(key: string): StoragePanelSnapshot {
    this.storageStore.remove(key)
    return this.getStorageSnapshot()
  }

  clearStorage(): StoragePanelSnapshot {
    this.storageStore.clear()
    return this.getStorageSnapshot()
  }

  async startTrace(): Promise<TracePanelSnapshot> {
    this.traceRecording = true
    this.pushSnapshot()
    this.skylineWorker?.postMessage({ type: 'traceSetEnabled', enabled: true })
    await this.sendHostCommand({ type: 'startTrace' }).catch(() => {})
    return this.getTraceState()
  }

  async stopTrace(): Promise<TracePanelSnapshot> {
    this.traceRecording = false
    this.pushSnapshot()
    const skylineSpans = await this.callSkylineWorker<unknown[]>({ type: 'traceDrain' }).catch(() => [])
    this.skylineWorker?.postMessage({ type: 'traceSetEnabled', enabled: false })
    if (Array.isArray(skylineSpans) && skylineSpans.length > 0 && this.hostCore) {
      this.hostCore.handleEvent({ type: 'traceSpans', lane: 'skyline-core', spans: skylineSpans }, Date.now())
    }
    await this.sendHostCommand({ type: 'stopTrace' }).catch(() => {})
    const exported = this.hostCore?.exportTraceJson() ?? { traceEvents: [] }
    this.lastTraceSummary = summarizeTraceExport(exported)
    await fsPromises.mkdir(this.tracesDir, { recursive: true })
    const fileName = `desktop-trace-${Date.now()}.perfetto.json`
    await fsPromises.writeFile(path.join(this.tracesDir, fileName), JSON.stringify(exported, null, 2), 'utf8')
    return this.getTraceState()
  }

  getTraceState(): TracePanelSnapshot {
    const files: TraceFileEntry[] = []
    if (fs.existsSync(this.tracesDir)) {
      for (const name of fs.readdirSync(this.tracesDir)) {
        if (!name.endsWith('.perfetto.json')) continue
        const full = path.join(this.tracesDir, name)
        try {
          const st = fs.statSync(full)
          files.push({ name, filePath: full, sizeBytes: st.size, mtimeMs: st.mtimeMs })
        } catch {
          // Ignore deleted file.
        }
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    }
    return {
      recording: this.traceRecording,
      files,
      ...(this.lastTraceSummary ? { lastSummary: this.lastTraceSummary } : {}),
    }
  }

  async readTraceFile(fileName: string): Promise<string> {
    if (!fileName || fileName.includes('/') || fileName.includes('..')) {
      throw new Error('Invalid trace filename')
    }
    return fsPromises.readFile(path.join(this.tracesDir, fileName), 'utf8')
  }

  getSensorState(): SensorSimulationState {
    return { ...this.sensorState }
  }

  updateSensorState(patch: Partial<SensorSimulationState>): SensorSimulationState {
    const prevTheme = this.sensorState.theme
    const prevNet = this.sensorState.networkType
    const prevKb = this.sensorState.keyboardHeight
    this.sensorState = { ...this.sensorState, ...patch }
    this.pushSystemSnapshotToService()
    if (patch.theme && patch.theme !== prevTheme) {
      void this.sendHostCommand({
        type: 'emitEvent',
        name: 'themeChange',
        payload: { theme: patch.theme },
      }).catch(() => {})
    }
    if (patch.networkType && patch.networkType !== prevNet) {
      void this.sendHostCommand({
        type: 'emitEvent',
        name: 'networkStatusChange',
        payload: {
          isConnected: patch.networkType !== 'none',
          networkType: patch.networkType,
        },
      }).catch(() => {})
    }
    if (patch.keyboardHeight !== undefined && patch.keyboardHeight !== prevKb) {
      const wc = this.guestWebContents.get(this.activePageId)
      if (wc && !wc.isDestroyed()) {
        wc.send(DESKTOP_IPC.renderHostEvent, {
          name: 'keyboardHeightChange',
          payload: { height: patch.keyboardHeight, duration: 0.25 },
        })
      }
    }
    return this.getSensorState()
  }

  // --- Automation helpers ---

  async captureScreenshot(): Promise<Buffer> {
    const img = await this.workbenchWindow.webContents.capturePage()
    return img.toPNG()
  }

  async simulateTap(x: number, y: number): Promise<void> {
    const page = this.pages.find((p) => p.pageId === this.activePageId)
    if (page?.renderer === 'skyline') {
      const ts = Math.round(performance.now() * 1000)
      this.skylineSendPointer({ pageId: this.activePageId, phase: 2, x, y, scrollDx: 0, scrollDy: 0, signalKind: 0, timestampUs: ts })
      await new Promise((r) => setTimeout(r, 30))
      this.skylineSendPointer({ pageId: this.activePageId, phase: 1, x, y, scrollDx: 0, scrollDy: 0, signalKind: 0, timestampUs: ts + 30_000 })
      return
    }
    const wc = this.guestWebContents.get(this.activePageId)
    if (wc && !wc.isDestroyed()) {
      wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
      await new Promise((r) => setTimeout(r, 20))
      wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
    }
  }

  async simulateInputText(text: string): Promise<void> {
    const page = this.pages.find((p) => p.pageId === this.activePageId)
    if (page?.renderer === 'skyline') {
      this.skylineSendTextInput(
        JSON.stringify({
          method: 'TextInputClient.updateEditingState',
          args: [1, { text, selectionBase: text.length, selectionExtent: text.length, composingBase: -1, composingExtent: -1 }],
        }),
      )
      return
    }
    const wc = this.guestWebContents.get(this.activePageId)
    if (wc && !wc.isDestroyed()) {
      await wc.insertText(text)
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer)
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    this.watcher?.close()
    this.watcher = null
    await this.lanServer?.stop().catch(() => {})
    this.lanServer = null
    this.devtoolsDock.dispose()
    await this.teardownRuntimeOnly()
    await fsPromises.rm(this.outputDir, { recursive: true, force: true }).catch(() => {})
  }

  // --- Private Runtime Boot & Action Execution ---

  private applyCompileOutput(result: CompileResult): void {
    const errs = result.diagnostics.filter((d) => d.severity === 'error')
    this.buildErrors = errs.map((e) => `${e.file ? `${e.file}: ` : ''}${e.message}`)
    this.manifest = result.manifest
    for (const diag of result.diagnostics) {
      if (diag.severity === 'error' || diag.severity === 'warning') {
        this.appendDiagnostic({
          code: diag.code ?? 'COMPILER',
          source: 'host',
          severity: diag.severity,
          message: `${diag.file ? `${diag.file}: ` : ''}${diag.message}`,
          timestamp: Date.now(),
        })
      }
    }
    if (this.manifest) {
      const details = this.getProjectDetails()
      const summary = details.skylinePages > 0 && details.webviewPages > 0
        ? `Hybrid (${details.webviewPages} WebView + ${details.skylinePages} Skyline)`
        : details.skylinePages > 0
          ? `Skyline (${details.skylinePages} pages)`
          : `WebView (${details.webviewPages} pages)`
      this.onProjectMetaUpdated({
        name: this.config.projectName,
        appId: this.config.appId,
        rendererSummary: summary,
      })
    }
  }

  private resolveLaunchTarget(): { initialPath: string; scene: number; query: Record<string, string> } {
    const firstPage = this.manifest?.pages?.[0]?.path ?? 'pages/index/index'
    const cond = this.config.compileConditions.find((c) => c.id === this.activeConditionId)
    if (!cond) {
      return { initialPath: firstPage, scene: 1001, query: {} }
    }
    const queryObj: Record<string, string> = {}
    const params = new URLSearchParams(cond.query)
    params.forEach((v, k) => {
      queryObj[k] = v
    })
    const querySuffix = cond.query ? `?${cond.query}` : ''
    return {
      initialPath: `${cond.pathName}${querySuffix}`,
      scene: cond.scene,
      query: queryObj,
    }
  }

  private async bootRuntime(): Promise<void> {
    if (!this.manifest || this.disposed) return
    this.status = 'connecting'
    this.errorText = ''
    this.navigationOverrides.clear()
    this.pages = []
    this.pageStack = []
    this.tabBar = null
    this.activePageId = ''
    this.currentPage = ''
    this.lifecycle = []
    this.debuggerPaused = null
    this.pushSnapshot()

    // 1. Spawn isolated Skyline utilityProcess
    this.spawnSkylineUtilityProcess()

    // 2. Spawn Hidden Service WebContents (Plan A)
    const servicePreloadPath = path.join(desktopRoot, 'dist/preload-cjs/service.cjs')
    const serviceWin = new this.electron.BrowserWindow({
      show: false,
      width: 400,
      height: 300,
      webPreferences: {
        partition: this.partition,
        preload: servicePreloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })
    this.serviceWindow = serviceWin
    this.serviceReady = false

    // 3. Instantiate WasmHostCore in Main
    const launch = this.resolveLaunchTarget()
    const baseInitialPath = launch.initialPath.split('?')[0] || this.manifest.pages[0]?.path || ''
    this.currentPage = baseInitialPath
    this.hostCore = await createDesktopHostCore({
      appId: this.config.appId,
      manifest: this.manifest,
      initialPath: launch.initialPath,
      maxPageStack: 10,
    })

    // 4. Load Service runtime HTML over tinyapp://app/__host__/service.html
    this.pushSystemSnapshotToService()
    await serviceWin.loadURL('tinyapp://app/__host__/service.html')
    this.pushSystemSnapshotToService()
    if (this.skylineWorker && !serviceWin.isDestroyed()) {
      const { port1, port2 } = new this.electron.MessageChannelMain()
      this.skylineWorker.postMessage({ type: 'attachServicePort' }, [port2])
      serviceWin.webContents.postMessage(DESKTOP_IPC.serviceSkylinePort, null, [port1])
    }
    this.handleServiceReady()

    // Attach Embedded Chromium DevTools to the new Service WebContents
    this.devtoolsDock.monitorServiceDebugger(serviceWin.webContents as DevToolsInspectableWebContents)
    if (this.devtoolsDock.getTargetId() === 'service') {
      this.devtoolsDock.attachTarget('service', serviceWin.webContents as DevToolsInspectableWebContents)
    }

    // 5. Kick off HostCore state machine
    const initialActions = this.hostCore.start(Date.now())
    this.executeHostActions(initialActions)
    this.status = 'running'
    this.pushSnapshot()
  }

  private spawnSkylineUtilityProcess(): void {
    const workerEntry = path.join(desktopRoot, 'dist/utility/skyline-worker.js')
    const flutter = resolveMacOsFlutterArtifacts()
    const child = this.electron.utilityProcess.fork(workerEntry, [], {
      serviceName: `tiny-skyline-${this.sessionId}`,
      env: {
        ...process.env,
        ...(flutter.engineLibPath ? { TINY_FLUTTER_ENGINE_LIB: flutter.engineLibPath } : {}),
        ...(flutter.icuDataPath ? { TINY_FLUTTER_ICU_DATA: flutter.icuDataPath } : {}),
        ...(flutter.flutterAssetsPath ? { TINY_FLUTTER_ASSETS: flutter.flutterAssetsPath } : {}),
        TINY_SKYLINE_APP_ROOT: this.config.sourceDir,
        TINY_SKYLINE_APP_ID: this.config.appId,
      },
    })
    this.skylineWorker = child

    child.on('message', (msg: any) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'frameReady' && msg.notice) {
        const notice = msg.notice as DesktopSkylineFrameNotice
        this.skylineShm = { shmPath: notice.shmPath, slotCapacityBytes: notice.slotCapacityBytes }
        this.sendToWorkbench(DESKTOP_IPC.skylineFrameReady, notice)
        if (this.activePageId && this.skylineCanvasPages.has(this.activePageId)) {
          const now = Date.now()
          if (now - this.lastCanvasRectsSyncMs >= 48) {
            this.lastCanvasRectsSyncMs = now
            const targetPid = this.activePageId
            void this.callSkylineWorker<{ pageId: string; scrollTop: number; rects: Record<string, WxmlBoxRect> }>({
              type: 'getCanvasRects',
              pageId: targetPid,
            }).then((rectInfo) => {
              if (rectInfo?.rects) {
                this.sendToWorkbench(DESKTOP_IPC.skylineCanvasRects, rectInfo)
              }
            })
          }
        }
        return
      }
      if (msg.type === 'imeNotice' && msg.ime) {
        this.sendToWorkbench(DESKTOP_IPC.skylineImeNotice, msg.ime as DesktopSkylineImeNotice)
        return
      }
      if (msg.type === 'navigateBack') {
        void this.back(1).catch(() => {})
        return
      }
      if (msg.type === 'renderFrame' && typeof msg.pageId === 'string' && typeof msg.frame === 'string') {
        if (this.hostCore) {
          const actions = this.hostCore.handleEvent(
            { type: 'renderFrame', pageId: msg.pageId, frame: msg.frame },
            Date.now(),
          )
          this.executeHostActions(actions)
        }
        return
      }
      if (msg.type === 'rpcReply' && typeof msg.rpcId === 'number') {
        const resolve = this.skylineRpcWaiters.get(msg.rpcId)
        if (resolve) {
          this.skylineRpcWaiters.delete(msg.rpcId)
          resolve(msg.result)
        }
      }
    })

    child.postMessage({ type: 'configureSession', outputDir: this.outputDir })
  }

  private callSkylineWorker<T = any>(cmd: SkylineWorkerCommand): Promise<T> {
    if (!this.skylineWorker) return Promise.resolve(null as T)
    const rpcId = this.nextSkylineRpcId++
    return new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        if (this.skylineRpcWaiters.delete(rpcId)) {
          resolve(null as T)
        }
      }, 6000)
      this.skylineRpcWaiters.set(rpcId, (res) => {
        clearTimeout(timer)
        resolve(res as T)
      })
      this.skylineWorker.postMessage({ ...cmd, rpcId })
    })
  }

  private executeHostActions(actions: HostCoreAction[]): void {
    let shouldPushSnapshot = false
    for (const action of actions) {
      switch (action.type) {
        case 'sendServiceFrame': {
          const raw = JSON.stringify(action.frame)
          if (this.serviceWindow && !this.serviceWindow.isDestroyed() && this.serviceReady) {
            this.serviceWindow.webContents.send(DESKTOP_IPC.serviceReceiveFrame, raw)
          } else {
            this.queuedServiceFrames.push(raw)
          }
          break
        }
        case 'createPage': {
          const renderer: DesktopRendererKind = action.renderer === 'skyline' ? 'skyline' : 'webview'
          const renderUrl = renderer === 'webview'
            ? `tinyapp://app/__host__/render.html?app=${encodeURIComponent(this.config.appId)}&pageId=${encodeURIComponent(action.pageId)}`
            : undefined
          const existingIdx = this.pages.findIndex((p) => p.pageId === action.pageId)
          const entry: DesktopPageEntry = {
            pageId: action.pageId,
            path: action.path,
            visible: false,
            renderer,
            ...(renderUrl ? { renderUrl } : {}),
          }
          if (existingIdx >= 0) this.pages[existingIdx] = entry
          else this.pages.push(entry)

          if (renderer === 'skyline') {
            const vp = this.getLogicalPageViewport(action.path)
            void this.callSkylineWorker<{ shmPath: string; slotCapacityBytes: number }>({
              type: 'ensurePage',
              pageId: action.pageId,
              width: vp.width,
              height: vp.height,
              dpr: vp.dpr,
            }).then((info) => {
              if (info?.shmPath) this.skylineShm = info
              this.pushSnapshot()
              if (this.hostCore) {
                const nextActions = this.hostCore.handleEvent(
                  { type: 'pageReady', pageId: action.pageId },
                  Date.now(),
                )
                this.executeHostActions(nextActions)
              }
            })
          }
          shouldPushSnapshot = true
          break
        }
        case 'sendRenderFrame': {
          const raw = JSON.stringify(action.frame)
          const page = this.pages.find((p) => p.pageId === action.pageId)
          if (page?.renderer === 'skyline') {
            this.skylineWorker?.postMessage({
              type: 'bridgeFrame',
              pageId: action.pageId,
              frame: raw,
            })
          } else {
            const wc = this.guestWebContents.get(action.pageId)
            if (wc && !wc.isDestroyed() && this.readyGuestPages.has(action.pageId)) {
              wc.send(DESKTOP_IPC.renderReceiveFrame, raw)
            } else {
              const q = this.pendingGuestFrames.get(action.pageId) ?? []
              q.push(raw)
              this.pendingGuestFrames.set(action.pageId, q)
            }
          }
          break
        }
        case 'activatePage': {
          this.activePageId = action.pageId
          this.refreshing = false
          if (this.refreshTimer) {
            clearTimeout(this.refreshTimer)
            this.refreshTimer = null
          }
          for (const p of this.pages) {
            p.visible = p.pageId === action.pageId
            if (p.visible) this.currentPage = p.path
          }
          const active = this.pages.find((p) => p.pageId === action.pageId)
          if (active?.renderer === 'skyline') {
            const vp = this.getLogicalPageViewport(active.path)
            void this.callSkylineWorker({ type: 'resize', width: vp.width, height: vp.height, dpr: vp.dpr })
            void this.callSkylineWorker({ type: 'focusPage', pageId: action.pageId })
          }
          this.pushSystemSnapshotToService()
          shouldPushSnapshot = true
          break
        }
        case 'destroyPage': {
          const victim = this.pages.find((p) => p.pageId === action.pageId)
          this.pages = this.pages.filter((p) => p.pageId !== action.pageId)
          this.readyGuestPages.delete(action.pageId)
          this.pendingGuestFrames.delete(action.pageId)
          this.skylineCanvasPages.delete(action.pageId)
          const wc = this.guestWebContents.get(action.pageId)
          if (wc) {
            this.wcIdToPageId.delete(wc.id)
            this.guestWebContents.delete(action.pageId)
          }
          if (victim?.renderer === 'skyline') {
            void this.callSkylineWorker({ type: 'destroyPage', pageId: action.pageId })
          }
          shouldPushSnapshot = true
          break
        }
        case 'updateUIState': {
          this.applyRuntimeUiState(action.state)
          shouldPushSnapshot = true
          break
        }
        case 'commandResult': {
          const waiters = this.commandWaiters.get(action.command)
          if (waiters && waiters.length > 0) {
            const resolve = waiters.shift()!
            if (waiters.length === 0) this.commandWaiters.delete(action.command)
            resolve(action.result)
          }
          break
        }
        case 'platformCall': {
          void this.handleAsyncPlatformCall(action.requestId, action.method, action.params ?? {}, action.pageId)
          break
        }
        case 'renderHostRequest': {
          void this.handleRenderHostRequest(action.requestId, action.pageId, action.method, action.payload)
          break
        }
        case 'diagnostic': {
          const normalized = normalizeTransportDiagnostic(action.payload, action.level as any)
          this.recordDiagnostic(normalized)
          shouldPushSnapshot = true
          break
        }
        default:
          break
      }
    }
    if (shouldPushSnapshot) {
      this.pushSnapshot()
    }
  }

  private applyRuntimeUiState(state: Record<string, any>): void {
    const isDiagnosticEnvelope = Boolean(
      state.code === 'RUNTIME_STATE' && state.details && typeof state.details === 'object',
    )
    const data = isDiagnosticEnvelope
      ? (state.details as Record<string, any>)
      : state

    // HostCore's `emit_ui_state` reports `pageStack` as canonical pageIds, whereas
    // Service `RUNTIME_STATE.details.pageStack` reports route paths. Keep `this.pageStack`
    // strictly as canonical pageIds so UI stack & transition tracking stay consistent.
    if (!isDiagnosticEnvelope && Array.isArray(data.pageStack)) {
      this.pageStack = data.pageStack.map(String)
    }
    if (typeof data.path === 'string' && data.path) {
      this.currentPage = data.path
    } else if (typeof data.currentPage === 'string' && data.currentPage) {
      this.currentPage = data.currentPage
    }
    if (Array.isArray(data.pages)) {
      const nonCachedIds: string[] = []
      for (const sp of data.pages as Array<Record<string, any>>) {
        const pid = String(sp.pageId ?? '')
        if (!pid) continue
        const pathStr = String(sp.path ?? '')
        const renderer: DesktopRendererKind = this.manifest
          ? (resolvePageRenderer(this.manifest, pathStr) as DesktopRendererKind)
          : 'webview'
        const existing = this.pages.find((p) => p.pageId === pid)
        if (existing) {
          existing.path = pathStr || existing.path
          existing.visible = Boolean(sp.visible)
          existing.cached = Boolean(sp.cached)
        } else {
          this.pages.push({
            pageId: pid,
            path: pathStr,
            visible: Boolean(sp.visible),
            cached: Boolean(sp.cached),
            renderer,
            ...(renderer === 'webview'
              ? { renderUrl: `tinyapp://app/__host__/render.html?app=${encodeURIComponent(this.config.appId)}&pageId=${encodeURIComponent(pid)}` }
              : {}),
          })
        }
        if (!sp.cached) nonCachedIds.push(pid)
        if (sp.visible) this.activePageId = pid
      }
      if (this.pageStack.length === 0 && nonCachedIds.length > 0) {
        this.pageStack = nonCachedIds
      }
    }
    if ('tabBar' in data) {
      const prevVisible = Boolean(this.tabBar?.visible)
      const prevPosition = this.tabBar?.position
      this.tabBar = data.tabBar && typeof data.tabBar === 'object'
        ? (data.tabBar as SimulatorTabBarState)
        : null
      if (
        prevVisible !== Boolean(this.tabBar?.visible)
        || prevPosition !== this.tabBar?.position
      ) {
        this.pushSystemSnapshotToService()
      }
    }
  }

  private recordDiagnostic(diag: RuntimeDiagnostic): void {
    this.appendDiagnostic(diag)
    if (diag.code === 'RUNTIME_STATE' && diag.details && typeof diag.details === 'object') {
      this.applyRuntimeUiState(diag.details as Record<string, any>)
    }
    if (diag.code === 'PULL_DOWN_REFRESH_STARTED') {
      this.refreshing = true
      if (this.refreshTimer) clearTimeout(this.refreshTimer)
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null
        this.refreshing = false
        this.pushSnapshot()
      }, 15000)
    }
    if (diag.code === 'PULL_DOWN_REFRESH_STOPPED') {
      if (this.refreshTimer) clearTimeout(this.refreshTimer)
      this.refreshTimer = null
      this.refreshing = false
    }
    if (diag.code === 'PAGE_LIFECYCLE' && diag.details && typeof diag.details === 'object') {
      const d = diag.details as Record<string, any>
      if (d.phase === 'onPullDownRefresh') {
        this.refreshing = true
        if (this.refreshTimer) clearTimeout(this.refreshTimer)
        this.refreshTimer = setTimeout(() => {
          this.refreshTimer = null
          this.refreshing = false
          this.pushSnapshot()
        }, 15000)
      }
      if (d.phase && d.pageId && d.path) {
        this.lifecycle = [
          ...this.lifecycle,
          {
            sequence: Number(d.sequence ?? this.lifecycle.length + 1),
            phase: String(d.phase),
            pageId: String(d.pageId),
            path: String(d.path),
            visible: Boolean(d.visible),
            timestamp: diag.timestamp,
          },
        ].slice(-300)
      }
    }
  }

  private appendDiagnostic(diag: RuntimeDiagnostic): void {
    this.diagnostics = [...this.diagnostics, diag].slice(-500)
  }

  private dispatchSyncPlatformCall(method: string, params: Record<string, any>): unknown {
    if (method === 'system.info') return this.buildSystemInfo()
    if (method === 'system.menuButton') {
      return previewMenuButtonRect(resolvePreviewDevice(this.deviceId, this.orientation))
    }
    if (method === 'account.info') {
      return { miniProgram: { appId: this.config.appId, envVersion: 'develop', version: '0.0.1' } }
    }
    if (method === 'battery.infoSync') {
      return { level: 100, isCharging: true }
    }
    if (method === 'storage.get') return this.storageStore.get(String(params.key ?? ''))
    if (method === 'storage.set') {
      return this.storageStore.set(
        String(params.key ?? ''),
        params.value !== undefined ? params.value : params.data,
      )
    }
    if (method === 'storage.remove') return this.storageStore.remove(String(params.key ?? ''))
    if (method === 'storage.clear') return this.storageStore.clear()
    if (method === 'storage.info') return this.storageStore.info()
    if (method === 'storage.batchGet') return this.storageStore.batchGet(Array.isArray(params.keyList) ? params.keyList : [])
    if (method === 'storage.batchSet') return this.storageStore.batchSet(Array.isArray(params.kvList) ? params.kvList : [])
    if (method.startsWith('fs.')) return this.virtualFs.handleFsCallSync(method, params)
    return {}
  }

  private async handleAsyncPlatformCall(
    requestId: string,
    method: string,
    params: Record<string, any>,
    _pageId?: string,
  ): Promise<void> {
    if (!this.hostCore) return
    try {
      const result = await this.executeAsyncPlatformMethod(method, params)
      const actions = this.hostCore.handleEvent(
        { type: 'platformResult', requestId, result: result ?? {} },
        Date.now(),
      )
      this.executeHostActions(actions)
    } catch (err) {
      const actions = this.hostCore.handleEvent(
        { type: 'platformResult', requestId, error: err instanceof Error ? err.message : String(err) },
        Date.now(),
      )
      this.executeHostActions(actions)
    }
  }

  private async executeAsyncPlatformMethod(method: string, params: Record<string, any>): Promise<unknown> {
    if (
      method.startsWith('system.')
      || method.startsWith('storage.')
      || method.startsWith('fs.')
      || method === 'account.info'
    ) {
      return this.dispatchSyncPlatformCall(method, params)
    }

    switch (method) {
      case 'network.request':
        return this.networkProxy.executeRequest(params)
      case 'network.download':
        return this.networkProxy.executeDownload(params)
      case 'network.abortTask':
        this.networkProxy.abortTask(String(params.taskId ?? ''))
        return {}
      case 'network.type':
        return { networkType: this.sensorState.networkType }
      case 'location.get':
      case 'location.fuzzy':
        return {
          latitude: this.sensorState.latitude,
          longitude: this.sensorState.longitude,
          speed: 0,
          accuracy: this.sensorState.accuracy,
          altitude: 0,
          verticalAccuracy: 0,
          horizontalAccuracy: this.sensorState.accuracy,
        }
      case 'clipboard.get':
        return { data: this.electron.clipboard.readText() }
      case 'clipboard.set':
        this.electron.clipboard.writeText(String(params.data ?? ''))
        return {}
      case 'battery.get':
        return { level: 100, isCharging: true }
      case 'navigation.title':
        this.applyNavigationOverride('title', params)
        return { errMsg: 'setNavigationBarTitle:ok' }
      case 'navigation.color':
        this.applyNavigationOverride('color', params)
        return { errMsg: 'setNavigationBarColor:ok' }
      case 'navigation.loading': {
        const visible = Boolean(params.visible ?? params.loading)
        this.applyNavigationOverride('loading', { visible })
        return { errMsg: visible ? 'showNavigationBarLoading:ok' : 'hideNavigationBarLoading:ok' }
      }
      case 'navigation.topBarText':
        this.applyNavigationOverride('topBarText', params)
        return { errMsg: 'setTopBarText:ok' }
      case 'page.backgroundColor':
        this.applyNavigationOverride('background', params)
        return { errMsg: 'setBackgroundColor:ok' }
      case 'page.backgroundTextStyle':
        this.applyNavigationOverride('backgroundTextStyle', params)
        return { errMsg: 'setBackgroundTextStyle:ok' }
      case 'page.hideHomeButton':
        this.applyNavigationOverride('hideHomeButton', params)
        return { errMsg: 'hideHomeButton:ok' }
      case 'page.setWindowSize':
        this.applyNavigationOverride('windowSize', params)
        return { errMsg: 'setWindowSize:ok' }
      case 'page.scrollTo': {
        const active = this.pages.find((p) => p.pageId === this.activePageId)
        if (active?.renderer === 'skyline') {
          this.skylineWorker?.postMessage({
            type: 'pageScrollTo',
            pageId: active.pageId,
            scrollTop: Number(params.scrollTop ?? 0),
          })
        } else if (this.activePageId) {
          const wc = this.guestWebContents.get(this.activePageId)
          if (wc && !wc.isDestroyed()) {
            wc.send(DESKTOP_IPC.renderHostEvent, { name: 'pageScrollTo', payload: params })
          }
        }
        return { errMsg: 'pageScrollTo:ok' }
      }
      case 'page.confirmUnload': {
        const res = await this.openHostDialog({
          requestId: `dlg-${++this.evalReqSeq}`,
          kind: 'confirmUnload',
          title: '提示',
          content: String(params.message ?? '确定离开当前页面吗？'),
          showCancel: true,
          cancelText: '取消',
          confirmText: '确定',
        })
        return { confirm: Boolean(res.confirm) }
      }
      case 'page.stopPullDownRefresh':
        this.refreshing = false
        this.pushSnapshot()
        return { errMsg: 'stopPullDownRefresh:ok' }
      case 'share.menu': {
        const action = String(params.action ?? '')
        if (action === 'hideShareMenu') this.shareMenuVisible = false
        else this.shareMenuVisible = true
        this.pushSnapshot()
        return { errMsg: `${action || 'share'}:ok` }
      }
      case 'image.choose':
      case 'media.choose':
      case 'video.choose': {
        const res = await this.electron.dialog.showOpenDialog(this.workbenchWindow, {
          title: '选择模拟媒体文件',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'Media', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'mov'] }],
        })
        if (res.canceled || res.filePaths.length === 0) {
          throw new Error('chooseMedia:fail cancel')
        }
        const files = res.filePaths.map((fp) => {
          const imported = this.virtualFs.importTempFileFromHost(fp)
          const isVideo = /\.(mp4|mov)$/i.test(fp)
          return {
            tempFilePath: imported.tempFilePath,
            size: imported.size,
            fileType: isVideo ? 'video' : 'image',
          }
        })
        return {
          tempFilePaths: files.map((f) => f.tempFilePath),
          tempFiles: files,
          type: files[0]?.fileType ?? 'image',
        }
      }
      case 'device.localIP':
        return { localip: detectLanIpv4() ?? '127.0.0.1' }
      case 'toast.show':
        this.sendToWorkbench(DESKTOP_IPC.hostToastPush, {
          kind: 'toast',
          title: String(params.title ?? ''),
          icon: String(params.icon ?? 'success'),
          duration: Number(params.duration ?? 1500),
          mask: Boolean(params.mask),
        })
        return { errMsg: 'showToast:ok' }
      case 'ui.hideToast':
        this.sendToWorkbench(DESKTOP_IPC.hostToastPush, { kind: 'hide' })
        return { errMsg: 'hideToast:ok' }
      case 'ui.loading':
        this.sendToWorkbench(DESKTOP_IPC.hostToastPush, {
          kind: 'loading',
          title: String(params.title ?? '加载中'),
          mask: Boolean(params.mask),
        })
        return { errMsg: 'showLoading:ok' }
      case 'ui.hideLoading':
        this.sendToWorkbench(DESKTOP_IPC.hostToastPush, { kind: 'hide' })
        return { errMsg: 'hideLoading:ok' }
      case 'keyboard.hide':
      case 'device.vibrate':
      case 'device.keepScreenOn':
        return {}
      case 'ui.modal': {
        const res = await this.openHostDialog({
          requestId: `dlg-${++this.evalReqSeq}`,
          kind: 'modal',
          title: String(params.title ?? ''),
          content: String(params.content ?? ''),
          showCancel: params.showCancel !== false,
          cancelText: String(params.cancelText ?? '取消'),
          confirmText: String(params.confirmText ?? '确定'),
          ...(typeof params.cancelColor === 'string' ? { cancelColor: params.cancelColor } : {}),
          ...(typeof params.confirmColor === 'string' ? { confirmColor: params.confirmColor } : {}),
        })
        return {
          confirm: Boolean(res.confirm),
          cancel: Boolean(res.cancel),
          errMsg: 'showModal:ok',
        }
      }
      case 'ui.actionSheet': {
        const items = Array.isArray(params.itemList) ? params.itemList.map(String) : []
        const res = await this.openHostDialog({
          requestId: `dlg-${++this.evalReqSeq}`,
          kind: 'actionSheet',
          ...(typeof params.alertText === 'string' ? { alertText: params.alertText } : {}),
          itemList: items,
          ...(typeof params.itemColor === 'string' ? { itemColor: params.itemColor } : {}),
        })
        if (res.cancel) {
          throw new Error('showActionSheet:fail cancel')
        }
        return { tapIndex: Number(res.tapIndex ?? 0), errMsg: 'showActionSheet:ok' }
      }
      default:
        return {}
    }
  }

  private openHostDialog(req: DesktopHostDialogRequest): Promise<Record<string, unknown>> {
    if (!this.workbenchWindow || this.workbenchWindow.isDestroyed() || process.env.TINY_DESKTOP_HEADLESS === '1') {
      return Promise.resolve(req.kind === 'actionSheet' ? { tapIndex: 0 } : { confirm: true, cancel: false })
    }
    return new Promise((resolve) => {
      this.dialogWaiters.set(req.requestId, resolve)
      this.sendToWorkbench(DESKTOP_IPC.hostDialogPush, req)
    })
  }

  private async handleRenderHostRequest(
    requestId: string,
    _pageId: string,
    method: string,
    rawPayload: unknown,
  ): Promise<void> {
    if (!this.hostCore) return
    const payload = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as Record<string, any>
    let result: unknown = { status: 'ok' }

    switch (method) {
      case 'showPicker': {
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined
        if (sessionId) this.pickerColumnEvents.set(sessionId, [])
        const pickerReq: DesktopHostPickerRequest = {
          requestId,
          mode: String(payload.mode ?? 'selector'),
          ...(sessionId ? { sessionId } : {}),
          ...(Array.isArray(payload.range) ? { range: payload.range } : {}),
          ...(typeof payload.rangeKey === 'string' ? { rangeKey: payload.rangeKey } : {}),
          value: payload.value,
          ...(typeof payload.start === 'string' ? { start: payload.start } : {}),
          ...(typeof payload.end === 'string' ? { end: payload.end } : {}),
          ...(typeof payload.fields === 'string' ? { fields: payload.fields } : {}),
          ...(typeof payload.headerText === 'string' ? { headerText: payload.headerText } : {}),
          ...(typeof payload.customItem === 'string' ? { customItem: payload.customItem } : {}),
          ...(typeof payload.level === 'string' ? { level: payload.level } : {}),
        }
        result = await new Promise<DesktopHostPickerResult>((resolve) => {
          this.pickerWaiters.set(requestId, resolve)
          this.sendToWorkbench(DESKTOP_IPC.pickerShowPush, pickerReq)
        })
        if (sessionId) this.pickerColumnEvents.delete(sessionId)
        break
      }
      case 'updatePicker': {
        this.sendToWorkbench(DESKTOP_IPC.pickerUpdatePush, payload)
        result = { status: 'ok' }
        break
      }
      case 'pollPicker': {
        const sid = String(payload.sessionId ?? '')
        const events = this.pickerColumnEvents.get(sid) ?? []
        if (events.length > 0) this.pickerColumnEvents.set(sid, [])
        result = { events }
        break
      }
      case 'navigation.title':
        this.applyNavigationOverride('title', payload)
        break
      case 'navigation.color':
        this.applyNavigationOverride('color', payload)
        break
      case 'navigation.loading':
        this.applyNavigationOverride('loading', { visible: Boolean(payload.loading ?? payload.visible) })
        break
      case 'page.backgroundColor':
        this.applyNavigationOverride('background', payload)
        break
      case 'page.backgroundTextStyle':
        this.applyNavigationOverride('backgroundTextStyle', payload)
        break
      case 'page.orientation': {
        const orient = String(payload.orientation ?? '')
        if (orient === 'landscape' || orient === 'portrait') {
          if (this.orientation !== orient) {
            this.orientation = orient
            const vp = this.getLogicalPageViewport()
            if (this.skylineWorker) {
              void this.callSkylineWorker({ type: 'resize', width: vp.width, height: vp.height, dpr: vp.dpr })
            }
            this.pushSystemSnapshotToService()
            this.pushSnapshot()
            void this.sendHostCommand({ type: 'resize', width: vp.width, height: vp.height }).catch(() => {})
          }
        }
        break
      }
      default:
        break
    }

    if (!this.hostCore) return
    const actions = this.hostCore.handleEvent(
      { type: 'renderHostResult', requestId, result },
      Date.now(),
    )
    this.executeHostActions(actions)
  }

  private applyNavigationOverride(
    kind: 'title' | 'color' | 'loading' | 'topBarText' | 'background' | 'backgroundTextStyle' | 'hideHomeButton' | 'windowSize',
    params: Record<string, any>,
  ): void {
    const page = this.normalizePagePath(this.currentPage)
    if (!page) return
    const cur = { ...(this.navigationOverrides.get(page) ?? {}) }
    if (kind === 'title' && typeof params.title === 'string') {
      cur.title = params.title
    } else if (kind === 'color') {
      if (typeof params.backgroundColor === 'string' && params.backgroundColor) cur.backgroundColor = params.backgroundColor
      const front = String(params.frontColor ?? '').toLowerCase()
      if (front === '#ffffff') cur.textStyle = 'white'
      else if (front === '#000000') cur.textStyle = 'black'
    } else if (kind === 'loading') {
      cur.loading = Boolean(params.visible ?? params.loading)
    } else if (kind === 'topBarText') {
      cur.topBarText = String(params.text ?? '')
    } else if (kind === 'background') {
      const bg = (typeof params.backgroundColor === 'string' && params.backgroundColor.trim())
        ? params.backgroundColor.trim()
        : ''
      const bgTop = (typeof params.backgroundColorTop === 'string' && params.backgroundColorTop.trim())
        ? params.backgroundColorTop.trim()
        : ''
      const bgBottom = (typeof params.backgroundColorBottom === 'string' && params.backgroundColorBottom.trim())
        ? params.backgroundColorBottom.trim()
        : ''
      if (bgTop) cur.backgroundColorTop = bgTop
      if (bgBottom) cur.backgroundColorBottom = bgBottom
      const effectiveBg = bg || bgTop
      if (effectiveBg) {
        cur.pageBackground = effectiveBg
        const wc = this.guestWebContents.get(this.activePageId)
        if (wc && !wc.isDestroyed()) {
          wc.send(DESKTOP_IPC.renderHostEvent, {
            name: 'pageBehavior',
            payload: { backgroundColor: effectiveBg },
          })
        }
      }
    } else if (kind === 'backgroundTextStyle') {
      cur.backgroundTextStyle = params.textStyle === 'light' ? 'light' : 'dark'
    } else if (kind === 'hideHomeButton') {
      cur.homeHidden = true
    } else if (kind === 'windowSize') {
      const w = Number(params.width ?? 0)
      const h = Number(params.height ?? 0)
      if (w > 0 && h > 0) cur.windowSize = { width: w, height: h }
    }
    this.navigationOverrides.set(page, cur)
    this.pushSnapshot()
  }

  private normalizePagePath(raw: string): string {
    return String(raw || '').split('?')[0]!.replace(/^\/+/, '')
  }

  private computeNavigationState(pagePath: string): DesktopSessionSnapshot['navigation'] {
    const cleanPath = this.normalizePagePath(pagePath)
    const isDark = this.sensorState.theme === 'dark'
    const appCfg = this.manifest?.app?.configuration as { effective?: Record<string, any>; darkEffective?: Record<string, any> } | undefined
    const globalWin = ((isDark && appCfg?.darkEffective ? appCfg.darkEffective : appCfg?.effective)?.window ?? {}) as Record<string, any>
    const pageEntry = this.manifest?.pages.find((p) => this.normalizePagePath(p.path) === cleanPath)
    const pageCfg = pageEntry?.configuration as { effective?: Record<string, any>; darkEffective?: Record<string, any> } | undefined
    const pageWin = ((isDark && pageCfg?.darkEffective ? pageCfg.darkEffective : pageCfg?.effective) ?? {}) as Record<string, any>
    const merged = { ...globalWin, ...pageWin }
    const custom = merged.navigationStyle === 'custom'
    const base: DesktopSessionSnapshot['navigation'] = {
      title: String(merged.navigationBarTitleText ?? this.config.projectName),
      backgroundColor: String(merged.navigationBarBackgroundColor ?? '#ffffff'),
      textStyle: merged.navigationBarTextStyle === 'white' ? 'white' : 'black',
      custom,
      pageBackground: String(merged.backgroundColor ?? '#ffffff'),
      backgroundColorTop: String(merged.backgroundColorTop ?? merged.backgroundColor ?? '#ffffff'),
      backgroundColorBottom: String(merged.backgroundColorBottom ?? merged.backgroundColor ?? '#ffffff'),
      backgroundTextStyle: merged.backgroundTextStyle === 'light' ? 'light' : 'dark',
    }
    const override = this.navigationOverrides.get(cleanPath)
    return override ? { ...base, ...override, custom } : base
  }

  private buildSystemInfo(): Record<string, unknown> {
    const device = resolvePreviewDevice(this.deviceId, this.orientation)
    const nav = this.computeNavigationState(this.currentPage)
    const contentHeight = previewContentHeight(
      {
        customNavigation: Boolean(nav.custom),
        tabBarVisible: Boolean(this.tabBar?.visible),
        tabBarPosition: this.tabBar?.position,
      },
      device,
    )
    return {
      ...previewSystemInfo(contentHeight, device),
      theme: this.sensorState.theme,
      host: 'WeChat',
      platform: 'devtools',
    }
  }

  private pushSystemSnapshotToService(): void {
    if (!this.serviceWindow || this.serviceWindow.isDestroyed()) return
    const device = resolvePreviewDevice(this.deviceId, this.orientation)
    this.serviceWindow.webContents.send(DESKTOP_IPC.serviceSystemSnapshot, {
      systemInfo: this.buildSystemInfo(),
      menuButton: previewMenuButtonRect(device),
    })
  }

  private sendHostCommand(command: Record<string, unknown>): Promise<unknown> {
    if (!this.hostCore) return Promise.resolve(null)
    const cmdName = String(command.type ?? '')
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.commandWaiters.get(cmdName)
        if (list) {
          const idx = list.indexOf(onDone)
          if (idx >= 0) list.splice(idx, 1)
        }
        resolve(null)
      }, 6000)
      const onDone = (res: unknown): void => {
        clearTimeout(timer)
        resolve(res)
      }
      const list = this.commandWaiters.get(cmdName) ?? []
      list.push(onDone)
      this.commandWaiters.set(cmdName, list)
      const actions = this.hostCore!.handleEvent({ type: 'command', command }, Date.now())
      this.executeHostActions(actions)
    })
  }

  private evalInService<T = unknown>(action: string, payload: unknown): Promise<T | null> {
    if (!this.serviceWindow || this.serviceWindow.isDestroyed()) return Promise.resolve(null)
    const requestId = `svc-eval-${++this.evalReqSeq}`
    return new Promise<T | null>((resolve) => {
      const timer = setTimeout(() => {
        this.debugEvalWaiters.delete(requestId)
        resolve(null)
      }, 4000)
      this.debugEvalWaiters.set(requestId, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v as T)
        },
        reject: () => {
          clearTimeout(timer)
          resolve(null)
        },
      })
      this.serviceWindow.webContents.send(DESKTOP_IPC.serviceEvalDebug, { requestId, action, payload })
    })
  }

  private evalInActiveWebView<T = unknown>(action: string, payload: unknown): Promise<T | null> {
    const wc = this.guestWebContents.get(this.activePageId)
    if (!wc || wc.isDestroyed()) return Promise.resolve(null)
    const requestId = `dom-insp-${++this.evalReqSeq}`
    return new Promise<T | null>((resolve) => {
      const timer = setTimeout(() => {
        this.domInspectWaiters.delete(requestId)
        resolve(null)
      }, 4000)
      this.domInspectWaiters.set(requestId, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v as T)
        },
        reject: () => {
          clearTimeout(timer)
          resolve(null)
        },
      })
      wc.send(DESKTOP_IPC.renderInspectDom, { requestId, action, payload })
    })
  }

  private startWatcher(): void {
    if (this.watcher) this.watcher.close()
    this.watcher = fs.watch(this.config.sourceDir, { recursive: true }, (_evt, filename) => {
      if (!filename || this.disposed) return
      const normalized = String(filename).split(path.sep).join('/')
      if (
        normalized.startsWith('node_modules/')
        || normalized.includes('/.git/')
        || normalized.startsWith('.tiny-traces/')
        || normalized.endsWith('project.private.config.json')
      ) {
        return
      }
      this.pendingChanges.add(path.resolve(this.config.sourceDir, String(filename)))
      if (this.rebuildTimer) clearTimeout(this.rebuildTimer)
      this.rebuildTimer = setTimeout(() => {
        this.rebuildTimer = null
        void this.runIncrementalHmr()
      }, 120)
    })
  }

  private async runIncrementalHmr(): Promise<void> {
    if (this.building || this.disposed || !this.compiler) return
    const changed = [...this.pendingChanges]
    this.pendingChanges.clear()
    if (changed.length === 0) return
    this.building = true
    try {
      const update = await this.compiler.handleChange(changed)
      if (update.result) {
        this.applyCompileOutput(update.result)
      }
      if (!update.ok) {
        if (update.reason && this.buildErrors.length === 0) {
          this.buildErrors = [update.reason]
        }
        this.pushSnapshot()
        return
      }
      this.buildErrors = []
      this.lastHmr = {
        kind: update.kind,
        durationMs: update.durationMs,
        changedFiles: update.changedFiles,
        timestamp: Date.now(),
        ...(update.reason ? { reason: update.reason } : {}),
      }
      if (update.kind !== 'full-reload' && this.hostCore && this.status === 'running') {
        const res = await this.sendHostCommand({
          type: 'applyHmr',
          payload: {
            kind: update.kind,
            ownerPath: update.ownerPath,
            changedFiles: update.changedFiles,
            ...(update.stylePatch ? { stylePatch: update.stylePatch } : {}),
            ...(update.templatesSource ? { templatesSource: update.templatesSource } : {}),
          },
        }) as { applied?: boolean } | null
        if (res?.applied) {
          this.pushSnapshot()
          return
        }
      }
      // State-preserving reload for structural or script updates
      const snapshots = (await this.sendHostCommand({ type: 'snapshotPageState' }).catch(() => [])) as Array<{
        pageId: string
        path: string
        query?: Record<string, string>
        data: Record<string, unknown>
        savedExitState?: unknown
      }>
      await this.reload()
      if (Array.isArray(snapshots) && snapshots.length > 0 && this.activePageId) {
        const top = snapshots[0]!
        if (top.path === this.currentPage && top.data) {
          await this.sendHostCommand({
            type: 'restorePageState',
            pageId: this.activePageId,
            data: top.data,
            savedExitState: top.savedExitState ?? null,
          }).catch(() => {})
        }
      }
    } finally {
      this.building = false
      if (this.pendingChanges.size > 0) {
        void this.runIncrementalHmr()
      }
    }
  }

  private async resolveTinyAppRequest(
    pathname: string,
    _params: URLSearchParams,
  ): Promise<{ body: Uint8Array | string; contentType: string; status?: number } | null> {
    if (pathname === '/__host__/service.html') {
      const hostInfoJson = JSON.stringify({ system: this.buildSystemInfo() })
      return {
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><meta charset="utf-8"><title>Tiny AppService — ${this.config.projectName}</title></head><body><script>globalThis.__TINY_DESKTOP__ = ${hostInfoJson};</script><script src="tinyapp://app/__host__/app-payload.js"></script><script src="tinyapp://app/__host__/service-engine.js"></script></body></html>`,
      }
    }
    if (pathname === '/__host__/app-payload.js') {
      const payloadJs = await this.buildAppPayloadScript()
      return {
        contentType: 'text/javascript; charset=utf-8',
        body: payloadJs,
      }
    }
    if (pathname === '/__host__/service-engine.js') {
      return readSafeFileResponse(path.join(desktopRoot, 'host-runtime/dist/service'), 'service-engine.js')
    }
    if (pathname.startsWith('/__host__/')) {
      const rel = pathname.slice('/__host__/'.length)
      return readSafeFileResponse(path.join(desktopRoot, 'host-runtime/dist/web'), rel)
    }
    if (pathname.startsWith('/generated/')) {
      const rel = pathname.slice('/generated/'.length)
      return readSafeFileResponse(this.outputDir, rel)
    }
    if (pathname.startsWith('/wxfile/usr/')) {
      return readSafeFileResponse(this.virtualFs.usrDir, pathname.slice('/wxfile/usr/'.length))
    }
    if (pathname.startsWith('/wxfile/tmp/')) {
      return readSafeFileResponse(this.virtualFs.tmpDir, pathname.slice('/wxfile/tmp/'.length))
    }
    const appsPrefix = `/apps/${this.config.appId}/assets/`
    if (pathname.startsWith(appsPrefix)) {
      const rel = pathname.slice(appsPrefix.length)
      return (await readSafeFileResponse(this.outputDir, rel)) ?? (await readSafeFileResponse(this.config.sourceDir, rel))
    }
    const direct = (await readSafeFileResponse(this.outputDir, pathname)) ?? (await readSafeFileResponse(this.config.sourceDir, pathname))
    if (direct) return direct
    if (pathname.startsWith('/assets/')) {
      const rel = pathname.slice('/assets/'.length)
      return (await readSafeFileResponse(this.outputDir, rel)) ?? (await readSafeFileResponse(this.config.sourceDir, rel))
    }
    return null
  }

  private async buildAppPayloadScript(): Promise<string> {
    if (!this.manifest) return 'globalThis.__TINY_DESKTOP_APP__ = null;'
    const templatesRel = this.manifest.entries.templates
    const serviceRel = this.manifest.entries.service
    const templatesSource = await fsPromises.readFile(path.join(this.outputDir, templatesRel), 'utf8')
    let serviceSource = await fsPromises.readFile(path.join(this.outputDir, serviceRel), 'utf8')

    // Rewrite relative sourceMappingURL so V8 Inspector loads SourceMaps cleanly over tinyapp://
    const mapPath = path.join(this.outputDir, `${serviceRel}.map`)
    if (fs.existsSync(mapPath)) {
      serviceSource = serviceSource.replace(/\/\/# sourceMappingURL=.*$/m, '')
      serviceSource += `\n//# sourceURL=tinyapp://app/generated/${serviceRel}\n//# sourceMappingURL=tinyapp://app/generated/${serviceRel}.map\n`
    } else {
      serviceSource += `\n//# sourceURL=tinyapp://app/generated/${serviceRel}\n`
    }

    const styles: Record<string, string> = {}
    const stylePaths = new Set<string>()
    for (const st of this.manifest.styles) {
      stylePaths.add(st.outputPath)
      if (st.lowPriorityPath) stylePaths.add(st.lowPriorityPath)
      if (st.rawOutputPath) stylePaths.add(st.rawOutputPath)
    }
    for (const sp of stylePaths) {
      try {
        styles[sp] = await fsPromises.readFile(path.join(this.outputDir, sp), 'utf8')
      } catch {
        styles[sp] = ''
      }
    }

    const subPackageSources: Record<string, string> = {}
    for (const sub of this.manifest.subPackages ?? []) {
      if (sub.service) {
        try {
          subPackageSources[sub.root] = await fsPromises.readFile(path.join(this.outputDir, sub.service), 'utf8')
        } catch {
          // Ignore missing optional subpackage chunk.
        }
      }
    }

    const launch = this.resolveLaunchTarget()
    const payload = {
      appId: this.config.appId,
      label: this.config.projectName,
      manifest: this.manifest,
      templatesSource,
      serviceSource,
      subPackageSources,
      styles,
      assetsBase: 'tinyapp://app/',
      launchOptions: {
        path: launch.initialPath.split('?')[0],
        query: launch.query,
        scene: launch.scene,
      },
    }
    return `globalThis.__TINY_DESKTOP_APP__ = ${JSON.stringify(payload)};`
  }

  private async teardownRuntimeOnly(): Promise<void> {
    this.serviceReady = false
    this.queuedServiceFrames.length = 0
    this.readyGuestPages.clear()
    this.pendingGuestFrames.clear()
    this.guestWebContents.clear()
    this.wcIdToPageId.clear()
    this.skylineCanvasPages.clear()
    for (const resolve of this.pickerWaiters.values()) resolve({ status: 'cancel' })
    this.pickerWaiters.clear()
    this.pickerColumnEvents.clear()
    for (const resolve of this.dialogWaiters.values()) resolve({ confirm: false, cancel: true })
    this.dialogWaiters.clear()

    if (this.skylineWorker) {
      try {
        this.skylineWorker.postMessage({ type: 'dispose' })
        this.skylineWorker.kill()
      } catch {
        // Ignore teardown race.
      }
      this.skylineWorker = null
    }
    for (const resolve of this.skylineRpcWaiters.values()) {
      resolve(null)
    }
    this.skylineRpcWaiters.clear()

    if (this.serviceWindow && !this.serviceWindow.isDestroyed()) {
      try {
        this.serviceWindow.destroy()
      } catch {
        // Ignore.
      }
    }
    this.serviceWindow = null

    this.hostCore?.dispose()
    this.hostCore = null
  }

  private pushSnapshot(): void {
    if (this.disposed) return
    this.sendToWorkbench(DESKTOP_IPC.sessionStatePush, this.getSnapshot())
  }

  private sendToWorkbench(channel: string, payload: unknown): void {
    if (!this.workbenchWindow || this.workbenchWindow.isDestroyed()) return
    this.workbenchWindow.webContents.send(channel, payload)
  }
}
