export type SkylinePoint = { x: number; y: number }

export type SkylineHitGesture = {
  id: string
  kind: string
  tag?: string
  simultaneousHandlers?: string[]
}

export type SkylineHitResult = {
  targetId?: string
  domId?: string
  disabled?: boolean
  rect?: { left: number; top: number; width: number; height: number }
  path?: string[]
  gestures?: SkylineHitGesture[]
}

export type SkylineHoverConfig = {
  classes: string[]
  startTime: number
  stayTime: number
  stopPropagation: boolean
}

export interface SkylineTouchGateway {
  hitTest(point: SkylinePoint): SkylineHitResult | null
  getHoverConfig(nodeStrId: string): SkylineHoverConfig | null
  setHoverActive(nodeStrId: string, active: boolean): void
}

type ActiveTouch = {
  id: number
  start: SkylinePoint
  last: SkylinePoint
  lastTimeMs: number
  hit: SkylineHitResult
  moved: boolean
  longpressed: boolean
  longpressTimer: ReturnType<typeof setTimeout> | null
  claimedPanIds: Set<string>
}

/**
 * Processes raw pointer events forwarded from Flutter `dart:ffi` into WeChat
 * touch, tap, double-tap, longpress, hover, and Skyline gesture-handler events.
 *
 * Parity port of iOS `SkylineTouchGestureController`.
 */
