import type { SimulatorNavigationState, SimulatorSurfaceLayout, SimulatorTabBarState } from '@tiny-devkit/devtool-simulator'
import type { RuntimeDiagnostic } from '@tiny-devkit/runtime'

export type DesktopRendererKind = 'webview' | 'skyline'

/** 24-byte header matching `embedder/src/shared_frame.rs`. */
export const SHARED_FRAME_MAGIC = 'TSFM'
export const SHARED_FRAME_VERSION = 1
export const SHARED_FRAME_HEADER_BYTES = 24

export type SharedFrameHeader = {
  version: number
  frameId: number
  activeSlot: number
  width: number
  height: number
}

export function encodeSharedFrameHeader(header: SharedFrameHeader): Uint8Array {
  const out = new Uint8Array(SHARED_FRAME_HEADER_BYTES)
  out[0] = 0x54 // 'T'
  out[1] = 0x53 // 'S'
  out[2] = 0x46 // 'F'
  out[3] = 0x4d // 'M'
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(4, header.version, true)
  view.setUint32(8, header.frameId, true)
  view.setUint32(12, header.activeSlot, true)
  view.setUint32(16, header.width, true)
  view.setUint32(20, header.height, true)
  return out
}

export function decodeSharedFrameHeader(bytes: Uint8Array): SharedFrameHeader | null {
  if (bytes.byteLength < SHARED_FRAME_HEADER_BYTES) return null
  if (
    bytes[0] !== 0x54
    || bytes[1] !== 0x53
    || bytes[2] !== 0x46
    || bytes[3] !== 0x4d
  ) {
    return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getUint32(4, true)
  if (version !== SHARED_FRAME_VERSION) return null
  return {
    version,
    frameId: view.getUint32(8, true),
    activeSlot: view.getUint32(12, true) & 1,
    width: view.getUint32(16, true),
    height: view.getUint32(20, true),
  }
}

export const FLUTTER_POINTER_PHASE = {
  cancel: 0,
  up: 1,
  down: 2,
  move: 3,
  add: 4,
  remove: 5,
  hover: 6,
} as const

export const FLUTTER_POINTER_SIGNAL = {
  none: 0,
  scroll: 1,
  scrollInertiaCancel: 2,
  scale: 3,
} as const

export type DesktopSkylinePointerPayload = {
  pageId: string
  phase: number
  x: number
  y: number
  scrollDx: number
  scrollDy: number
  signalKind: number
  timestampUs: number
}

export type DesktopSkylineFrameNotice = {
  sessionId: number
  shmPath: string
  slotCapacityBytes: number
  frameId: number
  width: number
  height: number
}

export type DesktopSkylineImeNotice = {
  focused: boolean
  value?: string
  clientId?: number
  multiline?: boolean
}

export type DesktopCopiedFrame = {
  updated: boolean
  frameId: number
  width: number
  height: number
  bytesWritten: number
  pixels?: Uint8Array
}

export type ExternalEditorKind = 'cursor' | 'code' | 'zed' | 'webstorm' | 'antigravity'

export type ProjectTemplateKind = 'webview' | 'skyline' | 'hybrid'

export type CompileCondition = {
  id: string
  name: string
  pathName: string
  query: string
  scene: number
}

export type RecentProjectEntry = {
  projectDir: string
  name: string
  appId: string
  lastOpenedAt: number
  rendererSummary?: string
}

export type LauncherSnapshot = {
  recentProjects: RecentProjectEntry[]
  fixtureProjects: Array<{ id: string; name: string; projectDir: string; description: string }>
  preferredEditor: ExternalEditorKind
  availableEditors: ExternalEditorKind[]
  debuggerVisible: boolean
}

export type DesktopPageEntry = {
  pageId: string
  path: string
  visible: boolean
  cached?: boolean
  renderer: DesktopRendererKind
  renderUrl?: string
}

export type DesktopLifecycleEntry = {
  sequence: number
  phase: string
  pageId: string
  path: string
  visible: boolean
  timestamp: number
}

export type DesktopHmrNotice = {
  kind: 'style' | 'template' | 'script' | 'full-reload'
  durationMs: number
  changedFiles: string[]
  timestamp: number
  reason?: string
}

export type NetworkThrottleProfile = 'online' | '4g' | '3g' | 'offline'

export type NetworkMockRule = {
  id: string
  enabled: boolean
  urlPattern: string
  method?: string
  statusCode: number
  responseBody: string
  contentType?: string
}

export type NetworkRecord = {
  id: string
  kind: 'request' | 'download' | 'upload' | 'socket'
  method: string
  url: string
  status: number
  statusText: string
  requestHeaders: Record<string, string>
  requestBody?: string
  responseHeaders: Record<string, string>
  responseBody?: string
  startedAt: number
  durationMs: number
  sizeBytes: number
  mocked?: boolean
  blockedReason?: string
}

export type StorageEntrySummary = {
  key: string
  data: unknown
  valuePreview: string
  dataType: string
  sizeBytes: number
}

export type VirtualFileEntry = {
  virtualPath: string
  sizeBytes: number
  mtimeMs: number
}

export type StoragePanelSnapshot = {
  entries: StorageEntrySummary[]
  currentSizeKb: number
  limitSizeKb: number
  files: VirtualFileEntry[]
}

export type WxmlBoxRect = {
  left: number
  top: number
  width: number
  height: number
}

export type WxmlInspectNode = {
  id: string
  numericId?: number
  tag: string
  componentPath?: string
  domId?: string
  classes: string[]
  inlineStyle?: string
  attributes: Record<string, unknown>
  dataset: Record<string, unknown>
  text?: string
  rect?: WxmlBoxRect
  children: WxmlInspectNode[]
}

export type WxssStyleInspection = {
  nodeId: string
  tag: string
  componentPath?: string
  inlineStyle: string
  computed: Record<string, string>
  rect?: WxmlBoxRect
  properties?: Record<string, unknown>
  data?: Record<string, unknown>
  sourceFiles?: {
    wxml?: string
    wxss?: string
    script?: string
  }
}

export type AppDataPanelSnapshot = {
  pageId: string
  path: string
  data: Record<string, unknown>
  components: Array<{
    nodeId: string
    componentPath: string
    data: Record<string, unknown>
    properties: Record<string, unknown>
  }>
}

export type SensorSimulationState = {
  latitude: number
  longitude: number
  accuracy: number
  theme: 'light' | 'dark'
  networkType: 'wifi' | '4g' | '3g' | '2g' | 'none'
  keyboardHeight: number
  accelerometer: { x: number; y: number; z: number }
  compass: { direction: number; accuracy: string }
}

export type TraceFileEntry = {
  name: string
  filePath: string
  sizeBytes: number
  mtimeMs: number
}

export type TracePanelSnapshot = {
  recording: boolean
  files: TraceFileEntry[]
  lastSummary?: {
    totalEvents: number
    lanes: Record<string, number>
    topSpans: Array<{ name: string; durMs: number; lane: string }>
  }
}

export type ProjectDetailsSummary = {
  appId: string
  projectName: string
  projectDir: string
  sourceDir: string
  outputDir: string
  urlCheck: boolean
  totalPages: number
  skylinePages: number
  webviewPages: number
  mainPackageBytes: number
  subPackages: Array<{ root: string; pages: number; sizeBytes: number }>
  pageInventory: Array<{ path: string; renderer: DesktopRendererKind }>
}

export type DebuggerDockTab =
  | 'wxml'
  | 'console'
  | 'sources'
  | 'network'
  | 'appdata'
  | 'storage'
  | 'memory'
  | 'trace'
  | 'sensor'

export type NativeDevToolsTargetKind = 'service' | string

export type DesktopSessionSnapshot = {
  sessionId: string
  partition: string
  prewarmUrl: string
  projectName: string
  projectDir: string
  appId: string
  status: 'idle' | 'compiling' | 'connecting' | 'running' | 'error' | 'terminated'
  buildErrors: string[]
  lastHmr: DesktopHmrNotice | null
  deviceId: string
  orientation: 'portrait' | 'landscape'
  compileConditions: CompileCondition[]
  activeConditionId: string
  firstPage: string
  totalPages: number
  currentPage: string
  activePageId: string
  activeRenderer: DesktopRendererKind
  pageStack: string[]
  pages: DesktopPageEntry[]
  navigation: SimulatorNavigationState & {
    topBarText?: string
    pageBackground?: string
    backgroundColorTop?: string
    backgroundColorBottom?: string
    backgroundTextStyle?: 'dark' | 'light'
    alertBeforeUnload?: string
    windowSize?: { width: number; height: number }
    homeHidden?: boolean
  }
  tabBar: SimulatorTabBarState | null
  tabBarAssetBase: string
  refreshing: boolean
  tracing: boolean
  shareMenuVisible: boolean
  diagnostics: RuntimeDiagnostic[]
  lifecycle: DesktopLifecycleEntry[]
  skylineShm: { shmPath: string; slotCapacityBytes: number } | null
  debuggerPaused: { reason: string; scriptUrl?: string; lineNumber?: number } | null
  debuggerVisible: boolean
  devtoolsTarget: NativeDevToolsTargetKind
  devtoolsUndocked: boolean
  availableDevtoolsTargets: Array<{ id: string; label: string; kind: 'service' | 'webview' }>
  urlCheck: boolean
  networkThrottle: NetworkThrottleProfile
  lanPreview: { active: boolean; explorerUrl?: string; qrSvg?: string; lanOrigin?: string }
  preferredEditor: ExternalEditorKind
  error?: string
}

export type DesktopHostPickerRequest = {
  requestId: string
  mode: string
  sessionId?: string
  range?: unknown[]
  rangeKey?: string
  value?: unknown
  start?: string
  end?: string
  fields?: string
  headerText?: string
  customItem?: string
  level?: string
}

export type DesktopHostPickerResult =
  | { status: 'ok'; value: unknown }
  | { status: 'cancel' }
  | { status: 'error'; errMsg: string }

export type DesktopHostDialogRequest =
  | {
      requestId: string
      kind: 'modal' | 'confirmUnload'
      title: string
      content: string
      showCancel: boolean
      cancelText: string
      confirmText: string
      cancelColor?: string
      confirmColor?: string
    }
  | {
      requestId: string
      kind: 'actionSheet'
      alertText?: string
      itemList: string[]
      itemColor?: string
    }

export type DesktopHostToastNotice = {
  kind: 'toast' | 'loading' | 'hide'
  title?: string
  icon?: string
  duration?: number
  mask?: boolean
}

export type DesktopSkylineCanvasRects = {
  pageId: string
  scrollTop: number
  rects: Record<string, WxmlBoxRect>
}

export type DesktopSkylineCanvasCommandNotice = {
  pageId: string
  command: Record<string, unknown>
  rects?: Record<string, WxmlBoxRect>
}

export const DESKTOP_IPC = {
  // Launcher & window management
  launcherGetState: 'tiny:desktop:launcher:getState',
  launcherPickFolder: 'tiny:desktop:launcher:pickFolder',
  launcherOpenProject: 'tiny:desktop:launcher:openProject',
  launcherCreateTemplate: 'tiny:desktop:launcher:createTemplate',
  launcherRemoveRecent: 'tiny:desktop:launcher:removeRecent',
  launcherSetEditor: 'tiny:desktop:launcher:setEditor',
  launcherSetDebuggerVisible: 'tiny:desktop:launcher:setDebuggerVisible',
  launcherShowWindow: 'tiny:desktop:launcher:showWindow',

  // Workbench session lifecycle & navigation
  sessionGetSnapshot: 'tiny:desktop:session:getSnapshot',
  sessionStatePush: 'tiny:desktop:session:statePush',
  sessionCompile: 'tiny:desktop:session:compile',
  sessionReload: 'tiny:desktop:session:reload',
  sessionNavigate: 'tiny:desktop:session:navigate',
  sessionReLaunchHome: 'tiny:desktop:session:reLaunchHome',
  sessionBack: 'tiny:desktop:session:back',
  sessionSwitchTab: 'tiny:desktop:session:switchTab',
  sessionForeground: 'tiny:desktop:session:foreground',
  sessionBackground: 'tiny:desktop:session:background',
  sessionSelectDevice: 'tiny:desktop:session:selectDevice',
  sessionRotateDevice: 'tiny:desktop:session:rotateDevice',
  sessionSetViewport: 'tiny:desktop:session:setViewport',
  sessionTapStatusBar: 'tiny:desktop:session:tapStatusBar',
  sessionPullDownRefresh: 'tiny:desktop:session:pullDownRefresh',
  sessionShare: 'tiny:desktop:session:share',
  sessionClearCache: 'tiny:desktop:session:clearCache',
  sessionSaveCondition: 'tiny:desktop:session:saveCondition',
  sessionDeleteCondition: 'tiny:desktop:session:deleteCondition',
  sessionSelectCondition: 'tiny:desktop:session:selectCondition',
  sessionGetDetails: 'tiny:desktop:session:getDetails',
  sessionSetUrlCheck: 'tiny:desktop:session:setUrlCheck',
  sessionSetDebuggerVisible: 'tiny:desktop:session:setDebuggerVisible',
  sessionToggleLanPreview: 'tiny:desktop:session:toggleLanPreview',
  sessionOpenInEditor: 'tiny:desktop:session:openInEditor',

  // Guest <webview> render page registration
  webviewRegisterGuest: 'tiny:desktop:webview:registerGuest',
  webviewRegisterPrewarm: 'tiny:desktop:webview:registerPrewarm',

  // Legacy-compatible low-level Skyline surface channels
  skylineEnsure: 'tiny:desktop:skyline:ensure',
  skylineResize: 'tiny:desktop:skyline:resize',
  skylineFocus: 'tiny:desktop:skyline:focus',
  skylineDestroy: 'tiny:desktop:skyline:destroy',
  skylinePointer: 'tiny:desktop:skyline:pointer',
  skylineTextInput: 'tiny:desktop:skyline:textInput',
  skylineInspectPoint: 'tiny:desktop:skyline:inspectPoint',
  skylineHighlight: 'tiny:desktop:skyline:highlight',
  skylineFrameReady: 'tiny:desktop:skyline:frameReady',
  skylineImeNotice: 'tiny:desktop:skyline:imeNotice',
  skylineCanvasCommand: 'tiny:desktop:skyline:canvasCommand',
  skylineCanvasRects: 'tiny:desktop:skyline:canvasRects',
  skylineCanvasImageResult: 'tiny:desktop:skyline:canvasImageResult',
  skylineCanvasWebGLError: 'tiny:desktop:skyline:canvasWebGLError',

  // Host UI overlays (Picker, Modal, ActionSheet, Toast, ConfirmUnload)
  pickerShowPush: 'tiny:desktop:hostUi:pickerShow',
  pickerUpdatePush: 'tiny:desktop:hostUi:pickerUpdate',
  pickerResolve: 'tiny:desktop:hostUi:pickerResolve',
  pickerColumnChange: 'tiny:desktop:hostUi:pickerColumnChange',
  hostDialogPush: 'tiny:desktop:hostUi:dialogPush',
  hostDialogResolve: 'tiny:desktop:hostUi:dialogResolve',
  hostToastPush: 'tiny:desktop:hostUi:toastPush',

  // Embedded Chromium DevTools dock & V8 debugger controls
  devtoolsSyncDock: 'tiny:desktop:devtools:syncDock',
  devtoolsSetTarget: 'tiny:desktop:devtools:setTarget',
  devtoolsSetUndocked: 'tiny:desktop:devtools:setUndocked',
  devtoolsDebuggerResume: 'tiny:desktop:devtools:debuggerResume',
  devtoolsDebuggerStepOver: 'tiny:desktop:devtools:debuggerStepOver',

  // Mini-program semantic debugger panels
  wxmlGetTree: 'tiny:desktop:wxml:getTree',
  wxmlInspectNode: 'tiny:desktop:wxml:inspectNode',
  wxmlInspectPoint: 'tiny:desktop:wxml:inspectPoint',
  wxmlSetInlineStyle: 'tiny:desktop:wxml:setInlineStyle',
  wxmlHighlightNode: 'tiny:desktop:wxml:highlightNode',
  appDataGet: 'tiny:desktop:appdata:get',
  appDataSet: 'tiny:desktop:appdata:set',
  networkGetState: 'tiny:desktop:network:getState',
  networkClear: 'tiny:desktop:network:clear',
  networkSetThrottle: 'tiny:desktop:network:setThrottle',
  networkSaveMock: 'tiny:desktop:network:saveMock',
  networkDeleteMock: 'tiny:desktop:network:deleteMock',
  networkEventPush: 'tiny:desktop:network:eventPush',
  storageGetState: 'tiny:desktop:storage:getState',
  storageSetItem: 'tiny:desktop:storage:setItem',
  storageRemoveItem: 'tiny:desktop:storage:removeItem',
  storageClear: 'tiny:desktop:storage:clear',
  traceStart: 'tiny:desktop:trace:start',
  traceStop: 'tiny:desktop:trace:stop',
  traceGetState: 'tiny:desktop:trace:getState',
  traceReadFile: 'tiny:desktop:trace:readFile',
  sensorGetState: 'tiny:desktop:sensor:getState',
  sensorUpdate: 'tiny:desktop:sensor:update',

  // Internal Service WebContents & Guest <webview> IPC
  serviceReady: 'tiny:internal:service:ready',
  serviceSendFrame: 'tiny:internal:service:sendFrame',
  serviceReceiveFrame: 'tiny:internal:service:receiveFrame',
  serviceSyncCall: 'tiny:internal:service:syncCall',
  serviceSystemSnapshot: 'tiny:internal:service:systemSnapshot',
  serviceCanvasSend: 'tiny:internal:service:canvasSend',
  serviceLog: 'tiny:internal:service:log',
  serviceError: 'tiny:internal:service:error',
  serviceSkylinePort: 'tiny:internal:service:skylinePort',
  serviceEvalDebug: 'tiny:internal:service:evalDebug',

  renderPost: 'tiny:internal:render:post',
  renderReceiveFrame: 'tiny:internal:render:receiveFrame',
  renderHostEvent: 'tiny:internal:render:hostEvent',
  renderBindPage: 'tiny:internal:render:bindPage',
  renderInspectDom: 'tiny:internal:render:inspectDom',
} as const

/** Preload API exposed to the Workbench & Launcher React UI via `contextBridge`. */
export interface TinyDesktopBridge {
  launcher: {
    getState(): Promise<LauncherSnapshot>
    pickFolder(): Promise<string | null>
    openProject(projectDir: string): Promise<{ ok: boolean; sessionId?: string; error?: string }>
    createTemplate(parentDir: string, name: string, template: ProjectTemplateKind, appId?: string): Promise<{ ok: boolean; projectDir?: string; error?: string }>
    removeRecent(projectDir: string): Promise<LauncherSnapshot>
    setPreferredEditor(editor: ExternalEditorKind): Promise<LauncherSnapshot>
    setDebuggerVisible(visible: boolean): Promise<LauncherSnapshot>
    showLauncherWindow(): Promise<void>
  }
  session: {
    getSnapshot(): Promise<DesktopSessionSnapshot | null>
    onSnapshot(listener: (snapshot: DesktopSessionSnapshot) => void): () => void
    compile(): Promise<void>
    reload(): Promise<void>
    navigate(url: string): Promise<void>
    reLaunchHome(): Promise<void>
    back(delta?: number): Promise<void>
    switchTab(index: number): Promise<void>
    foreground(): Promise<void>
    background(): Promise<void>
    selectDevice(deviceId: string): Promise<void>
    rotateDevice(): Promise<void>
    updateViewport(layout: SimulatorSurfaceLayout): Promise<void>
    tapStatusBar(): Promise<void>
    triggerPullDownRefresh(): Promise<void>
    share(kind: 'appMessage' | 'timeline' | 'favorites'): Promise<unknown>
    clearCache(scope: 'storage' | 'files' | 'compile' | 'all'): Promise<void>
    saveCondition(condition: Omit<CompileCondition, 'id'> & { id?: string }): Promise<void>
    deleteCondition(conditionId: string): Promise<void>
    selectCondition(conditionId: string): Promise<void>
    getDetails(): Promise<ProjectDetailsSummary>
    setUrlCheck(enabled: boolean): Promise<void>
    setDebuggerVisible(visible: boolean): Promise<void>
    toggleLanPreview(enabled?: boolean): Promise<DesktopSessionSnapshot['lanPreview']>
    openInEditor(target?: { filePath?: string; line?: number; column?: number }): Promise<{ ok: boolean; error?: string }>
  }
  webview: {
    registerGuest(pageId: string, webContentsId: number): Promise<void>
    registerPrewarm(webContentsId: number): Promise<void>
    getPreloadUrl(): string
  }
  skyline: {
    ensurePage(pageId: string, width: number, height: number, dpr: number): Promise<{ shmPath: string; slotCapacityBytes: number }>
    resize(width: number, height: number, dpr: number): Promise<void>
    focusPage(pageId: string): Promise<void>
    destroyPage(pageId: string): Promise<void>
    sendPointer(payload: DesktopSkylinePointerPayload): void
    sendTextInput(jsonPayload: string): void
    inspectPoint(pageId: string, x: number, y: number): Promise<{ nodeId: string; rect?: WxmlBoxRect } | null>
    setHighlight(pageId: string, nodeId: number, visible: boolean): void
    copyLatestFrame(shmPath: string, slotCapacityBytes: number, lastFrameId: number): DesktopCopiedFrame
    onFrameReady(listener: (notice: DesktopSkylineFrameNotice) => void): () => void
    onImeNotice(listener: (notice: DesktopSkylineImeNotice) => void): () => void
    onCanvasCommand(listener: (notice: DesktopSkylineCanvasCommandNotice) => void): () => void
    onCanvasRects(listener: (notice: DesktopSkylineCanvasRects) => void): () => void
    sendCanvasImageResult(payload: { pageId: string; canvasId: string; imageId: string; width: number; height: number; loaded: boolean }): void
    sendCanvasWebGLError(payload: { pageId: string; canvasId: string; code: number }): void
  }
  hostUi: {
    onPickerShow(listener: (req: DesktopHostPickerRequest) => void): () => void
    onPickerUpdate(listener: (patch: Partial<DesktopHostPickerRequest>) => void): () => void
    resolvePicker(requestId: string, result: DesktopHostPickerResult): void
    emitPickerColumnChange(sessionId: string, column: number, value: number): void
    onDialogShow(listener: (req: DesktopHostDialogRequest) => void): () => void
    resolveDialog(requestId: string, result: Record<string, unknown>): void
    onToast(listener: (notice: DesktopHostToastNotice) => void): () => void
  }
  devtools: {
    syncDock(params: { visible: boolean; panel?: 'console' | 'sources' | 'memory'; bounds?: { x: number; y: number; width: number; height: number } }): Promise<void>
    setTarget(targetId: NativeDevToolsTargetKind): Promise<void>
    setUndocked(undocked: boolean): Promise<void>
    debuggerResume(): Promise<void>
    debuggerStepOver(): Promise<void>
  }
  inspector: {
    getWxmlTree(): Promise<WxmlInspectNode | null>
    inspectNode(nodeId: string): Promise<WxssStyleInspection | null>
    inspectPoint(x: number, y: number): Promise<{ nodeId: string; tag?: string; rect?: WxmlBoxRect } | null>
    setInlineStyle(nodeId: string, inlineStyle: string): Promise<WxssStyleInspection | null>
    highlightNode(nodeId: string | null): Promise<WxmlBoxRect | null>
    getAppData(): Promise<AppDataPanelSnapshot | null>
    setAppData(target: { nodeId?: string; patch: Record<string, unknown> }): Promise<AppDataPanelSnapshot | null>
    getNetwork(): Promise<{ records: NetworkRecord[]; mocks: NetworkMockRule[]; throttle: NetworkThrottleProfile; urlCheck: boolean }>
    clearNetwork(): Promise<void>
    setNetworkThrottle(profile: NetworkThrottleProfile): Promise<void>
    saveNetworkMock(rule: Omit<NetworkMockRule, 'id'> & { id?: string }): Promise<NetworkMockRule[]>
    deleteNetworkMock(ruleId: string): Promise<NetworkMockRule[]>
    onNetworkUpdate(listener: (records: NetworkRecord[]) => void): () => void
    getStorage(): Promise<StoragePanelSnapshot>
    setStorageItem(key: string, valueJson: string): Promise<StoragePanelSnapshot>
    removeStorageItem(key: string): Promise<StoragePanelSnapshot>
    clearStorage(): Promise<StoragePanelSnapshot>
    startTrace(): Promise<TracePanelSnapshot>
    stopTrace(): Promise<TracePanelSnapshot>
    getTraceState(): Promise<TracePanelSnapshot>
    readTraceFile(fileName: string): Promise<string>
    getSensorState(): Promise<SensorSimulationState>
    updateSensorState(patch: Partial<SensorSimulationState>): Promise<SensorSimulationState>
  }
}
