import { TINY_ENGINE_NAMING } from '@tiny-devkit/manifest'
import { mountNativeWebViewPage } from '@tiny-devkit/host-native/webview'

interface DesktopRenderPreloadBridge {
  postNative(payload: Record<string, unknown>): void
  onReceiveFrame(cb: (raw: string) => void): void
  onHostEvent(cb: (evt: { name?: string; payload?: unknown }) => void): void
  onBindPage(cb: (appId: string, pageId: string) => void): void
  onInspectDom(cb: (req: { action: string; payload?: unknown }) => unknown): void
}

type DesktopRenderWindow = Window & {
  __tinyDesktopRenderBridge?: DesktopRenderPreloadBridge
  __tinyRenderReceive?: (raw: string) => void
  __tinyRenderHostEvent?: (evt: { name?: string; payload?: unknown }) => void
  __tinyRenderBindPage?: (appId: string, pageId: string) => void
  __tinyNativeCanvasCommand?: (payload: string | Record<string, unknown>) => void
}

const win = window as DesktopRenderWindow
const bridge = win.__tinyDesktopRenderBridge

if (!bridge) {
  throw new Error('__tinyDesktopRenderBridge preload missing in Guest <webview>')
}

// Disable browser text selection inside mini-program WebView (matching WeChat),
// while preserving selection on inputs/textareas and `<text user-select>` / `<rich-text user-select>`.
;(function installWebViewSelectionGuard() {
  const style = document.createElement('style')
  style.dataset.tinyWebviewGuard = '1'
  style.textContent = [
    'html, body, #app, tiny-page, tiny-view, tiny-text, tiny-button, tiny-label, tiny-scroll-view, tiny-swiper {',
    '  -webkit-user-select: none !important;',
    '  user-select: none !important;',
    '  -webkit-touch-callout: none !important;',
    '  -webkit-user-drag: none;',
    '}',
    'tiny-text { cursor: default !important; }',
    'input, textarea, [contenteditable="true"], .__wa_selectable_region, tiny-text[user-select], tiny-text[selectable], tiny-rich-text[user-select] {',
    '  -webkit-user-select: text !important;',
    '  user-select: text !important;',
    '  cursor: text !important;',
    '}',
  ].join('\n')
  ;(document.head || document.documentElement).appendChild(style)

  const isEditableOrSelectable = (target: EventTarget | null): boolean => {
    let cur = target as Node | null
    while (cur) {
      if (cur instanceof HTMLElement) {
        const tag = cur.tagName.toLowerCase()
        if (tag === 'input' || tag === 'textarea' || cur.isContentEditable) return true
        if (
          cur.classList.contains('__wa_selectable_region')
          || (tag === 'tiny-text' && (cur.hasAttribute('user-select') || cur.hasAttribute('selectable')))
          || (tag === 'tiny-rich-text' && cur.hasAttribute('user-select'))
        ) {
          return true
        }
      }
      const root = cur.getRootNode?.()
      if (cur.parentNode) cur = cur.parentNode
      else if (root instanceof ShadowRoot) cur = root.host
      else break
    }
    return false
  }

  document.addEventListener('selectstart', (e) => {
    if (!isEditableOrSelectable(e.target)) {
      e.preventDefault()
    }
  })

  // Mobile touch-drag scroll + inertial fling simulation for Desktop WebView simulator
  // (matching WeChat IDE mouse-hold drag scrolling on both page root and nested <scroll-view>).
  const DRAG_SLOP_PX = 6
  const INTERACTIVE_DRAG_TAGS = new Set([
    'input',
    'textarea',
    'select',
    'option',
    'tiny-slider',
    'tiny-movable-view',
    'tiny-swiper',
    'tiny-picker-view',
    'tiny-canvas',
  ])

  const shouldSkipDragScroll = (path: EventTarget[]): boolean => {
    for (const node of path) {
      if (!(node instanceof HTMLElement)) continue
      const tag = node.tagName.toLowerCase()
      if (INTERACTIVE_DRAG_TAGS.has(tag) || node.isContentEditable) return true
      if (
        node.classList.contains('__wa_selectable_region')
        || (tag === 'tiny-text' && (node.hasAttribute('user-select') || node.hasAttribute('selectable')))
        || (tag === 'tiny-rich-text' && node.hasAttribute('user-select'))
      ) {
        return true
      }
    }
    return false
  }

  type ScrollTarget = {
    el: HTMLElement
    canX: boolean
    canY: boolean
    isDocRoot: boolean
  }

  const collectScrollTargets = (path: EventTarget[]): ScrollTarget[] => {
    const out: ScrollTarget[] = []
    const seen = new Set<HTMLElement>()
    const scrollingRoot = (document.scrollingElement || document.documentElement) as HTMLElement

    for (const node of path) {
      if (!(node instanceof HTMLElement) || seen.has(node)) continue
      if (node === document.documentElement || node === document.body) continue
      const cs = window.getComputedStyle(node)
      const oy = cs.overflowY
      const ox = cs.overflowX
      const canY = (oy === 'auto' || oy === 'scroll' || oy === 'overlay')
        && node.scrollHeight > node.clientHeight + 1
      const canX = (ox === 'auto' || ox === 'scroll' || ox === 'overlay')
        && node.scrollWidth > node.clientWidth + 1
      if (canX || canY) {
        seen.add(node)
        out.push({ el: node, canX, canY, isDocRoot: false })
      }
    }

    const rootCs = window.getComputedStyle(document.documentElement)
    const bodyCs = document.body ? window.getComputedStyle(document.body) : null
    const rootDisabledY = rootCs.overflowY === 'hidden' || bodyCs?.overflowY === 'hidden'
    const rootDisabledX = rootCs.overflowX === 'hidden' || bodyCs?.overflowX === 'hidden'
    const rootCanY = !rootDisabledY && scrollingRoot.scrollHeight > window.innerHeight + 1
    const rootCanX = !rootDisabledX && scrollingRoot.scrollWidth > window.innerWidth + 1
    if (rootCanX || rootCanY) {
      out.push({ el: scrollingRoot, canX: rootCanX, canY: rootCanY, isDocRoot: true })
    }
    return out
  }

  const applyScrollDelta = (targets: ScrollTarget[], dx: number, dy: number): { movedX: number; movedY: number } => {
    let remX = dx
    let remY = dy
    let movedX = 0
    let movedY = 0
    for (const t of targets) {
      if (Math.abs(remY) > 0.01 && t.canY) {
        const before = t.el.scrollTop
        const maxY = t.isDocRoot
          ? Math.max(0, t.el.scrollHeight - window.innerHeight)
          : Math.max(0, t.el.scrollHeight - t.el.clientHeight)
        const next = Math.max(0, Math.min(maxY, before + remY))
        const applied = next - before
        if (Math.abs(applied) > 0.01) {
          t.el.scrollTop = next
          movedY += applied
          remY -= applied
        }
      }
      if (Math.abs(remX) > 0.01 && t.canX) {
        const before = t.el.scrollLeft
        const maxX = t.isDocRoot
          ? Math.max(0, t.el.scrollWidth - window.innerWidth)
          : Math.max(0, t.el.scrollWidth - t.el.clientWidth)
        const next = Math.max(0, Math.min(maxX, before + remX))
        const applied = next - before
        if (Math.abs(applied) > 0.01) {
          t.el.scrollLeft = next
          movedX += applied
          remX -= applied
        }
      }
      if (Math.abs(remX) <= 0.01 && Math.abs(remY) <= 0.01) break
    }
    return { movedX, movedY }
  }

  let dragActive = false
  let dragEngaged = false
  let dragAxis: 'none' | 'x' | 'y' = 'none'
  let startX = 0
  let startY = 0
  let lastX = 0
  let lastY = 0
  let activeTargets: ScrollTarget[] = []
  let samples: Array<{ t: number; dx: number; dy: number }> = []
  let flingRaf = 0
  let suppressClickUntil = 0

  const stopFling = () => {
    if (flingRaf) {
      cancelAnimationFrame(flingRaf)
      flingRaf = 0
    }
  }

  window.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) {
      suppressClickUntil = 0
      e.preventDefault()
      e.stopImmediatePropagation()
    }
  }, { capture: true })

  window.addEventListener('wheel', stopFling, { passive: true })
  window.addEventListener('touchstart', stopFling, { passive: true })
  window.addEventListener('tiny:cancelFling', stopFling)

  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return
    stopFling()
    dragActive = false
    dragEngaged = false
    dragAxis = 'none'
    activeTargets = []
    samples = []
    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    if (shouldSkipDragScroll(path)) return
    const targets = collectScrollTargets(path)
    if (targets.length === 0) return
    dragActive = true
    activeTargets = targets
    startX = e.clientX
    startY = e.clientY
    lastX = e.clientX
    lastY = e.clientY
  }, { passive: true })

  window.addEventListener('mousemove', (e) => {
    if (!dragActive) return
    if ((e.buttons & 1) === 0) {
      dragActive = false
      return
    }
    const stepX = e.clientX - lastX
    const stepY = e.clientY - lastY
    lastX = e.clientX
    lastY = e.clientY

    if (!dragEngaged) {
      const totalX = e.clientX - startX
      const totalY = e.clientY - startY
      if (Math.hypot(totalX, totalY) < DRAG_SLOP_PX) return

      // Yield downward pull at scrollTop === 0 to native/page-lifecycle pull-down refresh.
      const primary = activeTargets[0]!
      const atTopPullDown = totalY > 0 && Math.abs(totalY) >= Math.abs(totalX) && primary.el.scrollTop <= 0
      if (atTopPullDown) {
        dragActive = false
        return
      }

      const anyX = activeTargets.some((t) => t.canX)
      const anyY = activeTargets.some((t) => t.canY)
      if (anyX && !anyY) dragAxis = 'x'
      else if (anyY && !anyX) dragAxis = 'y'
      else dragAxis = Math.abs(totalX) > Math.abs(totalY) ? 'x' : 'y'
      dragEngaged = true
    }

    const scrollDx = dragAxis === 'x' ? -stepX : 0
    const scrollDy = dragAxis === 'y' ? -stepY : 0
    applyScrollDelta(activeTargets, scrollDx, scrollDy)

    const now = performance.now()
    samples.push({ t: now, dx: scrollDx, dy: scrollDy })
    const cutoff = now - 90
    while (samples.length > 1 && samples[0]!.t < cutoff) samples.shift()
  }, { passive: true })

  const finishDrag = () => {
    if (!dragActive) return
    const wasEngaged = dragEngaged
    const targets = activeTargets
    const axis = dragAxis
    dragActive = false
    dragEngaged = false
    activeTargets = []

    if (!wasEngaged) return
    suppressClickUntil = Date.now() + 280

    const now = performance.now()
    const recent = samples.filter((s) => now - s.t <= 90)
    samples = []
    if (recent.length === 0) return
    const spanMs = Math.max(16, now - recent[0]!.t)
    let sumX = 0
    let sumY = 0
    for (const s of recent) {
      sumX += s.dx
      sumY += s.dy
    }
    let vx = axis === 'x' ? (sumX / spanMs) * 1000 : 0
    let vy = axis === 'y' ? (sumY / spanMs) * 1000 : 0
    if (Math.hypot(vx, vy) < 80) return

    let prevTime = now
    const stepFling = (ts: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (ts - prevTime) / 1000))
      prevTime = ts
      const decay = Math.exp(-dt * 4.2)
      const dx = vx * dt
      const dy = vy * dt
      const { movedX, movedY } = applyScrollDelta(targets, dx, dy)
      vx *= decay
      vy *= decay
      const stillMoving = (axis === 'x' ? Math.abs(movedX) > 0.05 && Math.abs(vx) > 20 : Math.abs(movedY) > 0.05 && Math.abs(vy) > 20)
      if (stillMoving) {
        flingRaf = requestAnimationFrame(stepFling)
      } else {
        flingRaf = 0
      }
    }
    flingRaf = requestAnimationFrame(stepFling)
  }

  window.addEventListener('mouseup', finishDrag, { passive: true })
  window.addEventListener('mouseleave', finishDrag, { passive: true })
  window.addEventListener('blur', finishDrag, { passive: true })
})()