export class SkylineTouchGestureController {
  private activeTouch: ActiveTouch | null = null
  private activeHoverNodes: string[] = []
  private hoverStartTimer: ReturnType<typeof setTimeout> | null = null
  private hoverStayTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly gateway: SkylineTouchGateway,
    private readonly emitPointer: (name: string, hit: SkylineHitResult, point: SkylinePoint, touchId: number) => void,
    private readonly emitGesture: (params: {
      nodeId: string
      state: number
      point: SkylinePoint
      start: SkylinePoint
      delta: SkylinePoint
      velocity: SkylinePoint
      tag: string
      scale: number
      pointers: number
    }) => void,
  ) {}

  handleTouchBegan(point: SkylinePoint, touchId: number): void {
    const hit = this.gateway.hitTest(point)
    if (!hit || !hit.targetId) return

    if (this.activeTouch?.longpressTimer) {
      clearTimeout(this.activeTouch.longpressTimer)
    }

    const timer = setTimeout(() => {
      if (!this.activeTouch || this.activeTouch.id !== touchId || this.activeTouch.moved) return
      if (hit.disabled) return
      this.activeTouch.longpressed = true
      this.emitPointer('longpress', hit, point, touchId)
    }, 350)

    this.activeTouch = {
      id: touchId,
      start: point,
      last: point,
      lastTimeMs: Date.now(),
      hit,
      moved: false,
      longpressed: false,
      longpressTimer: timer,
      claimedPanIds: new Set(),
    }

    this.startHover(hit.path ?? [hit.targetId])
    this.emitPointer('touchstart', hit, point, touchId)
  }

  handleTouchMoved(point: SkylinePoint, touchId: number, scale = 1.0, pointers = 1): void {
    const state = this.activeTouch
    if (!state || state.id !== touchId) return
    const now = Date.now()
    const dt = Math.max(0.001, (now - state.lastTimeMs) / 1000)
    const stepDx = point.x - state.last.x
    const stepDy = point.y - state.last.y
    const totalDx = point.x - state.start.x
    const totalDy = point.y - state.start.y

    if (Math.hypot(totalDx, totalDy) > 6 || pointers >= 2) {
      if (!state.moved) {
        this.endHover()
      }
      state.moved = true
      if (state.longpressTimer) {
        clearTimeout(state.longpressTimer)
        state.longpressTimer = null
      }
    }

    const gestures = state.hit.gestures
    if (state.moved && Array.isArray(gestures) && gestures.length > 0) {
      const delta = { x: stepDx, y: stepDy }
      const velocity = { x: stepDx / dt, y: stepDy / dt }
      if (state.claimedPanIds.size === 0) {
        let primarySimultaneous = new Set<string>()
        let primaryTag = ''
        for (const g of gestures) {
          if (!g.id || !g.kind) continue
          const tag = g.tag ?? ''
          const simList = new Set(g.simultaneousHandlers ?? [])
          const matches =
            g.kind === 'pan'
            || (g.kind === 'scale' && pointers >= 2)
            || (g.kind === 'horizontal-drag' && Math.abs(totalDx) >= Math.abs(totalDy))
            || (g.kind === 'vertical-drag' && Math.abs(totalDy) >= Math.abs(totalDx))
          if (!matches) continue
          if (state.claimedPanIds.size === 0) {
            state.claimedPanIds.add(g.id)
            primaryTag = tag
            primarySimultaneous = simList
            this.emitGesture({ nodeId: g.id, state: 1, point, start: state.start, delta, velocity, tag, scale, pointers })
          } else if (
            (tag && primarySimultaneous.has(tag))
            || (primaryTag && simList.has(primaryTag))
          ) {
            state.claimedPanIds.add(g.id)
            this.emitGesture({ nodeId: g.id, state: 1, point, start: state.start, delta, velocity, tag, scale, pointers })
          }
        }
      }
      for (const gid of state.claimedPanIds) {
        const tag = gestures.find((item) => item.id === gid)?.tag ?? ''
        this.emitGesture({ nodeId: gid, state: 2, point, start: state.start, delta, velocity, tag, scale, pointers })
      }
    }

    state.last = point
    state.lastTimeMs = now
    this.emitPointer('touchmove', state.hit, point, touchId)
  }

  handleTouchEnded(point: SkylinePoint, touchId: number, doubleTap = false): void {
    const state = this.activeTouch
    if (!state || state.id !== touchId) return
    this.activeTouch = null
    if (state.longpressTimer) clearTimeout(state.longpressTimer)
    this.endHover()

    for (const gid of state.claimedPanIds) {
      this.emitGesture({
        nodeId: gid,
        state: 3,
        point,
        start: state.start,
        delta: { x: 0, y: 0 },
        velocity: { x: 0, y: 0 },
        tag: '',
        scale: 1,
        pointers: 1,
      })
    }

    this.emitPointer('touchend', state.hit, point, touchId)
    if (!state.moved && !state.longpressed) {
      const releaseHit = this.gateway.hitTest(point) ?? state.hit
      if (releaseHit.disabled) return
      const gestures = releaseHit.gestures
      if (Array.isArray(gestures) && gestures.length > 0) {
        const targetKind = doubleTap ? 'double-tap' : 'tap'
        const g = gestures.find((item) => item.kind === targetKind) ?? gestures.find((item) => item.kind === 'tap')
        if (g?.id) {
          const tag = g.tag ?? ''
          const zero = { x: 0, y: 0 }
          this.emitGesture({ nodeId: g.id, state: 1, point, start: state.start, delta: zero, velocity: zero, tag, scale: 1, pointers: 1 })
          this.emitGesture({ nodeId: g.id, state: 2, point, start: state.start, delta: zero, velocity: zero, tag, scale: 1, pointers: 1 })
          this.emitGesture({ nodeId: g.id, state: 3, point, start: state.start, delta: zero, velocity: zero, tag, scale: 1, pointers: 1 })
        }
      }
      this.emitPointer('tap', releaseHit, point, touchId)
    }
  }

  handleTouchCancelled(point: SkylinePoint, touchId: number): void {
    const state = this.activeTouch
    if (!state || state.id !== touchId) return
    this.activeTouch = null
    if (state.longpressTimer) clearTimeout(state.longpressTimer)
    this.endHover()
    for (const gid of state.claimedPanIds) {
      this.emitGesture({
        nodeId: gid,
        state: 4,
        point,
        start: state.start,
        delta: { x: 0, y: 0 },
        velocity: { x: 0, y: 0 },
        tag: '',
        scale: 1,
        pointers: 1,
      })
    }
    this.emitPointer('touchcancel', state.hit, point, touchId)
  }

  dispose(): void {
    if (this.activeTouch?.longpressTimer) clearTimeout(this.activeTouch.longpressTimer)
    this.activeTouch = null
    if (this.hoverStartTimer) clearTimeout(this.hoverStartTimer)
    if (this.hoverStayTimer) clearTimeout(this.hoverStayTimer)
    this.clearHoverClasses()
  }

  private startHover(path: string[]): void {
    if (this.hoverStartTimer) clearTimeout(this.hoverStartTimer)
    if (this.hoverStayTimer) clearTimeout(this.hoverStayTimer)
    this.clearHoverClasses()

    const targets: Array<{ id: string; cfg: SkylineHoverConfig }> = []
    for (const nodeId of path) {
      const cfg = this.gateway.getHoverConfig(nodeId)
      if (cfg && cfg.classes.length > 0) {
        targets.push({ id: nodeId, cfg })
        if (cfg.stopPropagation) break
      }
    }
    if (targets.length === 0) return
    const delay = Math.max(0, targets[0]!.cfg.startTime ?? 50)
    this.hoverStartTimer = setTimeout(() => {
      if (!this.activeTouch) return
      for (const t of targets) {
        this.gateway.setHoverActive(t.id, true)
        this.activeHoverNodes.push(t.id)
      }
    }, delay)
  }

  private endHover(): void {
    if (this.hoverStartTimer) {
      clearTimeout(this.hoverStartTimer)
      this.hoverStartTimer = null
    }
    if (this.activeHoverNodes.length === 0) return
    const firstCfg = this.gateway.getHoverConfig(this.activeHoverNodes[0]!)
    const stay = Math.max(0, firstCfg?.stayTime ?? 400)
    const toClear = [...this.activeHoverNodes]
    this.activeHoverNodes = []
    this.hoverStayTimer = setTimeout(() => {
      for (const id of toClear) {
        this.gateway.setHoverActive(id, false)
      }
    }, stay)
  }

  private clearHoverClasses(): void {
    for (const id of this.activeHoverNodes.splice(0)) {
      this.gateway.setHoverActive(id, false)
    }
  }
}
