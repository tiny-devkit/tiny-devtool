import fs from 'node:fs'
import path from 'node:path'
import type { TinyDesktopNativeAddon } from '@tiny-devkit/desktop-skyline-embedder'
import type { DesktopSkylineImeNotice } from '../shared/protocol.js'
import {
  SkylineTouchGestureController,
  type SkylineHitResult,
  type SkylineHoverConfig,
  type SkylinePoint,
} from './skyline-touch-controller.js'

const EVT = {
  POINTER_DOWN: 1,
  POINTER_MOVE: 2,
  POINTER_UP: 3,
  POINTER_CANCEL: 4,
  TAP: 5,
  SCROLL: 6,
  INPUT_CHANGE: 7,
  INPUT_FOCUS: 8,
  INPUT_BLUR: 9,
  IMAGE_LOAD: 10,
  IMAGE_ERROR: 11,
  ENGINE_READY: 12,
  SLIVER_MOUNT: 13,
  SLIVER_UNMOUNT: 14,
  NAVIGATE_BACK: 15,
  SWIPER_CHANGE: 16,
  SHEET_SIZE_CHANGE: 17,
  REFRESHER_REFRESH: 18,
  SNAPSHOT_READY: 19,
  REFRESHER_PULLING: 20,
  REFRESHER_RESTORE: 21,
  REFRESHER_ABORT: 22,
  SCROLL_START: 23,
  SCROLL_END: 24,
  DRAG_START: 25,
  DRAGGING: 26,
  DRAG_END: 27,
  INPUT_CONFIRM: 28,
  PAGE_SCROLL: 29,
  PAGE_REACH_BOTTOM: 30,
  PAGE_PULL_DOWN_REFRESH: 31,
  PAGE_SCROLL_DONE: 32,
} as const

function decodeBase64ToBytes(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'))
}

/**
 * Per-page Tiny Bridge v1 protocol handler + native Flutter event translator
 * for Desktop Skyline pages inside `utilityProcess` (ADR-0039).
 */
export class SkylinePageBridgeAdapter {
  private messageCounter = 0
  private pagePath = ''
  private scrollTop = 0
  private readonly touchController: SkylineTouchGestureController

  constructor(
    readonly pageId: string,
    readonly numericPageId: number,
    private readonly windowId: number,
    private readonly addon: TinyDesktopNativeAddon,
    private readonly getOutputDir: () => string,
    private readonly getViewport: () => { width: number; height: number; dpr: number },
    private readonly emitRenderFrame: (pageId: string, frameJson: string) => void,
    private readonly emitImeNotice: (notice: DesktopSkylineImeNotice) => void,
    private readonly emitNavigateBack: () => void,
    private readonly hasFlutterEngine: boolean,
    private readonly hasPortStyles: () => boolean = () => false,
  ) {
    this.touchController = new SkylineTouchGestureController(
      {
        hitTest: (pt) => this.hitTest(pt),
        getHoverConfig: (nodeStrId) => this.getHoverConfig(nodeStrId),
        setHoverActive: (nodeStrId, active) => {
          this.addon.setHoverActive(this.windowId, this.numericPageId, nodeStrId, active)
        },
      },
      (name, hit, pt, touchId) => this.emitPointerEvent(name, hit, pt, touchId),
      (gesture) => this.emitGestureEvent(gesture),
    )
  }

  receiveBridgeFrame(rawFrame: string): void {
    let parsed: { messages?: Array<Record<string, unknown>> }
    try {
      parsed = JSON.parse(rawFrame) as { messages?: Array<Record<string, unknown>> }
    } catch {
      return
    }
    const messages = parsed.messages
    if (!Array.isArray(messages)) return
    for (const msg of messages) {
      this.handleMessage(msg)
    }
  }