const NODE_ID_ATTR = TINY_ENGINE_NAMING.nodeIdAttribute

const INSPECTED_PROPS = [
  'display',
  'position',
  'width',
  'height',
  'margin',
  'padding',
  'border',
  'border-radius',
  'background-color',
  'color',
  'font-size',
  'font-weight',
  'line-height',
  'flex-direction',
  'justify-content',
  'align-items',
  'gap',
  'opacity',
  'z-index',
]

function findNodeElement(nodeId: string): HTMLElement | null {
  if (!nodeId) return null
  const byEngineAttr = document.querySelector<HTMLElement>(`[${NODE_ID_ATTR}="${CSS.escape(nodeId)}"]`)
  if (byEngineAttr) return byEngineAttr
  return document.getElementById(nodeId)
}

function closestTinyNode(start: Element | null): { nodeId: string; el: HTMLElement } | null {
  let cur: Element | null = start
  while (cur && cur !== document.documentElement) {
    if (cur instanceof HTMLElement) {
      const nid = cur.getAttribute(NODE_ID_ATTR) || ''
      if (nid) return { nodeId: nid, el: cur }
    }
    cur = cur.parentElement
  }
  if (start instanceof HTMLElement) {
    return { nodeId: start.id || start.tagName.toLowerCase(), el: start }
  }
  return null
}

