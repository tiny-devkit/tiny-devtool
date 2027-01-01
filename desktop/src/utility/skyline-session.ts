import type { NativeWorkletHost } from '@tiny-devkit/manifest'
import {
  encodeTsno,
  TSNO_FLAG_COMPOSED,
  type NodeOperation,
  type SkylineNativeBackend,
} from '@tiny-devkit/runtime'
import {
  loadDesktopSkylineAddon,
  type TinyDesktopNativeAddon,
} from '@tiny-devkit/desktop-skyline-embedder'
import type {
  DesktopSkylineFrameNotice,
  DesktopSkylineImeNotice,
  DesktopSkylinePointerPayload,
} from '../shared/protocol.js'
import { SharedFrameStore } from './shm-frame-store.js'
import { SkylinePageBridgeAdapter } from './skyline-bridge-handler.js'

export type SkylineSceneStyleInput = {
  path: string
  content?: string
  bincodeBase64?: string
  scopeId?: number
}

export type SkylineWorkerCommand =
  | { type: 'configureSession'; outputDir: string }
  | { type: 'ensurePage'; pageId: string; width: number; height: number; dpr: number }
  | { type: 'resize'; width: number; height: number; dpr: number }
  | { type: 'focusPage'; pageId: string }
  | { type: 'destroyPage'; pageId: string }
  | { type: 'bridgeFrame'; pageId: string; frame: string }
  | { type: 'pointer'; payload: DesktopSkylinePointerPayload }
  | { type: 'textInput'; jsonPayload: string }
  | { type: 'inspectPoint'; pageId: string; x: number; y: number }
  | { type: 'inspectTree'; pageId: string }
  | { type: 'getCanvasRects'; pageId: string }
  | { type: 'pageScrollTo'; pageId: string; scrollTop: number }
  | { type: 'canvasEvent'; pageId: string; method: 'imageResult' | 'webglError'; payload: Record<string, unknown> }
  | { type: 'getComputedStyle'; pageId: string; nodeId: string; props: string[] }
  | { type: 'setInlineStyle'; pageId: string; nodeId: string; inlineStyle: string }
  | { type: 'setHighlight'; pageId: string; nodeId: number; visible: boolean }
  | { type: 'applyScene'; pageId: string; styles: SkylineSceneStyleInput[]; opsJson: string }
  | { type: 'traceSetEnabled'; enabled: boolean }
  | { type: 'traceDrain' }
  | { type: 'drainEvents' }
  | { type: 'drainSlivers' }
  | { type: 'dispose' }

export type ServicePortMessage =
  | { type: 'applyOpsBinary'; pageId: string; tsnoBytes: Uint8Array }
  | { type: 'clearStyles'; pageId: string }
  | { type: 'appendStyle'; pageId: string; stylePath: string; content: string; scopeId: number }
  | { type: 'flush'; pageId: string }
  | { type: 'workletCreateShared'; expectedId: number; initialJson: string }
  | { type: 'workletSetShared'; sharedId: number; valueJson: string }
  | { type: 'workletStartAnim'; sharedId: number; specJson: string }
  | { type: 'workletCancelAnim'; sharedId: number }
  | {
      type: 'workletRegisterMapper'
      expectedMapperId: number
      pageId: string
      nodeId: string
      deps: number[]
      workletHash: number
      asString: string
      closureJson: string
    }
  | { type: 'workletUnregisterMapper'; mapperId: number }
  | {
      type: 'workletRegisterEventBinding'
      pageId: string
      nodeId: string
      eventName: string
      workletHash: number
      asString: string
      closureJson: string
    }
  | { type: 'workletUnregisterEventBinding'; pageId: string; nodeId: string; eventName: string }

/**
 * Manages the desktop Skyline offscreen session inside Electron's `utilityProcess` (ADR-0039):
 * - loads `@tiny-devkit/desktop-skyline-embedder` (with macOS `JavaScriptCore` UI-thread Worklets);
 * - owns the double-buffered `"TSFM"` `SharedFrameStore`;
 * - receives event-driven `setFrameCallback` & `setEventCallback` push notifications from Rust/Flutter;
 * - bridges both Tiny Bridge v1 (`HostCore` <-> `SkylinePageBridgeAdapter`) and direct `MessagePort`
 *   binary `TSNO` + Worklet streams from the Hidden Service `WebContents`.
 */
