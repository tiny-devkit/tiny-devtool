import { startNativeService, type TinyNativeApp } from '@tiny-devkit/host-native/service'
import { DESKTOP_HOST_API_KEYS } from './capabilities'

interface DesktopServicePreloadHost {
  notifyReady(initialPath: string): void
  sendFrame(raw: string): void
  onReceiveFrame(cb: (raw: string) => void): void
  onDebugEval(cb: (req: { action: string; payload?: unknown }) => unknown): void
  syncHostCall(method: string, payloadJson: string): string
  canvasSend(payloadJson: string): void
  log(level: string, message: string): void
  error(message: string): void
  skyline: {
    applyOpsBinary(pageId: string, tsnoBytes: Uint8Array): void
    clearStyles(pageId: string): void
    appendStyle(pageId: string, stylePath: string, content: string, scopeId: number): void
    flush(pageId: string): void
  }
  worklet: {
    createShared(initialJson: string): number
    getShared(sharedId: number): string
    setShared(sharedId: number, valueJson: string): void
    startAnim(sharedId: number, specJson: string): void
    cancelAnim(sharedId: number): void
    registerMapper(
      pageId: string,
      nodeId: string,
      deps: number[],
      workletHash: number,
      asString: string,
      closureJson: string,
    ): number
    unregisterMapper(mapperId: number): void
    registerEventBinding(
      pageId: string,
      nodeId: string,
      eventName: string,
      workletHash: number,
      asString: string,
      closureJson: string,
    ): void
    unregisterEventBinding(pageId: string, nodeId: string, eventName: string): void
  }
}

type DesktopGlobal = Record<string, any> & {
  __tinyDesktopServiceHost?: DesktopServicePreloadHost
  __TINY_DESKTOP_APP__?: TinyNativeApp
  __TINY_DESKTOP__?: Record<string, unknown>
  getCurrentPages?: () => Array<Record<string, any>>
  $0?: unknown
}

const g = globalThis as unknown as DesktopGlobal
const preload = g.__tinyDesktopServiceHost

function measureTextInChromium(font: string, text: string): string {
  try {
    const OffscreenCtor = (globalThis as Record<string, any>).OffscreenCanvas
    if (typeof OffscreenCtor === 'function') {
      const canvas = new OffscreenCtor(1, 1)
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.font = font || '10px sans-serif'
        const m = ctx.measureText(text ?? '')
        return JSON.stringify({
          width: m.width ?? 0,
          actualBoundingBoxLeft: m.actualBoundingBoxLeft ?? 0,
          actualBoundingBoxRight: m.actualBoundingBoxRight ?? m.width ?? 0,
          actualBoundingBoxAscent: m.actualBoundingBoxAscent ?? 10,
          actualBoundingBoxDescent: m.actualBoundingBoxDescent ?? 2,
          fontBoundingBoxAscent: m.fontBoundingBoxAscent ?? 10,
          fontBoundingBoxDescent: m.fontBoundingBoxDescent ?? 2,
        })
      }
    }
  } catch {
    // Fallback below.
  }
  return JSON.stringify({ width: (text ?? '').length * 8 })
}

type HeadlessWebGLState = {
  canvas: HTMLCanvasElement | OffscreenCanvas
  gl: WebGLRenderingContext
  shaders: Map<number, WebGLShader>
  programs: Map<number, WebGLProgram>
  buffers: Map<number, WebGLBuffer>
  textures: Map<number, WebGLTexture>
  framebuffers: Map<number, WebGLFramebuffer>
  renderbuffers: Map<number, WebGLRenderbuffer>
}

const headlessWebGLContexts = new Map<string, HeadlessWebGLState>()

function createHeadlessWebGL(width: number, height: number): HeadlessWebGLState | null {
  const w = Math.max(1, Math.round(width) || 300)
  const h = Math.max(1, Math.round(height) || 150)
  let canvas: HTMLCanvasElement | OffscreenCanvas | null = null
  const OffscreenCtor = (globalThis as Record<string, any>).OffscreenCanvas
  if (typeof OffscreenCtor === 'function') {
    canvas = new OffscreenCtor(w, h) as OffscreenCanvas
  } else if (typeof document !== 'undefined') {
    const el = document.createElement('canvas')
    el.width = w
    el.height = h
    canvas = el
  }
  if (!canvas) return null
  const gl = (
    canvas.getContext('webgl', { alpha: true, antialias: false, depth: true, stencil: true })
    ?? (canvas as HTMLCanvasElement).getContext?.('experimental-webgl')
  ) as WebGLRenderingContext | null
  if (!gl) return null
  return {
    canvas,
    gl,
    shaders: new Map(),
    programs: new Map(),
    buffers: new Map(),
    textures: new Map(),
    framebuffers: new Map(),
    renderbuffers: new Map(),
  }
}

