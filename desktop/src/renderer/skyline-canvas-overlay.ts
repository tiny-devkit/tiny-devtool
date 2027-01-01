import {
  applyWebGLCommand,
  createWebGLSurface,
  disposeWebGLSurface,
  type WebGLCommand,
  type WebGLSurface,
} from './webgl-replay.js'
import type {
  DesktopSkylineCanvasCommandNotice,
  DesktopSkylineCanvasRects,
  TinyDesktopBridge,
  WxmlBoxRect,
} from '../shared/protocol.js'

type CanvasCommand = {
  pageId?: string
  canvasId?: string
  kind?: 'ops' | 'image' | 'release' | 'webgl'
  ops?: unknown[]
  width?: number
  height?: number
  dpr?: number
  imageId?: string
  src?: string
}

type Surface2D = {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  sized: boolean
}

function resolveStyle2D(
  ctx: CanvasRenderingContext2D,
  images: Map<string, HTMLImageElement>,
  value: unknown,
): string | CanvasGradient | CanvasPattern {
  if (!value || typeof value !== 'object') return String(value ?? '')
  const d = value as {
    type?: string
    kind?: 'linear' | 'radial'
    coords?: number[]
    stops?: Array<{ offset?: number; color?: string }>
    imageId?: string
    repetition?: string
  }
  if (d.type === 'gradient') {
    const c = (d.coords ?? []).map((n) => Number(n) || 0)
    const grad = d.kind === 'radial'
      ? ctx.createRadialGradient(c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, c[3] ?? 0, c[4] ?? 0, c[5] ?? 0)
      : ctx.createLinearGradient(c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, c[3] ?? 0)
    for (const s of d.stops ?? []) {
      try {
        grad.addColorStop(Number(s.offset) || 0, String(s.color ?? '#000000'))
      } catch {
        // Ignore invalid stop.
      }
    }
    return grad
  }
  if (d.type === 'pattern') {
    const img = d.imageId ? images.get(d.imageId) : undefined
    if (!img) return 'rgba(0,0,0,0)'
    try {
      return ctx.createPattern(img, d.repetition || 'repeat') ?? 'rgba(0,0,0,0)'
    } catch {
      return 'rgba(0,0,0,0)'
    }
  }
  return String(value)
}

function extractInitAttrs(command: CanvasCommand): Record<string, unknown> | undefined {
  for (const raw of command.ops ?? []) {
    if (Array.isArray(raw) && raw[0] === 'init' && raw[3] && typeof raw[3] === 'object') {
      return raw[3] as Record<string, unknown>
    }
  }
  return undefined
}

/**
 * Hardware-accelerated Chromium Canvas 2D & WebGL overlay for Desktop Skyline pages.
 *
 * Positions real HTML `<canvas>` elements at the laid-out Skyline `<canvas>` node rects
 * directly above `SkylineWebGLSurface` and replays `@tiny-devkit/host-native` 2D & WebGL
 * command batches with image loading and error callbacks.
 */
const ROUTE_PUSH_SETTLE_MS = 320