export class DesktopSkylineWorkerHost {
  readonly frameStore: SharedFrameStore
  readonly addon: TinyDesktopNativeAddon | null
  readonly sessionId: number
  readonly windowId: number
  readonly hasFlutterEngine: boolean

  private frameId = 0
  private activeSlot = 0
  private width = 375
  private height = 812
  private dpr = 2
  private outputDir = ''
  private activePageId: string | null = null
  // Start at 2 so Flutter's initial route (pageId=1) remains an empty root
  // placeholder and every real Skyline page can always be pushed & popped cleanly.
  private nextNumericPageId = 2
  private readonly pageIds = new Map<string, number>()
  private readonly reversePageIds = new Map<number, string>()
  private readonly createdPages = new Set<number>()
  private readonly portStyledPages = new Set<string>()
  private readonly pageAdapters = new Map<string, SkylinePageBridgeAdapter>()
  private readonly sharedIdMap = new Map<number, number>()
  private readonly mapperIdMap = new Map<number, number>()
  private readonly pendingServiceOps = new Map<string, Uint8Array[]>()

  constructor(
    private readonly emitNotice: (notice: DesktopSkylineFrameNotice) => void,
    options: {
      shmDir?: string
      maxWidth?: number
      maxHeight?: number
      addon?: TinyDesktopNativeAddon | null
      engineLibPath?: string
      flutterAssetsPath?: string
      icuDataPath?: string
      outputDir?: string
      onRenderFrame?: (pageId: string, frameJson: string) => void
      onImeNotice?: (notice: DesktopSkylineImeNotice) => void
      onNavigateBack?: () => void
    } = {},
  ) {
    this.outputDir = options.outputDir ?? ''
    this.frameStore = new SharedFrameStore({
      shmDir: options.shmDir,
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
    })

    this.addon = options.addon === undefined ? loadDesktopSkylineAddon() : options.addon
    const engineLibPath = options.engineLibPath ?? process.env.TINY_FLUTTER_ENGINE_LIB ?? ''
    const flutterAssetsPath = options.flutterAssetsPath ?? process.env.TINY_FLUTTER_ASSETS ?? ''
    const icuDataPath = options.icuDataPath ?? process.env.TINY_FLUTTER_ICU_DATA ?? ''
    this.hasFlutterEngine = Boolean(this.addon && engineLibPath && flutterAssetsPath)
    if (this.addon) {
      this.sessionId = this.addon.createSession(
        this.width,
        this.height,
        this.dpr,
        this.frameStore.shmPath,
        engineLibPath,
        flutterAssetsPath,
        icuDataPath,
      )
      this.windowId = this.sessionId > 0 ? this.addon.windowIdOf(this.sessionId) : 0
      if (this.sessionId > 0) {
        this.addon.setFrameCallback?.(this.sessionId, (_sid, fid, w, h) => {
          if (fid > this.frameId) {
            this.frameId = fid
            this.emitNotice({
              sessionId: this.sessionId,
              shmPath: this.shmPath,
              slotCapacityBytes: this.slotCapacityBytes,
              frameId: fid,
              width: w,
              height: h,
            })
          }
        })
        if (options.onRenderFrame) {
          this.addon.setEventCallback?.(this.sessionId, (_wid, numericPid, numericNid, eventKind, payload) => {
            const pageId = this.reversePageIds.get(numericPid) ?? this.activePageId
            if (!pageId) return
            const adapter = this.pageAdapters.get(pageId)
            adapter?.handleNativeEvent(numericNid, eventKind, payload)
          })
        }
      }
    } else {
      this.sessionId = 0
      this.windowId = 0
    }

    this.onRenderFrameCallback = options.onRenderFrame
    this.onImeNoticeCallback = options.onImeNotice
    this.onNavigateBackCallback = options.onNavigateBack
  }

  private readonly onRenderFrameCallback?: (pageId: string, frameJson: string) => void
  private readonly onImeNoticeCallback?: (notice: DesktopSkylineImeNotice) => void
  private readonly onNavigateBackCallback?: () => void

  get shmPath(): string {
    return this.frameStore.shmPath
  }