function serializeWebGLValue(val: unknown): unknown {
  if (val == null || typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string') {
    return val
  }
  if (ArrayBuffer.isView(val)) {
    return Array.from(val as unknown as ArrayLike<number>)
  }
  if (Array.isArray(val)) {
    return val.map(serializeWebGLValue)
  }
  return null
}

function handleHeadlessWebGLSync(payloadJson: string): string {
  try {
    const req = JSON.parse(payloadJson || '{}') as {
      pageId?: string
      canvasId?: string
      width?: number
      height?: number
      ops?: unknown[]
      query?: unknown[]
    }
    const key = `${req.pageId ?? ''}::${req.canvasId ?? 'canvas'}`
    let state = headlessWebGLContexts.get(key)
    if (!state) {
      if (headlessWebGLContexts.size >= 16) {
        const oldest = headlessWebGLContexts.keys().next().value
        if (oldest !== undefined) headlessWebGLContexts.delete(oldest)
      }
      const created = createHeadlessWebGL(Number(req.width ?? 300), Number(req.height ?? 150))
      if (!created) return JSON.stringify({ ok: false, consumed: false, value: null })
      state = created
      headlessWebGLContexts.set(key, state)
    }

    const { gl } = state
    const ops = Array.isArray(req.ops) ? req.ops : []
    for (const raw of ops) {
      if (!Array.isArray(raw) || raw.length === 0) continue
      const [name, ...args] = raw as [string, ...any[]]
      switch (name) {
        case 'init':
        case 'resize': {
          const w = Math.max(1, Math.round(Number(args[0]) || 300))
          const h = Math.max(1, Math.round(Number(args[1]) || 150))
          if (state.canvas.width !== w) state.canvas.width = w
          if (state.canvas.height !== h) state.canvas.height = h
          break
        }
        case 'createShader': {
          const shader = gl.createShader(Number(args[1]))
          if (shader) state.shaders.set(Number(args[0]), shader)
          break
        }
        case 'shaderSource': {
          const shader = state.shaders.get(Number(args[0]))
          if (shader) gl.shaderSource(shader, String(args[1] ?? ''))
          break
        }
        case 'compileShader': {
          const shader = state.shaders.get(Number(args[0]))
          if (shader) gl.compileShader(shader)
          break
        }
        case 'deleteShader': {
          const id = Number(args[0])
          const shader = state.shaders.get(id)
          if (shader) gl.deleteShader(shader)
          state.shaders.delete(id)
          break
        }
        case 'createProgram': {
          const prog = gl.createProgram()
          if (prog) state.programs.set(Number(args[0]), prog)
          break
        }
        case 'attachShader': {
          const prog = state.programs.get(Number(args[0]))
          const shader = state.shaders.get(Number(args[1]))
          if (prog && shader) gl.attachShader(prog, shader)
          break
        }
        case 'detachShader': {
          const prog = state.programs.get(Number(args[0]))
          const shader = state.shaders.get(Number(args[1]))
          if (prog && shader) gl.detachShader(prog, shader)
          break
        }
        case 'bindAttribLocation': {
          const prog = state.programs.get(Number(args[0]))
          if (prog) gl.bindAttribLocation(prog, Number(args[1]), String(args[2] ?? ''))
          break
        }
        case 'linkProgram': {
          const prog = state.programs.get(Number(args[0]))
          if (!prog) break
          const bindings = args[1]
          if (bindings && typeof bindings === 'object') {
            for (const [attrName, loc] of Object.entries(bindings as Record<string, unknown>)) {
              const idx = Number(loc)
              if (Number.isInteger(idx) && idx >= 0) gl.bindAttribLocation(prog, idx, attrName)
            }
          }
          gl.linkProgram(prog)
          break
        }
        case 'validateProgram': {
          const prog = state.programs.get(Number(args[0]))
          if (prog) gl.validateProgram(prog)
          break
        }
        case 'useProgram': {
          const id = Number(args[0])
          gl.useProgram(id ? (state.programs.get(id) ?? null) : null)
          break
        }
        case 'deleteProgram': {
          const id = Number(args[0])
          const prog = state.programs.get(id)
          if (prog) gl.deleteProgram(prog)
          state.programs.delete(id)
          break
        }
        case 'createBuffer': {
          const buf = gl.createBuffer()
          if (buf) state.buffers.set(Number(args[0]), buf)
          break
        }
        case 'bindBuffer': {
          const id = Number(args[1])
          gl.bindBuffer(Number(args[0]), id ? (state.buffers.get(id) ?? null) : null)
          break
        }
        case 'deleteBuffer': {
          const id = Number(args[0])
          const buf = state.buffers.get(id)
          if (buf) gl.deleteBuffer(buf)
          state.buffers.delete(id)
          break
        }
        case 'createTexture': {
          const tex = gl.createTexture()
          if (tex) state.textures.set(Number(args[0]), tex)
          break
        }
        case 'bindTexture': {
          const id = Number(args[1])
          gl.bindTexture(Number(args[0]), id ? (state.textures.get(id) ?? null) : null)
          break
        }
        case 'deleteTexture': {
          const id = Number(args[0])
          const tex = state.textures.get(id)
          if (tex) gl.deleteTexture(tex)
          state.textures.delete(id)
          break
        }
        case 'createFramebuffer': {
          const fb = gl.createFramebuffer()
          if (fb) state.framebuffers.set(Number(args[0]), fb)
          break
        }
        case 'bindFramebuffer': {
          const id = Number(args[1])
          gl.bindFramebuffer(Number(args[0]), id ? (state.framebuffers.get(id) ?? null) : null)
          break
        }
        case 'framebufferTexture2D': {
          const texId = Number(args[3])
          gl.framebufferTexture2D(
            Number(args[0]),
            Number(args[1]),
            Number(args[2]),
            texId ? (state.textures.get(texId) ?? null) : null,
            Number(args[4]),
          )
          break
        }
        case 'framebufferRenderbuffer': {
          const rbId = Number(args[3])
          gl.framebufferRenderbuffer(
            Number(args[0]),
            Number(args[1]),
            Number(args[2]),
            rbId ? (state.renderbuffers.get(rbId) ?? null) : null,
          )
          break
        }
        case 'deleteFramebuffer': {
          const id = Number(args[0])
          const fb = state.framebuffers.get(id)
          if (fb) gl.deleteFramebuffer(fb)
          state.framebuffers.delete(id)
          break
        }
        case 'createRenderbuffer': {
          const rb = gl.createRenderbuffer()
          if (rb) state.renderbuffers.set(Number(args[0]), rb)
          break
        }
        case 'bindRenderbuffer': {
          const id = Number(args[1])
          gl.bindRenderbuffer(Number(args[0]), id ? (state.renderbuffers.get(id) ?? null) : null)
          break
        }
        case 'renderbufferStorage':
          gl.renderbufferStorage(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3]))
          break
        case 'deleteRenderbuffer': {
          const id = Number(args[0])
          const rb = state.renderbuffers.get(id)
          if (rb) gl.deleteRenderbuffer(rb)
          state.renderbuffers.delete(id)
          break
        }
        case 'enable': gl.enable(Number(args[0])); break
        case 'disable': gl.disable(Number(args[0])); break
        case 'viewport': gl.viewport(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])); break
        case 'scissor': gl.scissor(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])); break
        case 'clearColor': gl.clearColor(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])); break
        case 'clearDepth': gl.clearDepth(Number(args[0])); break
        case 'clearStencil': gl.clearStencil(Number(args[0])); break
        case 'depthFunc': gl.depthFunc(Number(args[0])); break
        case 'depthMask': gl.depthMask(Boolean(args[0])); break
        case 'cullFace': gl.cullFace(Number(args[0])); break
        case 'frontFace': gl.frontFace(Number(args[0])); break
        case 'blendFunc': gl.blendFunc(Number(args[0]), Number(args[1])); break
        case 'blendFuncSeparate':
          gl.blendFuncSeparate(Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3]))
          break
        case 'blendEquation': gl.blendEquation(Number(args[0])); break
        case 'blendEquationSeparate': gl.blendEquationSeparate(Number(args[0]), Number(args[1])); break
        case 'colorMask': gl.colorMask(Boolean(args[0]), Boolean(args[1]), Boolean(args[2]), Boolean(args[3])); break
        case 'pixelStorei': gl.pixelStorei(Number(args[0]), Number(args[1])); break
        default:
          break
      }
    }

    const query = Array.isArray(req.query) ? req.query : []
    const [qName, ...qArgs] = query as [string, ...any[]]
    let value: unknown = null
    switch (qName) {
      case 'getShaderParameter': {
        const shader = state.shaders.get(Number(qArgs[0]))
        value = shader ? serializeWebGLValue(gl.getShaderParameter(shader, Number(qArgs[1]))) : null
        break
      }
      case 'getShaderInfoLog': {
        const shader = state.shaders.get(Number(qArgs[0]))
        value = shader ? (gl.getShaderInfoLog(shader) ?? '') : ''
        break
      }
      case 'linkProgramInfo': {
        const prog = state.programs.get(Number(qArgs[0]))
        if (!prog) {
          value = { linked: false, attribs: {} }
          break
        }
        const linked = Boolean(gl.getProgramParameter(prog, gl.LINK_STATUS))
        const attribs: Record<string, number> = {}
        if (linked) {
          const count = Number(gl.getProgramParameter(prog, gl.ACTIVE_ATTRIBUTES) ?? 0)
          for (let i = 0; i < count; i++) {
            const info = gl.getActiveAttrib(prog, i)
            if (info?.name) {
              attribs[info.name] = gl.getAttribLocation(prog, info.name)
            }
          }
        }
        value = { linked, attribs }
        break
      }
      case 'getProgramParameter': {
        const prog = state.programs.get(Number(qArgs[0]))
        value = prog ? serializeWebGLValue(gl.getProgramParameter(prog, Number(qArgs[1]))) : null
        break
      }
      case 'getProgramInfoLog': {
        const prog = state.programs.get(Number(qArgs[0]))
        value = prog ? (gl.getProgramInfoLog(prog) ?? '') : ''
        break
      }
      case 'getAttribLocation': {
        const prog = state.programs.get(Number(qArgs[0]))
        value = prog ? gl.getAttribLocation(prog, String(qArgs[1] ?? '')) : -1
        break
      }
      case 'getUniformLocation': {
        const prog = state.programs.get(Number(qArgs[0]))
        value = prog ? Boolean(gl.getUniformLocation(prog, String(qArgs[1] ?? ''))) : false
        break
      }
      case 'getActiveAttrib': {
        const prog = state.programs.get(Number(qArgs[0]))
        const info = prog ? gl.getActiveAttrib(prog, Number(qArgs[1])) : null
        value = info ? { name: info.name, size: info.size, type: info.type } : null
        break
      }
      case 'getActiveUniform': {
        const prog = state.programs.get(Number(qArgs[0]))
        const info = prog ? gl.getActiveUniform(prog, Number(qArgs[1])) : null
        value = info ? { name: info.name, size: info.size, type: info.type } : null
        break
      }
      case 'isEnabled':
        value = gl.isEnabled(Number(qArgs[0]))
        break
      case 'checkFramebufferStatus':
        value = gl.checkFramebufferStatus(Number(qArgs[0]))
        break
      case 'getError':
        value = gl.getError()
        break
      case 'getParameter':
        value = serializeWebGLValue(gl.getParameter(Number(qArgs[0])))
        break
      case 'getShaderPrecisionFormat': {
        const fmt = gl.getShaderPrecisionFormat(Number(qArgs[0]), Number(qArgs[1]))
        value = fmt ? { rangeMin: fmt.rangeMin, rangeMax: fmt.rangeMax, precision: fmt.precision } : null
        break
      }
      default:
        break
    }

    return JSON.stringify({ ok: true, consumed: false, value })
  } catch (err) {
    return JSON.stringify({ ok: false, consumed: false, value: null, error: String(err) })
  }
}