export class SkylineCanvasOverlay {
  private readonly layer: HTMLDivElement
  private readonly elements = new Map<string, HTMLCanvasElement>()
  private readonly positionedKeys = new Set<string>()
  private readonly surfaces2d = new Map<string, Surface2D>()
  private readonly surfacesWebgl = new Map<string, WebGLSurface>()
  private readonly images = new Map<string, Map<string, HTMLImageElement>>()
  private readonly rectsByPage = new Map<string, Record<string, WxmlBoxRect>>()
  private readonly settledPages = new Set<string>()
  private readonly cleanups: Array<() => void> = []
  private activePageId = ''
  private visible = false
  private revealTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    container: HTMLElement,
    private readonly bridge: TinyDesktopBridge['skyline'],
  ) {
    this.layer = container.ownerDocument.createElement('div')
    this.layer.dataset.tinySkylineCanvasLayer = 'true'
    this.layer.style.position = 'absolute'
    this.layer.style.inset = '0'
    this.layer.style.overflow = 'hidden'
    this.layer.style.pointerEvents = 'none'
    this.layer.style.zIndex = '4'
    this.layer.style.display = 'none'
    this.layer.style.opacity = '0'
    container.appendChild(this.layer)

    this.cleanups.push(
      this.bridge.onCanvasCommand((notice: DesktopSkylineCanvasCommandNotice) => {
        if (notice.rects) {
          this.rectsByPage.set(notice.pageId, notice.rects)
        }
        this.applyEnvelope(notice.pageId, notice.command as CanvasCommand)
      }),
      this.bridge.onCanvasRects((notice: DesktopSkylineCanvasRects) => {
        this.rectsByPage.set(notice.pageId, notice.rects)
        if (notice.pageId === this.activePageId) {
          this.syncElementPositions(notice.pageId)
        }
      }),
    )
  }

  setActivePage(pageId: string): void {
    const changed = this.activePageId !== pageId
    this.activePageId = pageId
    if (changed) {
      this.cancelRevealTimer()
      if (!pageId || !this.settledPages.has(pageId)) {
        this.layer.style.transition = 'none'
        this.layer.style.opacity = '0'
      }
      if (this.visible && pageId) {
        this.scheduleRevealForActivePage(pageId)
      }
    }
    this.syncVisibility()
    this.syncElementPositions(pageId)
  }

  setVisible(visible: boolean): void {
    this.visible = visible
    if (!visible) {
      this.cancelRevealTimer()
      this.layer.style.transition = 'none'
      this.layer.style.opacity = '0'
      this.layer.style.display = 'none'
      return
    }
    this.layer.style.display = 'block'
    this.syncVisibility()
    if (this.activePageId) {
      this.scheduleRevealForActivePage(this.activePageId)
    }
  }

  dispose(): void {
    this.cancelRevealTimer()
    for (const off of this.cleanups.splice(0)) off()
    for (const glSurface of this.surfacesWebgl.values()) {
      disposeWebGLSurface(glSurface)
    }
    this.surfacesWebgl.clear()
    this.surfaces2d.clear()
    this.elements.clear()
    this.positionedKeys.clear()
    this.images.clear()
    this.rectsByPage.clear()
    this.settledPages.clear()
    this.layer.remove()
  }

  private cancelRevealTimer(): void {
    if (this.revealTimer !== null) {
      clearTimeout(this.revealTimer)
      this.revealTimer = null
    }
  }

  private scheduleRevealForActivePage(pageId: string): void {
    this.cancelRevealTimer()
    if (this.settledPages.has(pageId)) {
      this.layer.style.transition = 'none'
      this.layer.style.opacity = '1'
      return
    }
    this.layer.style.transition = 'none'
    this.layer.style.opacity = '0'
    // Wait for Flutter SkylineCustomPageRoute's 300ms Cupertino slide-in transition
    // to finish before revealing the HTML canvas overlay so canvases never float on
    // screen ahead of the incoming page.
    this.revealTimer = setTimeout(() => {
      this.revealTimer = null
      this.settledPages.add(pageId)
      if (!this.visible || this.activePageId !== pageId) return
      this.syncElementPositions(pageId)
      this.layer.style.transition = 'opacity 120ms ease-out'
      this.layer.style.opacity = '1'
    }, ROUTE_PUSH_SETTLE_MS)
  }

  private keyOf(pageId: string, canvasId: string): string {
    return `${pageId}::${canvasId}`
  }

  private getImageMap(key: string): Map<string, HTMLImageElement> {
    let map = this.images.get(key)
    if (!map) {
      map = new Map()
      this.images.set(key, map)
    }
    return map
  }

  private ensureCanvasElement(pageId: string, canvasId: string): HTMLCanvasElement {
    const key = this.keyOf(pageId, canvasId)
    let el = this.elements.get(key)
    if (!el) {
      el = this.layer.ownerDocument.createElement('canvas')
      el.dataset.pageId = pageId
      el.dataset.canvasId = canvasId
      el.style.position = 'absolute'
      el.style.pointerEvents = 'none'
      el.style.display = 'none'
      this.layer.appendChild(el)
      this.elements.set(key, el)
    }
    this.applyRectToElement(el, pageId, canvasId)
    return el
  }

  private applyRectToElement(el: HTMLCanvasElement, pageId: string, canvasId: string): void {
    const key = this.keyOf(pageId, canvasId)
    const map = this.rectsByPage.get(pageId)
    if (!map) return
    const rect = map[canvasId] ?? Object.values(map)[0]
    if (!rect || rect.width <= 0 || rect.height <= 0) return
    el.style.left = `${rect.left}px`
    el.style.top = `${rect.top}px`
    el.style.width = `${rect.width}px`
    el.style.height = `${rect.height}px`
    this.positionedKeys.add(key)
    el.style.display = this.visible && pageId === this.activePageId ? 'block' : 'none'
  }

  private syncElementPositions(pageId: string): void {
    for (const [key, el] of this.elements) {
      if (!key.startsWith(`${pageId}::`)) continue
      const canvasId = key.slice(pageId.length + 2)
      this.applyRectToElement(el, pageId, canvasId)
    }
  }

  private syncVisibility(): void {
    for (const [key, el] of this.elements) {
      const belongs = key.startsWith(`${this.activePageId}::`)
      el.style.display = this.visible && belongs && this.positionedKeys.has(key) ? 'block' : 'none'
    }
  }

  private applyEnvelope(pageId: string, command: CanvasCommand): void {
    const canvasId = String(command.canvasId || 'canvas')
    const key = this.keyOf(pageId, canvasId)

    if (command.kind === 'release') {
      const gls = this.surfacesWebgl.get(key)
      if (gls) {
        disposeWebGLSurface(gls)
        this.surfacesWebgl.delete(key)
      }
      this.surfaces2d.delete(key)
      this.images.delete(key)
      const el = this.elements.get(key)
      if (el) {
        el.remove()
        this.elements.delete(key)
      }
      this.positionedKeys.delete(key)
      if (![...this.elements.keys()].some((k) => k.startsWith(`${pageId}::`))) {
        this.settledPages.delete(pageId)
      }
      return
    }

    if (command.kind === 'image' && command.imageId && typeof command.src === 'string') {
      const img = new Image()
      const map = this.getImageMap(key)
      img.onload = () => {
        map.set(command.imageId!, img)
        this.bridge.sendCanvasImageResult({
          pageId,
          canvasId,
          imageId: command.imageId!,
          width: img.naturalWidth,
          height: img.naturalHeight,
          loaded: true,
        })
      }
      img.onerror = () => {
        this.bridge.sendCanvasImageResult({
          pageId,
          canvasId,
          imageId: command.imageId!,
          width: 0,
          height: 0,
          loaded: false,
        })
      }
      img.src = command.src
      return
    }

    const canvasEl = this.ensureCanvasElement(pageId, canvasId)

    if (command.kind === 'webgl') {
      let glSurface = this.surfacesWebgl.get(key)
      if (!glSurface) {
        const created = createWebGLSurface(canvasEl, {
          preserveDrawingBuffer: true,
          ...(extractInitAttrs(command) ?? {}),
        })
        if (!created) return
        glSurface = created
        this.surfacesWebgl.set(key, glSurface)
      }
      applyWebGLCommand(
        glSurface,
        command as WebGLCommand,
        this.getImageMap(key),
        (cid, code) => this.bridge.sendCanvasWebGLError({ pageId, canvasId: cid, code }),
        'devtools-skyline',
      )
      return
    }

    let surf = this.surfaces2d.get(key)
    if (!surf) {
      const ctx = canvasEl.getContext('2d')
      if (!ctx) return
      surf = { canvas: canvasEl, ctx, sized: false }
      this.surfaces2d.set(key, surf)
    }

    const w = Math.max(1, Math.round(Number(command.width) || canvasEl.clientWidth || 300))
    const h = Math.max(1, Math.round(Number(command.height) || canvasEl.clientHeight || 150))
    if (!surf.sized || surf.canvas.width !== w || surf.canvas.height !== h) {
      surf.canvas.width = w
      surf.canvas.height = h
      surf.sized = true
      const nextCtx = surf.canvas.getContext('2d')
      if (nextCtx) surf.ctx = nextCtx
    }

    const ctx = surf.ctx
    const imgs = this.getImageMap(key)
    for (const raw of command.ops ?? []) {
      if (!Array.isArray(raw) || raw.length === 0) continue
      const [name, ...args] = raw as [string, ...any[]]
      try {
        switch (name) {
          case 'set': {
            const [prop, val] = args as [string, unknown]
            if (prop === 'fillStyle' || prop === 'strokeStyle') {
              ;(ctx as any)[prop] = resolveStyle2D(ctx, imgs, val)
            } else {
              ;(ctx as any)[prop] = val
            }
            break
          }
          case 'resize': {
            const nw = Number(args[0]) || 0
            const nh = Number(args[1]) || 0
            if (nw > 0 && nh > 0) {
              surf.canvas.width = nw
              surf.canvas.height = nh
              surf.sized = true
            }
            break
          }
          case 'setLineDash':
            ctx.setLineDash((args[0] as number[]) ?? [])
            break
          case 'drawImage': {
            const imgRef = args[0]
            const img = typeof imgRef === 'string'
              ? imgs.get(imgRef)
              : imgRef && typeof imgRef === 'object' && typeof imgRef.imageId === 'string'
                ? imgs.get(imgRef.imageId)
                : undefined
            if (img) {
              ;(ctx.drawImage as (...a: any[]) => void)(img, ...args.slice(1))
            }
            break
          }
          default: {
            const fn = (ctx as any)[name]
            if (typeof fn === 'function') {
              fn.apply(ctx, args)
            }
            break
          }
        }
      } catch {
        // Ignore single invalid draw op so remaining ops still paint.
      }
    }
  }
}