  handleNativeEvent(numericNodeId: number, eventKind: number, payloadBytes: Uint8Array): void {
    if (eventKind === EVT.ENGINE_READY || eventKind === EVT.PAGE_SCROLL_DONE) return
    if (eventKind === EVT.NAVIGATE_BACK) {
      this.emitNavigateBack()
      return
    }
    if (eventKind === EVT.SLIVER_MOUNT || eventKind === EVT.SLIVER_UNMOUNT) {
      if (payloadBytes.byteLength >= 4) {
        const nodeStr = this.nodeStrOf(numericNodeId)
        if (nodeStr) {
          const view = new DataView(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength)
          const index = view.getUint32(0, true)
          this.emitTreeEvent(
            eventKind === EVT.SLIVER_MOUNT ? 'slivermount' : 'sliverunmount',
            nodeStr,
            { index },
          )
        }
      }
      return
    }

    let jsonObj: Record<string, any> = {}
    if (payloadBytes.byteLength > 0) {
      try {
        jsonObj = JSON.parse(Buffer.from(payloadBytes).toString('utf8')) as Record<string, any>
      } catch {
        jsonObj = {}
      }
    }

    const pt: SkylinePoint = {
      x: Number(jsonObj.x ?? 0),
      y: Number(jsonObj.y ?? 0),
    }

    switch (eventKind) {
      case EVT.POINTER_DOWN:
        this.touchController.handleTouchBegan(pt, Number(jsonObj.id ?? 1))
        break
      case EVT.POINTER_MOVE:
        this.touchController.handleTouchMoved(
          pt,
          Number(jsonObj.id ?? 1),
          Number(jsonObj.scale ?? 1),
          Number(jsonObj.pointers ?? 1),
        )
        break
      case EVT.POINTER_UP:
        this.touchController.handleTouchEnded(pt, Number(jsonObj.id ?? 1), Boolean(jsonObj.doubleTap))
        break
      case EVT.POINTER_CANCEL:
        this.touchController.handleTouchCancelled(pt, Number(jsonObj.id ?? 1))
        break
      case EVT.SCROLL: {
        const id = typeof jsonObj.id === 'string' ? jsonObj.id : this.nodeStrOf(numericNodeId)
        if (id) {
          this.emitTreeEvent('scroll', id, {
            scrollLeft: jsonObj.scrollLeft ?? 0,
            scrollTop: jsonObj.scrollTop ?? 0,
            scrollWidth: jsonObj.scrollWidth ?? 0,
            scrollHeight: jsonObj.scrollHeight ?? 0,
            deltaX: jsonObj.deltaX ?? 0,
            deltaY: jsonObj.deltaY ?? 0,
          })
          if (jsonObj.hitUpper === true) {
            this.emitTreeEvent('scrolltoupper', id, { direction: jsonObj.upperDirection ?? 'top' })
          }
          if (jsonObj.hitLower === true) {
            this.emitTreeEvent('scrolltolower', id, { direction: jsonObj.lowerDirection ?? 'bottom' })
          }
        }
        break
      }
      case EVT.INPUT_CHANGE: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        if (nodeStr) {
          const value = String(jsonObj.value ?? '')
          this.emitTreeEvent('input', nodeStr, { value, cursor: value.length })
          const lineCount = Math.max(1, value.split('\n').length)
          this.emitTreeEvent('linechange', nodeStr, {
            height: 22 * lineCount,
            heightRpx: 44 * lineCount,
            lineCount,
          })
        }
        break
      }
      case EVT.INPUT_CONFIRM: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        if (nodeStr) {
          this.emitTreeEvent('confirm', nodeStr, { value: String(jsonObj.value ?? '') })
        }
        break
      }
      case EVT.INPUT_FOCUS: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        const value = String(jsonObj.value ?? '')
        this.emitImeNotice({
          focused: true,
          value,
          clientId: Number(jsonObj.clientId ?? 1),
          multiline: Boolean(jsonObj.multiline),
        })
        if (nodeStr) this.emitTreeEvent('focus', nodeStr, { value })
        break
      }
      case EVT.INPUT_BLUR: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        const value = String(jsonObj.value ?? '')
        this.emitImeNotice({ focused: false, value })
        if (nodeStr) this.emitTreeEvent('blur', nodeStr, { value })
        break
      }
      case EVT.IMAGE_LOAD: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        if (nodeStr) {
          this.emitTreeEvent('load', nodeStr, {
            width: jsonObj.width ?? 0,
            height: jsonObj.height ?? 0,
          })
        }
        break
      }
      case EVT.IMAGE_ERROR: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        if (nodeStr) {
          this.emitTreeEvent('error', nodeStr, { errMsg: jsonObj.errMsg ?? 'load failed' })
        }
        break
      }
      case EVT.SWIPER_CHANGE: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        if (nodeStr) {
          const detail = {
            current: jsonObj.current ?? 0,
            currentItemId: '',
            source: jsonObj.source ?? 'touch',
          }
          this.emitTreeEvent('change', nodeStr, detail)
          this.emitTreeEvent('animationfinish', nodeStr, detail)
        }
        break
      }
      case EVT.SHEET_SIZE_CHANGE: {
        const nodeStr = this.nodeStrOf(numericNodeId)
        if (nodeStr) {
          this.emitTreeEvent('sizeupdate', nodeStr, { size: jsonObj.size ?? 0.5 })
        }
        break
      }
      case EVT.REFRESHER_PULLING:
        this.emitNodeIfValid(numericNodeId, 'refresherpulling', { dy: jsonObj.dy ?? 0 })
        break
      case EVT.REFRESHER_REFRESH:
        this.emitNodeIfValid(numericNodeId, 'refresherrefresh', { dy: jsonObj.dy ?? 0 })
        break
      case EVT.REFRESHER_RESTORE:
        this.emitNodeIfValid(numericNodeId, 'refresherrestore', { dy: jsonObj.dy ?? 0 })
        break
      case EVT.REFRESHER_ABORT:
        this.emitNodeIfValid(numericNodeId, 'refresherabort', { dy: jsonObj.dy ?? 0 })
        break
      case EVT.SCROLL_START:
        this.emitNodeIfValid(numericNodeId, 'scrollstart', {
          scrollLeft: jsonObj.scrollLeft ?? 0,
          scrollTop: jsonObj.scrollTop ?? 0,
        })
        break
      case EVT.SCROLL_END:
        this.emitNodeIfValid(numericNodeId, 'scrollend', {
          scrollLeft: jsonObj.scrollLeft ?? 0,
          scrollTop: jsonObj.scrollTop ?? 0,
        })
        break
      case EVT.DRAG_START:
        this.emitNodeIfValid(numericNodeId, 'dragstart', {
          scrollLeft: jsonObj.scrollLeft ?? 0,
          scrollTop: jsonObj.scrollTop ?? 0,
        })
        break
      case EVT.DRAGGING:
        this.emitNodeIfValid(numericNodeId, 'dragging', {
          scrollLeft: jsonObj.scrollLeft ?? 0,
          scrollTop: jsonObj.scrollTop ?? 0,
          deltaX: jsonObj.deltaX ?? 0,
          deltaY: jsonObj.deltaY ?? 0,
        })
        break
      case EVT.DRAG_END:
        this.emitNodeIfValid(numericNodeId, 'dragend', {
          scrollLeft: jsonObj.scrollLeft ?? 0,
          scrollTop: jsonObj.scrollTop ?? 0,
        })
        break
      case EVT.SNAPSHOT_READY:
        this.emitNodeIfValid(numericNodeId, 'snapshotready', {
          requestId: jsonObj.requestId ?? 0,
          pngBase64: jsonObj.pngBase64 ?? '',
        })
        break
      case EVT.PAGE_SCROLL: {
        const top = Number(jsonObj.scrollTop ?? 0)
        const left = Number(jsonObj.scrollLeft ?? 0)
        this.scrollTop = top
        this.addon.setScrollTop(this.windowId, this.numericPageId, top)
        this.emitPageEvent('scroll', { scrollTop: top, scrollLeft: left })
        break
      }
      case EVT.PAGE_REACH_BOTTOM:
        this.emitPageEvent('reachBottom', {
          scrollTop: jsonObj.scrollTop ?? this.scrollTop,
          scrollHeight: jsonObj.scrollHeight ?? 0,
        })
        break
      case EVT.PAGE_PULL_DOWN_REFRESH:
        this.emitPageEvent('pullDownRefresh', { distance: jsonObj.dy ?? 0 })
        break
      default:
        break
    }
  }

  dispose(): void {
    this.touchController.dispose()
  }

  sendCanvasEvent(method: 'imageResult' | 'webglError', payload: Record<string, unknown>): void {
    this.sendMessage('event', 'canvas', method, payload)
  }

  scrollPageTo(scrollTop: number): void {
    const clamped = Math.max(0, Number(scrollTop) || 0)
    this.scrollTop = clamped
    this.addon.setScrollTop(this.windowId, this.numericPageId, clamped)
    this.emitPageEvent('scroll', { scrollTop: clamped, scrollLeft: 0 })
  }

  getScrollTop(): number {
    return this.scrollTop
  }

  private handleMessage(message: Record<string, unknown>): void {
    const kind = String(message.kind ?? '')
    const domain = String(message.domain ?? '')
    const method = String(message.method ?? '')
    const messageId = String(message.messageId ?? '')
    const payload = (message.payload && typeof message.payload === 'object'
      ? message.payload
      : {}) as Record<string, any>

    if (domain === 'runtime' && method === 'hello') {
      this.sendMessage('control', 'runtime', 'ready', {
        protocolVersion: 1,
        role: 'render',
        capabilities: { role: 'render', mode: 'skyline' },
      })
      return
    }

    if (domain === 'runtime' && method === 'bootstrap' && kind === 'control') {
      if (typeof payload.initialPath === 'string') {
        this.pagePath = payload.initialPath
      }
      this.sendReply(messageId, domain, method, {
        status: 'ready',
        currentPath: this.pagePath,
        pageId: this.pageId,
        components: [],
      })
      return
    }

    if (domain === 'tree') {
      switch (method) {
        case 'flow':
          this.handleTreeFlow(payload)
          return
        case 'patch':
          this.handleTreePatch(payload)
          return
        case 'animate':
          this.addon.playAnimationJson(this.windowId, this.numericPageId, JSON.stringify(payload))
          return
        case 'clearAnimate':
          this.addon.clearAnimationJson(this.windowId, this.numericPageId, JSON.stringify(payload))
          return
        case 'measure':
          if (kind === 'control') {
            const ids = Array.isArray(payload.ids) ? payload.ids : []
            let result: unknown = {}
            try {
              result = JSON.parse(
                this.addon.measureJson(this.windowId, this.numericPageId, JSON.stringify(ids)),
              )
            } catch {
              result = {}
            }
            this.sendReply(messageId, domain, method, result)
            return
          }
          break
        case 'inspectTree':
          if (kind === 'control') {
            let tree: unknown = null
            try {
              tree = JSON.parse(this.addon.inspectTreeJson(this.windowId, this.numericPageId))
            } catch {
              tree = null
            }
            this.sendReply(messageId, domain, method, tree)
            return
          }
          break
        default:
          break
      }
    }

    if (kind === 'control' && messageId) {
      this.sendReply(messageId, domain, method, {})
    }
  }

  private handleTreeFlow(payload: Record<string, any>): void {
    if (typeof payload.pagePath === 'string') {
      this.pagePath = payload.pagePath
    }
    if (payload.skylineOptions) {
      this.addon.setFeatureFlagsJson(
        this.windowId,
        this.numericPageId,
        JSON.stringify(payload.skylineOptions),
      )
    }
    const sheets = payload.skylineStyles
    if (Array.isArray(sheets) && sheets.length > 0 && !this.hasPortStyles()) {
      this.addon.clearStyleSheets(this.windowId, this.numericPageId)
      const outDir = this.getOutputDir()
      for (const sheet of sheets) {
        const stylePath = String(sheet.path ?? '')
        const content = String(sheet.content ?? '')
        const scope = Math.max(0, Number(sheet.scopeId ?? 0))
        const relBincode = typeof sheet.bincodeOutputPath === 'string'
          ? sheet.bincodeOutputPath
          : `styles/${stylePath}.fpcssb`
        const bincodeFile = outDir ? path.join(outDir, relBincode) : ''
        if (bincodeFile && fs.existsSync(bincodeFile)) {
          try {
            const bytes = fs.readFileSync(bincodeFile)
            if (bytes.byteLength > 0) {
              this.addon.appendBincodeStylesheet(this.windowId, this.numericPageId, stylePath, bytes, scope)
              continue
            }
          } catch {
            // Fall through to source stylesheet.
          }
        }
        this.addon.appendSourceStylesheet(this.windowId, this.numericPageId, stylePath, content, scope)
      }
    }

    const vp = this.getViewport()
    if (vp.width > 0 && vp.height > 0) {
      this.addon.setPageViewport(this.windowId, this.numericPageId, vp.width, vp.height, vp.dpr)
    }

    this.applyAttachedTsno(payload)
    if (!this.hasFlutterEngine) {
      this.addon.beginFrame(this.windowId, Math.round(performance.now() * 1000))
    }

    this.sendMessage('event', 'tree', 'pageReady', { pageId: this.pageId })
    this.acknowledgeTokens(payload.ack)
  }

  private handleTreePatch(payload: Record<string, any>): void {
    this.applyAttachedTsno(payload)
    if (!this.hasFlutterEngine) {
      this.addon.beginFrame(this.windowId, Math.round(performance.now() * 1000))
    }
    this.acknowledgeTokens(payload.ack)
  }

  private applyAttachedTsno(payload: Record<string, any>): void {
    const b64List = payload._tsnoB64
    const idx = typeof payload.nodeOpsAttachment === 'number' ? payload.nodeOpsAttachment : -1
    if (Array.isArray(b64List) && idx >= 0 && idx < b64List.length && typeof b64List[idx] === 'string') {
      const bytes = decodeBase64ToBytes(b64List[idx])
      if (bytes.byteLength > 0) {
        this.addon.applyOpsBinary(this.windowId, this.numericPageId, bytes)
      }
    }
  }

  private hitTest(pt: SkylinePoint): SkylineHitResult | null {
    try {
      const parsed = JSON.parse(
        this.addon.hitTestJson(this.windowId, this.numericPageId, pt.x, pt.y),
      ) as SkylineHitResult | null
      return parsed && parsed.targetId ? parsed : null
    } catch {
      return null
    }
  }

  private getHoverConfig(nodeStrId: string): SkylineHoverConfig | null {
    try {
      const parsed = JSON.parse(
        this.addon.hoverConfigJson(this.windowId, this.numericPageId, nodeStrId),
      ) as SkylineHoverConfig | null
      return parsed && Array.isArray(parsed.classes) ? parsed : null
    } catch {
      return null
    }
  }

  private nodeStrOf(numericNodeId: number): string {
    if (!numericNodeId) return ''
    const raw = this.addon.nodeStringId(this.windowId, this.numericPageId, numericNodeId)
    return raw && raw !== 'null' ? raw : ''
  }

  private emitNodeIfValid(numericNodeId: number, name: string, detail: Record<string, unknown>): void {
    const nodeStr = this.nodeStrOf(numericNodeId)
    if (nodeStr) this.emitTreeEvent(name, nodeStr, detail)
  }

  private sendMessage(
    kind: 'control' | 'reply' | 'event',
    domain: string,
    method: string,
    payload: Record<string, unknown>,
    replyTo?: string,
  ): void {
    this.messageCounter += 1
    const message: Record<string, unknown> = {
      protocolVersion: 1,
      messageId: `sky-${this.pageId}-${this.messageCounter}`,
      kind,
      domain,
      method,
      source: 'render',
      target: 'host',
      pageId: this.pageId,
      payload,
      timestamp: Date.now(),
    }
    if (replyTo) message.replyTo = replyTo
    this.emitRenderFrame(
      this.pageId,
      JSON.stringify({
        protocolVersion: 1,
        messages: [message],
      }),
    )
  }

  private sendReply(replyTo: string, domain: string, method: string, result: unknown): void {
    this.sendMessage('reply', domain, method, { ok: true, result }, replyTo)
  }

  private acknowledgeTokens(tokens: unknown): void {
    if (!Array.isArray(tokens) || tokens.length === 0) return
    this.sendMessage('event', 'tree', 'ack', { pageId: this.pageId, tokens })
  }

  private emitTreeEvent(name: string, nodeId: string, detail: Record<string, unknown>): void {
    this.sendMessage('event', 'tree', 'event', {
      id: nodeId,
      targetId: nodeId,
      name,
      pageId: this.pageId,
      detail,
    })
  }

  private emitPageEvent(method: string, payload: Record<string, unknown>): void {
    this.sendMessage('event', 'page', method, payload)
  }

  private emitPointerEvent(name: string, hit: SkylineHitResult, pt: SkylinePoint, touchId: number): void {
    if (!hit.targetId) return
    const rect = hit.rect ?? { left: 0, top: 0, width: 0, height: 0 }
    const touchPoint = {
      identifier: touchId,
      pageX: pt.x,
      pageY: pt.y,
      clientX: pt.x,
      clientY: pt.y,
      x: pt.x,
      y: pt.y,
    }
    const geometry = {
      viewId: hit.targetId,
      id: hit.domId ?? '',
      offsetLeft: rect.left,
      offsetTop: rect.top,
      offsetWidth: rect.width,
      offsetHeight: rect.height,
    }
    const isEnd = name === 'touchend' || name === 'touchcancel'
    this.sendMessage('event', 'tree', 'event', {
      id: hit.targetId,
      targetId: hit.targetId,
      name,
      pageId: this.pageId,
      detail: { x: pt.x, y: pt.y },
      touches: isEnd ? [] : [touchPoint],
      changedTouches: [touchPoint],
      target: geometry,
      currentTarget: geometry,
    })
  }

  private emitGestureEvent(params: {
    nodeId: string
    state: number
    point: SkylinePoint
    start: SkylinePoint
    delta: SkylinePoint
    velocity: SkylinePoint
    tag: string
    scale: number
    pointers: number
  }): void {
    this.emitTreeEvent('ongesture', params.nodeId, {
      state: params.state,
      absoluteX: params.point.x,
      absoluteY: params.point.y,
      translationX: params.point.x - params.start.x,
      translationY: params.point.y - params.start.y,
      deltaX: params.delta.x,
      deltaY: params.delta.y,
      velocityX: params.velocity.x,
      velocityY: params.velocity.y,
      scale: params.scale,
      focalX: params.point.x,
      focalY: params.point.y,
      numberOfPointers: params.pointers,
      tag: params.tag,
    })
  }
}
