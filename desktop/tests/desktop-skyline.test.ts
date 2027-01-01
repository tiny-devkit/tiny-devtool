import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { compileMiniProgram } from '@tiny-devkit/compiler'
import { encodeTsno, TSNO_FLAG_COMPOSED } from '@tiny-devkit/runtime'
import { runCli } from '@tiny-devkit/cli'
import {
  decodeSharedFrameHeader,
  encodeSharedFrameHeader,
  type DesktopSkylineFrameNotice,
  type TinyDesktopBridge,
} from '../src/shared/protocol'
import { DesktopImeController } from '../src/shared/ime-bridge'
import { DesktopSkylineWorkerHost } from '../src/utility/skyline-worker'
import {
  PersistentShmFrameReader,
  closeDefaultShmReader,
  copyLatestFrameFromShmFile,
} from '../src/preload/index'
import { mapClientPointToLogical } from '../src/renderer/skyline-webgl-surface'
import {
  DesktopHybridRuntimePort,
  type DesktopGuestWebViewSurfaceHost,
  type SkylineSurfaceController,
} from '../src/renderer/desktop-runtime-port'
import { createDesktopHostCore } from '../src/main/host-core-loader'
import {
  parseMiniProgramProjectConfig,
  scaffoldMiniProgramTemplate,
} from '../src/main/project-config'
import {
  ProjectNetworkProxy,
  ProjectStorageStore,
  ProjectVirtualFs,
} from '../src/main/platform-adapters'
import { DesktopDevToolsDock } from '../src/main/devtools-dock'
import { DesktopAutomationServer } from '../src/main/automation-server'
import { projectUnifiedWxmlTree, summarizeTraceExport } from '../src/main/wxml-projector'