  get slotCapacityBytes(): number {
    return this.frameStore.slotCapacityBytes
  }

  getActivePageId(): string | null {
    return this.activePageId
  }

  evaluateWorklet(workletHash: number, code: string, closureJson: string): string | null {
    if (!this.addon?.evalWorkletJson) return null
    const out = this.addon.evalWorkletJson(workletHash, code, closureJson)
    return out && out !== 'null' ? out : null
  }

  numericPageId(pageId: string): number {
    let id = this.pageIds.get(pageId)
    if (!id) {
      id = this.nextNumericPageId++
      this.pageIds.set(pageId, id)
      this.reversePageIds.set(id, pageId)
    }
    return id
  }

  private ensureRustPage(pageId: string, width = this.width, height = this.height, dpr = this.dpr): number {
    const pid = this.numericPageId(pageId)
    if (this.addon && this.windowId > 0 && !this.createdPages.has(pid)) {
      this.addon.createPage(this.windowId, pid, width, height, dpr)
      this.createdPages.add(pid)
      this.addon.pushPageRoute?.(this.windowId, pid)
      const adapter = new SkylinePageBridgeAdapter(
        pageId,
        pid,
        this.windowId,
        this.addon,
        () => this.outputDir,
        () => ({ width: this.width, height: this.height, dpr: this.dpr }),
        (pidStr, frameJson) => this.onRenderFrameCallback?.(pidStr, frameJson),
        (ime) => this.onImeNoticeCallback?.(ime),
        () => this.onNavigateBackCallback?.(),
        this.hasFlutterEngine,
        () => this.portStyledPages.has(pageId),
      )
      this.pageAdapters.set(pageId, adapter)

      const queued = this.pendingServiceOps.get(pageId)
      if (queued && queued.length > 0) {
        this.pendingServiceOps.delete(pageId)
        for (const batch of queued) {
          this.addon.applyOpsBinary(this.windowId, pid, batch)
        }
      }
    }
    return pid
  }