function rectOf(el: HTMLElement): { left: number; top: number; width: number; height: number } {
  const r = el.getBoundingClientRect()
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

mountNativeWebViewPage({
  platformLabel: 'devtools',
  textInputHost: 'dom',
  supportPrewarm: true,
  postNative: (payload) => bridge.postNative(payload),
})

bridge.onReceiveFrame((raw) => win.__tinyRenderReceive?.(raw))
bridge.onHostEvent((evt) => {
  if (evt?.name === 'remoteCanvas' && evt.payload) {
    win.__tinyNativeCanvasCommand?.(evt.payload as string | Record<string, unknown>)
    return
  }
  if (evt?.name === 'pageBehavior' && evt.payload && typeof evt.payload === 'object') {
    const bg = (evt.payload as Record<string, unknown>).backgroundColor
    if (typeof bg === 'string' && bg.trim()) {
      document.documentElement.style.backgroundColor = bg.trim()
      if (document.body) document.body.style.backgroundColor = bg.trim()
    }
  }
  if (evt?.name === 'pageScrollTo') {
    window.dispatchEvent(new Event('tiny:cancelFling'))
  }
  win.__tinyRenderHostEvent?.(evt)
})
bridge.onBindPage((appId, pageId) => win.__tinyRenderBindPage?.(appId, pageId))

bridge.onInspectDom(({ action, payload }) => {
  const req = (payload ?? {}) as Record<string, unknown>
  if (action === 'inspectPoint') {
    const x = Number(req.x ?? 0)
    const y = Number(req.y ?? 0)
    const hit = document.elementFromPoint(x, y)
    const resolved = closestTinyNode(hit)
    if (!resolved) return null
    return {
      nodeId: resolved.nodeId,
      tag: resolved.el.tagName.toLowerCase(),
      rect: rectOf(resolved.el),
    }
  }
  if (action === 'getNodeBox') {
    const el = findNodeElement(String(req.nodeId ?? ''))
    return el ? rectOf(el) : null
  }
  if (action === 'inspectNodeStyle') {
    const nodeId = String(req.nodeId ?? '')
    const el = findNodeElement(nodeId)
    if (!el) return null
    const cs = window.getComputedStyle(el)
    const computed: Record<string, string> = {}
    for (const p of INSPECTED_PROPS) {
      const val = cs.getPropertyValue(p)
      if (val) computed[p] = val
    }
    return {
      nodeId,
      tag: el.tagName.toLowerCase(),
      inlineStyle: el.getAttribute('style') ?? '',
      computed,
      rect: rectOf(el),
    }
  }
  if (action === 'setInlineStyle') {
    const nodeId = String(req.nodeId ?? '')
    const inlineStyle = String(req.inlineStyle ?? '')
    const el = findNodeElement(nodeId)
    if (!el) return null
    el.setAttribute('style', inlineStyle)
    const cs = window.getComputedStyle(el)
    const computed: Record<string, string> = {}
    for (const p of INSPECTED_PROPS) {
      const val = cs.getPropertyValue(p)
      if (val) computed[p] = val
    }
    return {
      nodeId,
      tag: el.tagName.toLowerCase(),
      inlineStyle: el.getAttribute('style') ?? '',
      computed,
      rect: rectOf(el),
    }
  }
  return null
})