describe('@tiny-devkit/devtool-desktop Companion IDE (ADR-0039)', () => {
  test('PersistentShmFrameReader reuses file descriptor across ping-pong TSFM frames', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-desktop-shm-'))
    const notices: DesktopSkylineFrameNotice[] = []
    const worker = new DesktopSkylineWorkerHost((n) => notices.push(n), {
      shmDir: tmpDir,
      maxWidth: 16,
      maxHeight: 16,
    })
    const reader = new PersistentShmFrameReader()

    try {
      const frame1 = new Uint8Array(4 * 2 * 4)
      for (let i = 0; i < frame1.length; i += 4) {
        frame1[i] = 7
        frame1[i + 1] = 193
        frame1[i + 2] = 96
        frame1[i + 3] = 255
      }
      expect(worker.publishFrame(frame1, 4, 2)).toBe(1)
      expect(notices).toHaveLength(1)

      const copied1 = reader.readLatest(worker.shmPath, worker.slotCapacityBytes, 0)
      expect(copied1).toMatchObject({ updated: true, frameId: 1, width: 4, height: 2, bytesWritten: 32 })
      expect([...copied1.pixels!.subarray(0, 4)]).toEqual([7, 193, 96, 255])

      expect(reader.readLatest(worker.shmPath, worker.slotCapacityBytes, 1).updated).toBe(false)

      const frame2 = new Uint8Array(4 * 2 * 4)
      for (let i = 0; i < frame2.length; i += 4) {
        frame2[i] = 26
        frame2[i + 1] = 115
        frame2[i + 2] = 232
        frame2[i + 3] = 255
      }
      expect(worker.publishFrame(frame2, 4, 2)).toBe(2)
      const copied2 = copyLatestFrameFromShmFile(worker.shmPath, worker.slotCapacityBytes, 1)
      expect(copied2.updated).toBe(true)
      expect([...copied2.pixels!.subarray(0, 4)]).toEqual([26, 115, 232, 255])
    } finally {
      reader.close()
      closeDefaultShmReader()
      worker.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('TSFM header round-trips and macOS JavaScriptCore evaluates compiled UI-thread Worklets', () => {
    const hdr = encodeSharedFrameHeader({
      version: 1,
      frameId: 42,
      activeSlot: 1,
      width: 750,
      height: 1624,
    })
    expect(decodeSharedFrameHeader(hdr)).toEqual({
      version: 1,
      frameId: 42,
      activeSlot: 1,
      width: 750,
      height: 1624,
    })

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-desktop-jsc-'))
    const worker = new DesktopSkylineWorkerHost(() => {}, { shmDir: tmpDir, maxWidth: 4, maxHeight: 4 })
    try {
      if (!worker.addon) return
      const result = worker.evaluateWorklet(
        1001,
        'function _f(){ const { x } = this._closure; return { opacity: x.value * 0.5, transform: "translateX(" + (x.value * 100) + "px)" }; }',
        JSON.stringify({ x: { value: 0.8 } }),
      )
      expect(JSON.parse(result!)).toEqual({
        opacity: 0.4,
        transform: 'translateX(80px)',
      })
    } finally {
      worker.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('DesktopImeController encodes CJK composition and multiline Enter actions for flutter/textinput', () => {
    const messages: string[] = []
    const ime = new DesktopImeController((msg) => messages.push(msg))
    ime.setClientId(7, false)

    ime.onCompositionStart(0)
    ime.onCompositionUpdate('nihao', 'nihao', 5)
    ime.onInput('nihao', 5, 5)
    ime.onCompositionEnd('你好', 2)
    ime.onEnterKey(false)

    ime.setClientId(7, true)
    ime.onEnterKey(false)

    expect(messages).toHaveLength(4)
    expect(JSON.parse(messages[1]!)).toMatchObject({
      method: 'TextInputClient.updateEditingState',
      args: [7, { text: '你好', composingBase: -1, composingExtent: -1 }],
    })
    expect(JSON.parse(messages[2]!)).toEqual({
      method: 'TextInputClient.performAction',
      args: [7, 'TextInputAction.done'],
    })
    expect(JSON.parse(messages[3]!)).toEqual({
      method: 'TextInputClient.performAction',
      args: [7, 'TextInputAction.newline'],
    })
  })

  test('DesktopHybridRuntimePort switches cleanly between Guest <webview> host and Skyline WebGL surface', async () => {
    let activeGuestPage: string | null = null
    const ensuredGuestPages: string[] = []

    const webviewHost: DesktopGuestWebViewSurfaceHost = {
      ensurePage: (id) => {
        ensuredGuestPages.push(id)
      },
      updateLayout: () => {},
      focusPage: (id) => {
        activeGuestPage = id
      },
      hideAll: () => {
        activeGuestPage = null
      },
      destroyPage: (id) => {
        if (activeGuestPage === id) activeGuestPage = null
      },
    }

    const skylineVisibleHistory: boolean[] = []
    const skylineSurface: SkylineSurfaceController = {
      setSharedMemoryTarget: vi.fn(),
      setActivePage: vi.fn(),
      setScale: vi.fn(),
      setVisible: (v) => skylineVisibleHistory.push(v),
      dispose: vi.fn(),
    }

    const highlightCalls: Array<{ pageId: string; nodeId: number; visible: boolean }> = []
    const skylineBridge: TinyDesktopBridge['skyline'] = {
      ensurePage: async () => ({ shmPath: '/tmp/fake.bin', slotCapacityBytes: 1024 }),
      resize: vi.fn(async () => {}),
      focusPage: vi.fn(async () => {}),
      destroyPage: vi.fn(async () => {}),
      sendPointer: vi.fn(),
      sendTextInput: vi.fn(),
      inspectPoint: vi.fn(async () => null),
      setHighlight: (pageId, nodeId, visible) => highlightCalls.push({ pageId, nodeId, visible }),
      copyLatestFrame: vi.fn(() => ({ updated: false, frameId: 0, width: 0, height: 0, bytesWritten: 0 })),
      onFrameReady: () => () => {},
      onImeNotice: () => () => {},
    }

    const port = new DesktopHybridRuntimePort(
      skylineBridge,
      webviewHost,
      skylineSurface,
      (pageId) => (pageId.includes('sky') ? 'skyline' : 'webview'),
    )

    await port.ensurePage('page-web-1', 'tinyapp://app/__host__/render.html?pageId=page-web-1')
    await port.focusPage('page-web-1')
    expect(port.getActiveRenderer()).toBe('webview')
    expect(activeGuestPage).toBe('page-web-1')
    expect(skylineVisibleHistory.at(-1)).toBe(false)

    await port.ensurePage('page-sky-2', 'skyline://pages/detail/index')
    await port.focusPage('page-sky-2')
    expect(port.getActiveRenderer()).toBe('skyline')
    expect(activeGuestPage).toBeNull()
    expect(skylineVisibleHistory.at(-1)).toBe(true)

    port.highlightInspectorNode('page-sky-2', 42, true)
    expect(highlightCalls).toEqual([{ pageId: 'page-sky-2', nodeId: 42, visible: true }])

    expect(
      mapClientPointToLogical(180, 260, { left: 100, top: 100, width: 300, height: 640 }, 0.8),
    ).toEqual({ x: 100, y: 200 })

    await port.dispose()
    expect(skylineSurface.dispose).toHaveBeenCalledTimes(1)
  })

  test('live Rust N-API addon runs .fpcssb, layout, computed styles, live inline style edit, JSCore Worklets, and trace drain', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-desktop-live-'))
    const worker = new DesktopSkylineWorkerHost(() => {}, { shmDir: tmpDir, maxWidth: 16, maxHeight: 16 })
    try {
      if (!worker.addon) return
      const backend = worker.createNativeBackend()
      const worklet = worker.createNativeWorkletHost()
      expect(backend).not.toBeNull()
      expect(worklet).not.toBeNull()

      worker.traceSetEnabled(true)

      const bincode = worker.addon.compileCssBincode(
        'pages/home/index.wxss',
        '.card { width: 150px; height: 60px; background-color: #07c160; }',
        true,
      )
      backend!.ensurePage('page-1', 375, 667, 2)
      backend!.appendBincodeStylesheet!('page-1', 'pages/home/index.wxss', bincode, 0)
      backend!.applyOperationsBinary('page-1', encodeTsno([
        { op: 'createElement', id: 'root', tag: 'page', stylingName: 'page' },
        { op: 'setRoot', id: 'root' },
        { op: 'createElement', id: 'card-1', tag: 'view', stylingName: 'view' },
        { op: 'addClass', id: 'card-1', value: 'card' },
        { op: 'appendChild', parent: 'root', child: 'card-1' },
      ], TSNO_FLAG_COMPOSED))

      const style1 = worker.getComputedStyle('page-1', 'card-1', ['width', 'height'])
      expect(style1?.rect).toMatchObject({ width: 150, height: 60 })

      // Live WXML panel inline style mutation updates layout immediately
      expect(worker.setInlineStyle('page-1', 'card-1', 'width: 220px; height: 80px;')).toBe(true)
      const style2 = worker.getComputedStyle('page-1', 'card-1', ['width', 'height'])
      expect(style2?.rect).toMatchObject({ width: 220, height: 80 })

      // Synchronous UI-thread Worklet mapper evaluated by macOS JavaScriptCore inside beginFrame!
      const sv = worklet!.createShared(0)
      worklet!.registerStyleMapper({
        pageId: 'page-1',
        nodeId: 'card-1',
        deps: [sv],
        workletHash: 2027,
        asString: 'function(){ return { opacity: this._closure.sv.value }; }',
        closureJson: JSON.stringify({ sv: { __tinySharedId: sv, value: 0 } }),
      })
      worklet!.startAnimation(sv, { type: 'timing', toValue: 0.5, duration: 100, bezier: [0, 0, 1, 1] })
      worker.addon.beginFrame(worker.windowId, 0)
      worker.addon.beginFrame(worker.windowId, 100_000)
      expect(worklet!.getShared(sv)).toBeCloseTo(0.5, 2)

      const spans = worker.traceDrain()
      expect(spans.length).toBeGreaterThan(0)
    } finally {
      worker.dispose()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('WasmHostCore, project scaffolding, Storage/VirtualFS/Network adapters, DevToolsDock, and CLI ide automation work end-to-end', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-desktop-ide-'))
    const prevEnvFile = process.env.TINY_DESKTOP_AUTOMATION_FILE
    const endpointFile = path.join(tmpDir, 'desktop.json')
    process.env.TINY_DESKTOP_AUTOMATION_FILE = endpointFile

    try {
      // 1. Scaffold Hybrid mini-program & parse project.config.json
      const projDir = scaffoldMiniProgramTemplate(tmpDir, 'demo-hybrid', 'hybrid', 'wx123456')
      const cfg = parseMiniProgramProjectConfig(projDir)
      expect(cfg.appId).toBe('wx123456')
      expect(cfg.projectName).toBe('demo-hybrid')

      // 2. Compile scaffolded Hybrid project & verify WasmHostCore boots cleanly in Node Main process
      const buildOutDir = path.join(tmpDir, 'compiled-hybrid')
      const compiled = await compileMiniProgram({
        sourceDir: cfg.sourceDir,
        outputDir: buildOutDir,
      })
      expect(compiled.manifest.pages).toHaveLength(2)
      expect(compiled.manifest.styles.some((s) => Boolean(s.bincodeOutputPath))).toBe(true)

      const hostCore = await createDesktopHostCore({
        appId: cfg.appId,
        manifest: compiled.manifest,
        initialPath: 'pages/index/index',
      })
      const bootActions = hostCore.start(Date.now())
      const helloAction = bootActions.find((a) => a.type === 'sendServiceFrame')
      expect(helloAction?.type).toBe('sendServiceFrame')
      if (helloAction?.type === 'sendServiceFrame') {
        const msgs = (helloAction.frame as { messages?: Array<{ domain?: string; method?: string }> }).messages ?? []
        expect(msgs[0]).toMatchObject({ domain: 'runtime', method: 'hello' })
      }
      hostCore.dispose()

      // 3. Persistent Storage, Sandboxed VirtualFS, and NetworkProxy (urlCheck + Mock)
      const dataDir = path.join(tmpDir, 'proj-data')
      const storage = new ProjectStorageStore(dataDir)
      storage.set('token', { user: 'alice' })
      expect(storage.get('token')).toEqual({ value: { user: 'alice' }, data: { user: 'alice' } })

      const vfs = new ProjectVirtualFs(dataDir, projDir)
      vfs.handleFsCallSync('fs.writeFile', { filePath: 'wxfile://usr/hello.txt', data: 'tiny-ide' })
      expect(vfs.handleFsCallSync('fs.readFile', { filePath: 'wxfile://usr/hello.txt', encoding: 'utf8' })).toEqual({
        data: 'tiny-ide',
      })
      expect(() => vfs.resolveVirtualPath('wxfile://usr/../../etc/passwd', false)).toThrow()

      const net = new ProjectNetworkProxy(true, vfs, () => {})
      await expect(net.executeRequest({ url: 'http://insecure.example.com/api' })).rejects.toThrow(/domain list/)
      net.setUrlCheck(false)
      net.saveMock({ enabled: true, urlPattern: '/api/profile', statusCode: 200, responseBody: '{"name":"Tiny"}' })
      const mockRes = await net.executeRequest({ url: 'http://insecure.example.com/api/profile' })
      expect(mockRes).toMatchObject({ statusCode: 200, data: { name: 'Tiny' } })

      // 4. Unified WXML & Trace projectors + DevToolsDock z-order visibility
      const projected = projectUnifiedWxmlTree({
        id: '1',
        tag: 'tiny-view',
        classes: ['tiny-scope', 'tiny-tag-view', 'card'],
        attributes: { 'data-idx': '3' },
        children: [{ text: 'Hello IDE' }],
      })
      expect(projected).toMatchObject({
        id: '1',
        numericId: 1,
        tag: 'view',
        classes: ['card'],
        dataset: { idx: '3' },
      })
      expect(
        summarizeTraceExport({
          traceEvents: [{ name: 'skyline.layout_pass', ph: 'X', dur: 4200, lane: 'skyline-core' }],
        }),
      ).toMatchObject({ totalEvents: 1, lanes: { 'skyline-core': 1 } })

      let viewVisible = false
      const dock = new DesktopDevToolsDock(
        { addChildView: () => {}, removeChildView: () => {} },
        () => ({
          webContents: {
            id: 99,
            isDestroyed: () => false,
            setDevToolsWebContents: () => {},
            openDevTools: () => {},
            closeDevTools: () => {},
            isDevToolsOpened: () => true,
            executeJavaScript: async () => true,
            debugger: {
              isAttached: () => false,
              attach: () => {},
              detach: () => {},
              sendCommand: async () => ({}),
              on: () => {},
            },
          },
          setBounds: () => {},
          setVisible: (v) => {
            viewVisible = v
          },
        }),
        () => {},
      )
      dock.attachTarget('service', {
        id: 10,
        isDestroyed: () => false,
        setDevToolsWebContents: () => {},
        openDevTools: () => {},
        closeDevTools: () => {},
        isDevToolsOpened: () => true,
        executeJavaScript: async () => true,
        debugger: {
          isAttached: () => false,
          attach: () => {},
          detach: () => {},
          sendCommand: async () => ({}),
          on: () => {},
        },
      })
      await dock.syncDock({ visible: true, panel: 'console', bounds: { x: 450, y: 80, width: 800, height: 600 } })
      expect(viewVisible).toBe(true)
      await dock.syncDock({ visible: false })
      expect(viewVisible).toBe(false)
      dock.dispose()

      // 5. DesktopAutomationServer + `tiny ide` CLI end-to-end
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47])
      const server = new DesktopAutomationServer(
        {
          listSessions: () => [
            {
              sessionId: 's-demo',
              projectDir: projDir,
              projectName: 'demo-hybrid',
              currentPage: 'pages/index/index',
              activeRenderer: 'webview',
              status: 'running',
            },
          ],
          openProject: async () => ({ sessionId: 's-demo', snapshot: {} as any }),
          getSession: () => ({
            getSnapshot: () => ({ currentPage: 'pages/index/index', diagnostics: [] } as any),
            reload: async () => {},
            compile: async () => {},
            navigate: async () => {},
            back: async () => {},
            captureScreenshot: async () => fakePng,
            getWxmlTree: async () => projected,
            inspectNode: async () => null,
            getAppData: async () => ({ pageId: 'p1', path: 'pages/index/index', data: { count: 7 }, components: [] }),
            setAppData: async ({ patch }) => ({ pageId: 'p1', path: 'pages/index/index', data: patch, components: [] }),
            getNetworkRecords: () => net.getState().records,
            getStorageSnapshot: () => storage.getPanelSnapshot(vfs.listSandboxFiles()),
            tap: async () => {},
            inputText: async () => {},
          }),
        },
        { endpointFilePath: endpointFile },
      )
      await server.start(0)
      try {
        const lines: string[] = []
        const code = await runCli(['ide', 'status'], { stdout: (l) => lines.push(l), stderr: () => {} })
        expect(code).toBe(0)
        expect(JSON.parse(lines.join('\n')).sessions[0].projectName).toBe('demo-hybrid')

        const shotPath = path.join(tmpDir, 'out.png')
        const shotCode = await runCli(['ide', 'screenshot', '--out', shotPath], { stdout: () => {}, stderr: () => {} })
        expect(shotCode).toBe(0)
        expect(fs.readFileSync(shotPath)).toEqual(fakePng)
      } finally {
        await server.stop()
      }
    } finally {
      if (prevEnvFile === undefined) delete process.env.TINY_DESKTOP_AUTOMATION_FILE
      else process.env.TINY_DESKTOP_AUTOMATION_FILE = prevEnvFile
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