  handleServicePortMessage(msg: ServicePortMessage): void {
    const addon = this.addon
    if (!addon || this.windowId === 0) return
    switch (msg.type) {
      case 'applyOpsBinary': {
        const raw = msg.tsnoBytes as unknown
        const bytes = raw instanceof Uint8Array
          ? raw
          : ArrayBuffer.isView(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : raw instanceof ArrayBuffer
              ? new Uint8Array(raw)
              : new Uint8Array(0)
        if (bytes.byteLength === 0) return
        const pid = this.pageIds.get(msg.pageId)
        if (!pid || !this.createdPages.has(pid)) {
          const q = this.pendingServiceOps.get(msg.pageId) ?? []
          q.push(bytes)
          this.pendingServiceOps.set(msg.pageId, q)
          return
        }
        addon.applyOpsBinary(this.windowId, pid, bytes)
        if (!this.hasFlutterEngine) {
          addon.beginFrame(this.windowId, Math.round(performance.now() * 1000))
        }
        break
      }
      case 'clearStyles': {
        const pid = this.ensureRustPage(msg.pageId)
        this.portStyledPages.delete(msg.pageId)
        addon.clearStyleSheets(this.windowId, pid)
        break
      }
      case 'appendStyle': {
        const pid = this.ensureRustPage(msg.pageId)
        this.portStyledPages.add(msg.pageId)
        addon.appendSourceStylesheet(this.windowId, pid, msg.stylePath, msg.content, msg.scopeId)
        break
      }
      case 'flush':
        if (!this.hasFlutterEngine) {
          addon.beginFrame(this.windowId, Math.round(performance.now() * 1000))
        }
        break
      case 'workletCreateShared': {
        const realId = addon.workletCreateShared(this.windowId, msg.initialJson)
        this.sharedIdMap.set(msg.expectedId, realId)
        break
      }
      case 'workletSetShared': {
        const sid = this.sharedIdMap.get(msg.sharedId) ?? msg.sharedId
        addon.workletSetSharedJson(this.windowId, sid, msg.valueJson)
        break
      }
      case 'workletStartAnim': {
        const sid = this.sharedIdMap.get(msg.sharedId) ?? msg.sharedId
        addon.workletStartAnimationJson(this.windowId, sid, msg.specJson)
        break
      }
      case 'workletCancelAnim': {
        const sid = this.sharedIdMap.get(msg.sharedId) ?? msg.sharedId
        addon.workletCancelAnimation(this.windowId, sid)
        break
      }
      case 'workletRegisterMapper': {
        const pid = this.ensureRustPage(msg.pageId)
        const realDeps = msg.deps.map((d) => this.sharedIdMap.get(d) ?? d)
        const realMapper = addon.workletRegisterMapper(
          this.windowId,
          pid,
          msg.nodeId,
          realDeps,
          msg.workletHash,
          msg.asString,
          msg.closureJson,
        )
        this.mapperIdMap.set(msg.expectedMapperId, realMapper)
        break
      }
      case 'workletUnregisterMapper': {
        const mid = this.mapperIdMap.get(msg.mapperId) ?? msg.mapperId
        this.mapperIdMap.delete(msg.mapperId)
        addon.workletUnregisterMapper(this.windowId, mid)
        break
      }
      case 'workletRegisterEventBinding': {
        const pid = this.ensureRustPage(msg.pageId)
        addon.workletRegisterEventBinding(
          this.windowId,
          pid,
          msg.nodeId,
          msg.eventName,
          msg.workletHash,
          msg.asString,
          msg.closureJson,
        )
        break
      }
      case 'workletUnregisterEventBinding': {
        const pid = this.pageIds.get(msg.pageId)
        if (pid) {
          addon.workletUnregisterEventBinding(this.windowId, pid, msg.nodeId, msg.eventName)
        }
        break
      }
    }
  }

  /** Build a zero-Bridge `@tiny-devkit/runtime` `SkylineNativeBackend` wired directly to Rust. */
  createNativeBackend(): SkylineNativeBackend | null {
    const addon = this.addon
    if (!addon || this.windowId === 0) return null
    const winId = this.windowId
    return {
      ensurePage: (pageId, width, height, dpr) => {
        this.ensureRustPage(pageId, width, height, dpr)
      },
      destroyPage: (pageId) => {
        this.destroySkylinePage(pageId)
      },
      clearStyleSheets: (pageId) => {
        addon.clearStyleSheets(winId, this.numericPageId(pageId))
      },
      appendSourceStylesheet: (pageId, stylePath, content, scopeId = 0) => {
        addon.appendSourceStylesheet(winId, this.numericPageId(pageId), stylePath, content, scopeId)
      },
      appendBincodeStylesheet: (pageId, stylePath, bincode, scopeId = 0) => {
        addon.appendBincodeStylesheet(winId, this.numericPageId(pageId), stylePath, bincode, scopeId)
      },
      applyOperationsBinary: (pageId, tsnoBytes: Uint8Array) => {
        addon.applyOpsBinary(winId, this.numericPageId(pageId), tsnoBytes)
      },
      flush: () => {
        if (!this.hasFlutterEngine) {
          addon.beginFrame(winId, Math.round(performance.now() * 1000))
        }
      },
    }
  }

  /** Build a `@tiny-devkit/api` `NativeWorkletHost` executing Worklets on Rust VSync. */
  createNativeWorkletHost(): NativeWorkletHost | null {
    const addon = this.addon
    if (!addon || this.windowId === 0) return null
    const winId = this.windowId
    return {
      createShared: (initialValue) => addon.workletCreateShared(winId, JSON.stringify(initialValue ?? 0)),
      getShared: (sharedId) => {
        try {
          return JSON.parse(addon.workletGetSharedJson(winId, sharedId))
        } catch {
          return 0
        }
      },
      setShared: (sharedId, value) => {
        addon.workletSetSharedJson(winId, sharedId, JSON.stringify(value ?? null))
      },
      startAnimation: (sharedId, spec) => {
        addon.workletStartAnimationJson(winId, sharedId, JSON.stringify(spec))
      },
      cancelAnimation: (sharedId) => {
        addon.workletCancelAnimation(winId, sharedId)
      },
      registerStyleMapper: (params) => addon.workletRegisterMapper(
        winId,
        this.numericPageId(params.pageId),
        params.nodeId,
        params.deps,
        params.workletHash,
        params.asString,
        params.closureJson,
      ),
      unregisterStyleMapper: (mapperId) => {
        addon.workletUnregisterMapper(winId, mapperId)
      },
      registerEventBinding: (params) => {
        addon.workletRegisterEventBinding(
          winId,
          this.numericPageId(params.pageId),
          params.nodeId,
          params.eventName,
          params.workletHash,
          params.asString,
          params.closureJson,
        )
      },
      unregisterEventBinding: (params) => {
        addon.workletUnregisterEventBinding(
          winId,
          this.numericPageId(params.pageId),
          params.nodeId,
          params.eventName,
        )
      },
    }
  }

  setTextureId(pageId: string, nodeStrId: string, textureId: number): boolean {
    if (!this.addon || this.windowId === 0) return false
    const pid = this.pageIds.get(pageId)
    if (!pid) return false
    return this.addon.setTextureId(this.windowId, pid, nodeStrId, textureId) > 0
  }

  drainEvents(): unknown[] {
    if (!this.addon || this.windowId === 0) return []
    try {
      const parsed = JSON.parse(this.addon.drainEventsJson(this.windowId))
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  drainSliverRequests(): unknown[] {
    if (!this.addon || this.windowId === 0) return []
    try {
      const parsed = JSON.parse(this.addon.drainSliverRequestsJson(this.windowId))
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  traceSetEnabled(enabled: boolean): void {
    if (!this.addon || this.windowId === 0) return
    this.addon.traceSetEnabled?.(this.windowId, enabled)
  }

  traceDrain(): unknown[] {
    if (!this.addon || this.windowId === 0 || !this.addon.traceDrainJson) return []
    try {
      const parsed = JSON.parse(this.addon.traceDrainJson(this.windowId))
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  applyScene(pageId: string, styles: SkylineSceneStyleInput[], opsOrJson: string | Uint8Array): boolean {
    if (!this.addon || this.windowId === 0) return false
    const pid = this.ensureRustPage(pageId, this.width, this.height, this.dpr)
    this.addon.clearStyleSheets(this.windowId, pid)
    for (const sheet of styles) {
      const scope = sheet.scopeId ?? 0
      if (sheet.bincodeBase64) {
        const bytes = Buffer.from(sheet.bincodeBase64, 'base64')
        this.addon.appendBincodeStylesheet(this.windowId, pid, sheet.path, bytes, scope)
      } else if (sheet.content !== undefined) {
        this.addon.appendSourceStylesheet(this.windowId, pid, sheet.path, sheet.content, scope)
      }
    }
    const tsnoBytes = opsOrJson instanceof Uint8Array
      ? opsOrJson
      : encodeTsno(JSON.parse(opsOrJson) as NodeOperation[], TSNO_FLAG_COMPOSED)
    this.addon.applyOpsBinary(this.windowId, pid, tsnoBytes)
    if (!this.hasFlutterEngine) {
      this.addon.beginFrame(this.windowId, Math.round(performance.now() * 1000))
    }
    return true
  }

  inspectPoint(
    pageId: string,
    x: number,
    y: number,
  ): { nodeId: string; rect?: { left: number; top: number; width: number; height: number } } | null {
    if (!this.addon || this.windowId === 0) return null
    const pid = this.pageIds.get(pageId)
    if (!pid) return null
    try {
      const hit = JSON.parse(this.addon.hitTestJson(this.windowId, pid, x, y)) as {
        targetId?: string
        rect?: { left: number; top: number; width: number; height: number }
      } | null
      if (!hit || !hit.targetId) return null
      return { nodeId: hit.targetId, ...(hit.rect ? { rect: hit.rect } : {}) }
    } catch {
      return null
    }
  }

  inspectTree(pageId: string): unknown {
    if (!this.addon || this.windowId === 0) return null
    const pid = this.pageIds.get(pageId)
    if (!pid) return null
    try {
      return JSON.parse(this.addon.inspectTreeJson(this.windowId, pid))
    } catch {
      return null
    }
  }

  getCanvasRects(pageId: string): {
    pageId: string
    scrollTop: number
    rects: Record<string, { left: number; top: number; width: number; height: number }>
  } {
    const scrollTop = this.pageAdapters.get(pageId)?.getScrollTop() ?? 0
    const rects: Record<string, { left: number; top: number; width: number; height: number }> = {}
    const tree = this.inspectTree(pageId)
    if (!tree || typeof tree !== 'object') {
      return { pageId, scrollTop, rects }
    }
    const visit = (node: any, accScrollX: number, accScrollY: number): void => {
      if (!node || typeof node !== 'object') return
      const tag = String(node.tag ?? '').toLowerCase()
      const r = node.rect
      if (tag === 'canvas' || tag === 'wx-canvas' || tag === 'tiny-canvas') {
        if (r && typeof r === 'object') {
          const rect = {
            left: Number(r.left ?? 0) - accScrollX,
            top: Number(r.top ?? 0) - accScrollY,
            width: Number(r.width ?? 0),
            height: Number(r.height ?? 0),
          }
          if (typeof node.domId === 'string' && node.domId) rects[node.domId] = rect
          if (typeof node.id === 'string' && node.id) rects[node.id] = rect
        }
      }
      const nextScrollX = accScrollX + Number(r?.scrollLeft ?? 0)
      const nextScrollY = accScrollY + Number(r?.scrollTop ?? 0)
      if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child, nextScrollX, nextScrollY)
      }
    }
    visit(tree, 0, 0)
    return { pageId, scrollTop, rects }
  }

  getComputedStyle(pageId: string, nodeId: string, props: string[]): {
    computed: Record<string, string>
    rect?: { left: number; top: number; width: number; height: number }
  } | null {
    if (!this.addon || this.windowId === 0) return null
    const pid = this.pageIds.get(pageId)
    if (!pid) return null
    try {
      const computed = JSON.parse(
        this.addon.getComputedStyleJson(this.windowId, pid, nodeId, JSON.stringify(props)),
      ) as Record<string, string>
      const measured = JSON.parse(
        this.addon.measureJson(this.windowId, pid, JSON.stringify([nodeId])),
      ) as Record<string, { left: number; top: number; width: number; height: number }>
      return {
        computed: computed ?? {},
        ...(measured?.[nodeId] ? { rect: measured[nodeId] } : {}),
      }
    } catch {
      return null
    }
  }

  setInlineStyle(pageId: string, nodeId: string, inlineStyle: string): boolean {
    if (!this.addon || this.windowId === 0) return false
    const pid = this.pageIds.get(pageId)
    if (!pid) return false
    const tsno = encodeTsno([{ op: 'setStyle', id: nodeId, value: inlineStyle }], TSNO_FLAG_COMPOSED)
    this.addon.applyOpsBinary(this.windowId, pid, tsno)
    if (!this.hasFlutterEngine) {
      this.addon.beginFrame(this.windowId, Math.round(performance.now() * 1000))
    }
    return true
  }

  private destroySkylinePage(pageId: string): void {
    const adapter = this.pageAdapters.get(pageId)
    adapter?.dispose()
    this.pageAdapters.delete(pageId)
    this.pendingServiceOps.delete(pageId)
    this.portStyledPages.delete(pageId)
    const pid = this.pageIds.get(pageId)
    this.pageIds.delete(pageId)
    if (this.activePageId === pageId) this.activePageId = null
    if (pid) {
      this.reversePageIds.delete(pid)
      this.createdPages.delete(pid)
      if (this.addon && this.windowId > 0) {
        this.addon.popPageRoute?.(this.windowId, 1, false)
        this.addon.destroyPage(this.windowId, pid)
      }
    }
  }

  handleCommand(cmd: SkylineWorkerCommand): { shmPath: string; slotCapacityBytes: number } {
    switch (cmd.type) {
      case 'configureSession':
        this.outputDir = cmd.outputDir
        break
      case 'ensurePage': {
        const nextW = Math.max(1, Math.round(cmd.width))
        const nextH = Math.max(1, Math.round(cmd.height))
        const nextDpr = cmd.dpr > 0 ? cmd.dpr : 2
        const changed = nextW !== this.width || nextH !== this.height || nextDpr !== this.dpr
        this.width = nextW
        this.height = nextH
        this.dpr = nextDpr
        if (changed && this.addon && this.sessionId > 0) {
          this.addon.resizeSession(this.sessionId, this.width, this.height, this.dpr)
        }
        this.ensureRustPage(cmd.pageId, this.width, this.height, this.dpr)
        this.activePageId = cmd.pageId
        break
      }
      case 'focusPage':
        this.ensureRustPage(cmd.pageId, this.width, this.height, this.dpr)
        this.activePageId = cmd.pageId
        break
      case 'resize':
        this.width = Math.max(1, Math.round(cmd.width))
        this.height = Math.max(1, Math.round(cmd.height))
        this.dpr = cmd.dpr > 0 ? cmd.dpr : this.dpr
        if (this.addon && this.sessionId > 0) {
          this.addon.resizeSession(this.sessionId, this.width, this.height, this.dpr)
          for (const pid of this.createdPages) {
            this.addon.setPageViewport(this.windowId, pid, this.width, this.height, this.dpr)
          }
        }
        break
      case 'bridgeFrame':
        this.ensureRustPage(cmd.pageId, this.width, this.height, this.dpr)
        this.pageAdapters.get(cmd.pageId)?.receiveBridgeFrame(cmd.frame)
        break
      case 'pointer':
        if (this.addon && this.sessionId > 0) {
          const p = cmd.payload
          this.addon.sendPointer(
            this.sessionId,
            p.phase,
            p.x,
            p.y,
            p.scrollDx,
            p.scrollDy,
            p.signalKind,
            p.timestampUs,
          )
        }
        break
      case 'textInput':
        if (this.addon && this.sessionId > 0) {
          this.addon.sendTextInput(this.sessionId, cmd.jsonPayload)
        }
        break
      case 'setHighlight': {
        const pid = this.pageIds.get(cmd.pageId)
        if (pid && this.addon && this.windowId > 0) {
          const buf = new Uint8Array(12 + 6)
          buf.set([0x54, 0x53, 0x52, 0x4f], 0)
          const view = new DataView(buf.buffer)
          view.setUint16(4, 1, true)
          view.setUint16(6, 0, true)
          view.setUint32(8, 1, true)
          buf[12] = 0x50
          view.setUint32(13, cmd.nodeId >>> 0, true)
          buf[17] = cmd.visible ? 1 : 0
          this.addon.enqueueRenderOps(this.windowId, pid, buf)
        }
        break
      }
      case 'pageScrollTo':
        this.pageAdapters.get(cmd.pageId)?.scrollPageTo(cmd.scrollTop)
        break
      case 'canvasEvent':
        this.pageAdapters.get(cmd.pageId)?.sendCanvasEvent(cmd.method, cmd.payload)
        break
      case 'traceSetEnabled':
        this.traceSetEnabled(cmd.enabled)
        break
      case 'destroyPage':
        this.destroySkylinePage(cmd.pageId)
        break
      case 'applyScene':
        this.applyScene(cmd.pageId, cmd.styles, cmd.opsJson)
        break
      case 'dispose':
        this.dispose()
        break
      default:
        break
    }
    return { shmPath: this.shmPath, slotCapacityBytes: this.slotCapacityBytes }
  }

  /** Publish an RGBA8888 frame into the ping-pong shared memory file and notify Renderer. */
  publishFrame(rgba: Uint8Array, width: number, height: number): number {
    const writeSlot = 1 - this.activeSlot
    const nextFrameId = this.frameId + 1
    if (!this.frameStore.writeFrame(rgba, width, height, writeSlot, nextFrameId)) {
      return this.frameId
    }
    this.activeSlot = writeSlot
    this.frameId = nextFrameId
    this.emitNotice({
      sessionId: this.sessionId || 1,
      shmPath: this.shmPath,
      slotCapacityBytes: this.slotCapacityBytes,
      frameId: nextFrameId,
      width,
      height,
    })
    return nextFrameId
  }

  getDimensions(): { width: number; height: number; dpr: number } {
    return { width: this.width, height: this.height, dpr: this.dpr }
  }

  dispose(): void {
    for (const adapter of this.pageAdapters.values()) {
      adapter.dispose()
    }
    this.pageAdapters.clear()
    this.pendingServiceOps.clear()
    this.sharedIdMap.clear()
    this.mapperIdMap.clear()
    if (this.addon && this.sessionId > 0) {
      this.addon.destroySession(this.sessionId)
    }
    this.pageIds.clear()
    this.reversePageIds.clear()
    this.createdPages.clear()
    this.frameStore.dispose()
  }
}