function installGlobals(host: DesktopServicePreloadHost): void {
  g.__tinySend = (raw: string) => host.sendFrame(raw)
  g.__tinySyncHostCall = (method: string, payload: string) => {
    if (method === 'canvas.webglSync') return handleHeadlessWebGLSync(payload)
    return host.syncHostCall(method, payload)
  }
  g.__tinyCanvasSend = (payload: string) => host.canvasSend(payload)
  g.__tinyCanvasMeasureText = measureTextInChromium
  g.__tinyLog = (level: string, message: string) => host.log(level, message)
  g.__tinyError = (message: string) => host.error(message)
  g.__tinyServiceStarted = (initialPath: string) => host.notifyReady(initialPath)

  // Native Chromium V8 timers are already installed on globalThis; forward schedule shims cleanly.
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  g.__tinySchedule = (id: number, delay: number, repeats?: boolean) => {
    const existing = timers.get(id)
    if (existing !== undefined) clearTimeout(existing)
    if (repeats) {
      const h = setInterval(() => g.__tinyFireTimer?.(id), Math.max(1, delay))
      timers.set(id, h as unknown as ReturnType<typeof setTimeout>)
    } else {
      const h = setTimeout(() => {
        timers.delete(id)
        g.__tinyFireTimer?.(id)
      }, Math.max(0, delay))
      timers.set(id, h)
    }
  }
  g.__tinyCancelTimer = (id: number) => {
    const existing = timers.get(id)
    if (existing !== undefined) {
      clearTimeout(existing)
      clearInterval(existing as unknown as ReturnType<typeof setInterval>)
      timers.delete(id)
    }
  }

  // Skyline direct binary TSNO & Worklet globals
  g.__tinySkylineApplyOpsBinary = (pageId: string, bytes: Uint8Array) => host.skyline.applyOpsBinary(pageId, bytes)
  g.__tinySkylineClearStyles = (pageId: string) => host.skyline.clearStyles(pageId)
  g.__tinySkylineAppendStyle = (pageId: string, path: string, css: string, scope = 0) =>
    host.skyline.appendStyle(pageId, path, css, scope)
  g.__tinySkylineFlush = (pageId: string) => host.skyline.flush(pageId)

  g.__tinyWorkletCreateShared = (init: string) => host.worklet.createShared(init)
  g.__tinyWorkletGetShared = (id: number) => host.worklet.getShared(id)
  g.__tinyWorkletSetShared = (id: number, val: string) => host.worklet.setShared(id, val)
  g.__tinyWorkletStartAnim = (id: number, spec: string) => host.worklet.startAnim(id, spec)
  g.__tinyWorkletCancelAnim = (id: number) => host.worklet.cancelAnim(id)
  g.__tinyWorkletRegisterMapper = (
    pageId: string,
    nodeId: string,
    deps: number[],
    hash: number,
    code: string,
    closure: string,
  ) => host.worklet.registerMapper(pageId, nodeId, deps, hash, code, closure)
  g.__tinyWorkletUnregisterMapper = (id: number) => host.worklet.unregisterMapper(id)
  g.__tinyWorkletRegisterEventBinding = (
    pageId: string,
    nodeId: string,
    evt: string,
    hash: number,
    code: string,
    closure: string,
  ) => host.worklet.registerEventBinding(pageId, nodeId, evt, hash, code, closure)
  g.__tinyWorkletUnregisterEventBinding = (pageId: string, nodeId: string, evt: string) =>
    host.worklet.unregisterEventBinding(pageId, nodeId, evt)

  host.onReceiveFrame((raw) => {
    g.__tinyReceiveFrame?.(raw)
  })

  host.onDebugEval(({ action, payload }) => {
    const pages = typeof g.getCurrentPages === 'function' ? g.getCurrentPages() : []
    const activePage = pages.at(-1) ?? null
    if (action === 'getAppData') {
      if (!activePage) return null
      return {
        path: String(activePage.route ?? activePage.is ?? ''),
        data: safeCloneJson(activePage.data ?? {}),
      }
    }
    if (action === 'setAppData') {
      const req = (payload ?? {}) as { patch?: Record<string, unknown> }
      if (activePage && req.patch && typeof activePage.setData === 'function') {
        activePage.setData(req.patch)
      }
      return {
        path: String(activePage?.route ?? activePage?.is ?? ''),
        data: safeCloneJson(activePage?.data ?? {}),
      }
    }
    if (action === 'bindConsoleNode') {
      g.$0 = activePage
      return { bound: Boolean(activePage) }
    }
    return null
  })
}

function safeCloneJson<T>(val: T): T {
  try {
    return JSON.parse(JSON.stringify(val)) as T
  } catch {
    return {} as T
  }
}

if (preload && g.__TINY_DESKTOP_APP__) {
  installGlobals(preload)
  startNativeService(g.__TINY_DESKTOP_APP__, {
    platform: 'devtools',
    hostGlobalKey: '__TINY_DESKTOP__',
    hostApiKeys: DESKTOP_HOST_API_KEYS,
    menuButtonDefaults: { screenWidth: 375, statusBarHeight: 44, topOffset: 4 },
  })
} else {
  preload?.error('Desktop service engine started without __TINY_DESKTOP_APP__')
}
