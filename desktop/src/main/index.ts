import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP_IPC, type ExternalEditorKind, type ProjectTemplateKind } from '../shared/protocol.js'
import { DesktopAutomationServer } from './automation-server.js'
import {
  DesktopIdeSettingsStore,
  parseMiniProgramProjectConfig,
  scaffoldMiniProgramTemplate,
} from './project-config.js'
import { DesktopProjectSession, type ElectronRuntimeApis } from './project-session.js'
import { registerTinyAppPrivilegedScheme } from './tinyapp-protocol.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '../..')

/**
 * Tiny Desktop Companion IDE Main process bootstrap (ADR-0039).
 *
 * Orchestrates:
 * - Privileged `tinyapp://` custom protocol scheme
 * - `LauncherWindow` (720×480 project selector, recent projects, template generator)
 * - Multi-window `WorkbenchWindow` (1440×920 per opened mini-program project)
 * - `DesktopProjectSession` (WasmHostCore + Hidden Service WebContents + Guest `<webview>` pool + Skyline `utilityProcess`)
 * - `DesktopAutomationServer` (`~/.tiny-devtool/desktop.json` for `tiny open` / `tiny ide` CLI & AI agents)
 */
export async function launchDesktopDevtools(): Promise<void> {
  const electron = await (Function('return import("electron")')() as Promise<
    ElectronRuntimeApis & {
      app: {
        whenReady(): Promise<void>
        quit(): void
        getPath(name: string): string
        on(event: string, cb: (...args: any[]) => void): void
        dock?: { setIcon(image: any): void }
      }
      nativeImage?: {
        createFromPath(filePath: string): any
      }
      protocol: {
        registerSchemesAsPrivileged(schemes: Array<{ scheme: string; privileges: Record<string, boolean> }>): void
      }
      ipcMain: {
        handle(ch: string, fn: (event: any, payload?: any) => unknown): void
        on(ch: string, fn: (event: any, payload?: any) => void): void
      }
      Menu: {
        buildFromTemplate(template: Array<Record<string, unknown>>): any
        setApplicationMenu(menu: any): void
      }
    }
  >)

  registerTinyAppPrivilegedScheme(electron.protocol)

  await electron.app.whenReady()

  const userDataDir = process.env.TINY_DESKTOP_USER_DATA || electron.app.getPath('userData')
  const settingsStore = new DesktopIdeSettingsStore(userDataDir)
  const workbenchPreloadPath = path.join(desktopRoot, 'dist/preload-cjs/workbench.cjs')
  const webviewRenderPreloadPath = path.join(desktopRoot, 'dist/preload-cjs/webview-render.cjs')
  const uiHtmlPath = path.join(desktopRoot, 'dist/ui/index.html')
  const appIconPath = path.join(desktopRoot, 'assets/icon.png')
  const appIcon = fs.existsSync(appIconPath)
    ? (electron.nativeImage ? electron.nativeImage.createFromPath(appIconPath) : appIconPath)
    : undefined
  if (appIcon && process.platform === 'darwin' && !process.env.TINY_DESKTOP_HEADLESS) {
    try {
      electron.app.dock?.setIcon(appIcon)
    } catch {
      // Ignore dock icon failures in headless sessions.
    }
  }
  const headless = process.env.TINY_DESKTOP_HEADLESS === '1'

  let launcherWindow: any | null = null
  const sessionsByWindowId = new Map<number, DesktopProjectSession>()
  const sessionsByDir = new Map<string, DesktopProjectSession>()
  const sessionsById = new Map<string, DesktopProjectSession>()

  const findSessionForEvent = (event: any): DesktopProjectSession | null => {
    const senderId: number | undefined = event?.sender?.id
    if (typeof senderId === 'number') {
      const byWindow = sessionsByWindowId.get(senderId)
      if (byWindow) return byWindow
      for (const session of sessionsById.values()) {
        if (session.ownsWebContents(senderId)) return session
      }
    }
    const hostWcId: number | undefined = event?.sender?.hostWebContents?.id
    if (typeof hostWcId === 'number') {
      const byHostWindow = sessionsByWindowId.get(hostWcId)
      if (byHostWindow) return byHostWindow
    }
    return null
  }

  const ensureLauncherWindow = async (): Promise<any> => {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
      if (!headless) launcherWindow.show()
      launcherWindow.focus()
      return launcherWindow
    }
    const win = new electron.BrowserWindow({
      width: 760,
      height: 520,
      minWidth: 680,
      minHeight: 460,
      show: !headless,
      title: 'Tiny DevTools',
      ...(appIcon ? { icon: appIcon } : {}),
      titleBarStyle: 'hiddenInset',
      backgroundColor: '#0f172a',
      webPreferences: {
        preload: workbenchPreloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
      },
    })
    launcherWindow = win
    win.on('closed', () => {
      if (launcherWindow === win) launcherWindow = null
    })
    await win.loadFile(uiHtmlPath, { query: { view: 'launcher' } })
    return win
  }

  const cliArgs = process.argv.slice(2)
  const forceSimOnly = cliArgs.includes('--no-debugger') || cliArgs.includes('--simulator-only')
  const openProjectWorkbench = async (rawProjectDir: string): Promise<DesktopProjectSession> => {
    const parsed = parseMiniProgramProjectConfig(rawProjectDir)
    const existing = sessionsByDir.get(parsed.projectDir)
    if (existing && !existing.workbenchWindow.isDestroyed()) {
      if (!headless) existing.workbenchWindow.show()
      existing.workbenchWindow.focus()
      if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.close()
      }
      return existing
    }

    const initialDebuggerVisible = forceSimOnly ? false : (headless ? true : settingsStore.getDebuggerVisible())
    const initialWidth = initialDebuggerVisible ? (headless ? 1280 : 1440) : 500
    const initialMinWidth = initialDebuggerVisible ? 980 : 440

    const win = new electron.BrowserWindow({
      width: initialWidth,
      height: headless ? 900 : 920,
      minWidth: initialMinWidth,
      minHeight: 680,
      show: !headless,
      title: `${parsed.projectName} — Tiny DevTools`,
      ...(appIcon ? { icon: appIcon } : {}),
      titleBarStyle: 'hiddenInset',
      backgroundColor: '#0b1120',
      webPreferences: {
        preload: workbenchPreloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        webviewTag: true,
      },
    })

    // Enforce Guest <webview> security boundary: lock preload, isolate context, restrict to tinyapp://
    win.webContents.on('will-attach-webview', (event: any, webPreferences: Record<string, unknown>, params: Record<string, string>) => {
      const src = String(params.src ?? '')
      if (!src.startsWith('tinyapp://')) {
        event.preventDefault()
        return
      }
      webPreferences.preload = webviewRenderPreloadPath
      webPreferences.nodeIntegration = false
      webPreferences.contextIsolation = true
      webPreferences.sandbox = false
    })

    const session = new DesktopProjectSession(
      win,
      parsed.projectDir,
      userDataDir,
      electron,
      () => settingsStore.getPreferredEditor(),
      (meta) => {
        settingsStore.recordRecentProject({
          projectDir: parsed.projectDir,
          name: meta.name,
          appId: meta.appId,
          lastOpenedAt: Date.now(),
          rendererSummary: meta.rendererSummary,
        })
      },
      initialDebuggerVisible,
      (visible) => {
        settingsStore.setDebuggerVisible(visible)
      },
    )

    const wcId = win.webContents.id
    sessionsByWindowId.set(wcId, session)
    sessionsByDir.set(parsed.projectDir, session)
    sessionsById.set(session.sessionId, session)

    settingsStore.recordRecentProject({
      projectDir: parsed.projectDir,
      name: parsed.projectName,
      appId: parsed.appId,
      lastOpenedAt: Date.now(),
    })

    win.on('closed', () => {
      sessionsByWindowId.delete(wcId)
      sessionsByDir.delete(parsed.projectDir)
      sessionsById.delete(session.sessionId)
      void session.dispose()
      if (sessionsById.size === 0 && !headless) {
        void ensureLauncherWindow()
      }
    })

    await win.loadFile(uiHtmlPath, { query: { view: 'workbench', sessionId: session.sessionId } })
    await session.initialize()

    if (launcherWindow && !launcherWindow.isDestroyed()) {
      launcherWindow.close()
    }
    return session
  }

  // --- macOS Native Application Menu ---
  const installAppMenu = (): void => {
    const menu = electron.Menu.buildFromTemplate([
      {
        label: 'Tiny DevTools',
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          {
            label: '打开项目启动器…',
            accelerator: 'CmdOrCtrl+Shift+O',
            click: () => void ensureLauncherWindow(),
          },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: '项目',
        submenu: [
          {
            label: '打开本地项目…',
            accelerator: 'CmdOrCtrl+O',
            click: async () => {
              const res = await electron.dialog.showOpenDialog(launcherWindow, {
                properties: ['openDirectory'],
                title: '选择小程序项目目录（含 app.json 或 project.config.json）',
              })
              if (!res.canceled && res.filePaths[0]) {
                await openProjectWorkbench(res.filePaths[0]).catch(() => {})
              }
            },
          },
          {
            label: '编译',
            accelerator: 'CmdOrCtrl+B',
            click: () => {
              const first = [...sessionsById.values()][0]
              if (first) void first.compile()
            },
          },
          {
            label: '重新加载运行时',
            accelerator: 'CmdOrCtrl+R',
            click: () => {
              const first = [...sessionsById.values()][0]
              if (first) void first.reload()
            },
          },
          { type: 'separator' },
          {
            label: '显示/隐藏调试器',
            accelerator: 'CmdOrCtrl+Alt+I',
            click: () => {
              const focused = electron.BrowserWindow?.getFocusedWindow?.()
              const target = (focused ? sessionsByWindowId.get(focused.webContents.id) : undefined)
                ?? [...sessionsById.values()][0]
              if (target) {
                target.setDebuggerVisible(!target.getSnapshot().debuggerVisible)
              }
            },
          },
        ],
      },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ])
    electron.Menu.setApplicationMenu(menu)
  }
  installAppMenu()

  // --- Register All IPC Handlers ---
  electron.ipcMain.handle(DESKTOP_IPC.launcherGetState, () => settingsStore.getLauncherSnapshot())
  electron.ipcMain.handle(DESKTOP_IPC.launcherPickFolder, async (e) => {
    const owner = launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow : undefined
    const res = await electron.dialog.showOpenDialog(owner ?? e.sender, {
      properties: ['openDirectory', 'createDirectory'],
      title: '选择目录',
    })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })
  electron.ipcMain.handle(DESKTOP_IPC.launcherOpenProject, async (_e, p: { projectDir: string }) => {
    try {
      const session = await openProjectWorkbench(p.projectDir)
      return { ok: true, sessionId: session.sessionId }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  electron.ipcMain.handle(
    DESKTOP_IPC.launcherCreateTemplate,
    async (_e, p: { parentDir: string; name: string; template: ProjectTemplateKind; appId?: string }) => {
      try {
        const dir = scaffoldMiniProgramTemplate(p.parentDir, p.name, p.template, p.appId)
        const session = await openProjectWorkbench(dir)
        return { ok: true, projectDir: dir, sessionId: session.sessionId }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )
  electron.ipcMain.handle(DESKTOP_IPC.launcherRemoveRecent, (_e, p: { projectDir: string }) => {
    settingsStore.removeRecentProject(p.projectDir)
    return settingsStore.getLauncherSnapshot()
  })
  electron.ipcMain.handle(DESKTOP_IPC.launcherSetEditor, (_e, p: { editor: ExternalEditorKind }) => {
    settingsStore.setPreferredEditor(p.editor)
    return settingsStore.getLauncherSnapshot()
  })
  electron.ipcMain.handle(DESKTOP_IPC.launcherSetDebuggerVisible, (_e, p: { visible: boolean }) => {
    settingsStore.setDebuggerVisible(Boolean(p.visible))
    return settingsStore.getLauncherSnapshot()
  })
  electron.ipcMain.handle(DESKTOP_IPC.launcherShowWindow, async () => {
    await ensureLauncherWindow()
  })

  // Session controls
  electron.ipcMain.handle(DESKTOP_IPC.sessionGetSnapshot, (e) => findSessionForEvent(e)?.getSnapshot() ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.sessionCompile, (e) => findSessionForEvent(e)?.compile())
  electron.ipcMain.handle(DESKTOP_IPC.sessionReload, (e) => findSessionForEvent(e)?.reload())
  electron.ipcMain.handle(DESKTOP_IPC.sessionNavigate, (e, p) => findSessionForEvent(e)?.navigate(p.url))
  electron.ipcMain.handle(DESKTOP_IPC.sessionReLaunchHome, (e) => findSessionForEvent(e)?.reLaunchHome())
  electron.ipcMain.handle(DESKTOP_IPC.sessionBack, (e, p) => findSessionForEvent(e)?.back(p?.delta ?? 1))
  electron.ipcMain.handle(DESKTOP_IPC.sessionSwitchTab, (e, p) => findSessionForEvent(e)?.switchTab(p.index))
  electron.ipcMain.handle(DESKTOP_IPC.sessionForeground, (e) => findSessionForEvent(e)?.setForeground(true))
  electron.ipcMain.handle(DESKTOP_IPC.sessionBackground, (e) => findSessionForEvent(e)?.setForeground(false))
  electron.ipcMain.handle(DESKTOP_IPC.sessionSelectDevice, (e, p) => findSessionForEvent(e)?.selectDevice(p.deviceId))
  electron.ipcMain.handle(DESKTOP_IPC.sessionRotateDevice, (e) => findSessionForEvent(e)?.rotateDevice())
  electron.ipcMain.handle(DESKTOP_IPC.sessionSetViewport, (e, layout) => findSessionForEvent(e)?.updateViewport(layout))
  electron.ipcMain.handle(DESKTOP_IPC.sessionTapStatusBar, (e) => findSessionForEvent(e)?.tapStatusBar())
  electron.ipcMain.handle(DESKTOP_IPC.sessionPullDownRefresh, (e) => findSessionForEvent(e)?.triggerPullDownRefresh())
  electron.ipcMain.handle(DESKTOP_IPC.sessionShare, (e, p) => findSessionForEvent(e)?.share(p.kind))
  electron.ipcMain.handle(DESKTOP_IPC.sessionClearCache, (e, p) => findSessionForEvent(e)?.clearCache(p.scope))
  electron.ipcMain.handle(DESKTOP_IPC.sessionSaveCondition, (e, c) => findSessionForEvent(e)?.saveCondition(c))
  electron.ipcMain.handle(DESKTOP_IPC.sessionDeleteCondition, (e, p) => findSessionForEvent(e)?.deleteCondition(p.conditionId))
  electron.ipcMain.handle(DESKTOP_IPC.sessionSelectCondition, (e, p) => findSessionForEvent(e)?.selectCondition(p.conditionId))
  electron.ipcMain.handle(DESKTOP_IPC.sessionGetDetails, (e) => findSessionForEvent(e)?.getProjectDetails())
  electron.ipcMain.handle(DESKTOP_IPC.sessionSetUrlCheck, (e, p) => findSessionForEvent(e)?.setUrlCheck(Boolean(p.enabled)))
  electron.ipcMain.handle(DESKTOP_IPC.sessionSetDebuggerVisible, (e, p) => findSessionForEvent(e)?.setDebuggerVisible(Boolean(p.visible)))
  electron.ipcMain.handle(DESKTOP_IPC.sessionToggleLanPreview, (e, p) => findSessionForEvent(e)?.toggleLanPreview(p?.enabled))
  electron.ipcMain.handle(DESKTOP_IPC.sessionOpenInEditor, (e, target) =>
    findSessionForEvent(e)?.openEditor(target) ?? { ok: false, error: 'No active session' },
  )

  // Guest <webview> registration
  electron.ipcMain.handle(DESKTOP_IPC.webviewRegisterGuest, (e, p) => {
    findSessionForEvent(e)?.registerGuestWebView(p.pageId, p.webContentsId)
  })
  electron.ipcMain.handle(DESKTOP_IPC.webviewRegisterPrewarm, () => {})

  // Skyline surface IPC
  electron.ipcMain.handle(DESKTOP_IPC.skylineEnsure, (e, p) =>
    findSessionForEvent(e)?.skylineEnsurePage(p.pageId, p.width, p.height, p.dpr) ?? { shmPath: '', slotCapacityBytes: 0 },
  )
  electron.ipcMain.handle(DESKTOP_IPC.skylineResize, (e, p) =>
    findSessionForEvent(e)?.skylineResize(p.width, p.height, p.dpr),
  )
  electron.ipcMain.handle(DESKTOP_IPC.skylineFocus, (e, p) =>
    findSessionForEvent(e)?.skylineFocusPage(p.pageId),
  )
  electron.ipcMain.handle(DESKTOP_IPC.skylineDestroy, (e, p) =>
    findSessionForEvent(e)?.skylineDestroyPage(p.pageId),
  )
  electron.ipcMain.on(DESKTOP_IPC.skylinePointer, (e, payload) => {
    findSessionForEvent(e)?.skylineSendPointer(payload)
  })
  electron.ipcMain.on(DESKTOP_IPC.skylineTextInput, (e, jsonPayload) => {
    findSessionForEvent(e)?.skylineSendTextInput(jsonPayload)
  })
  electron.ipcMain.on(DESKTOP_IPC.skylineHighlight, (e, p) => {
    findSessionForEvent(e)?.skylineSetHighlight(p.pageId, p.nodeId, p.visible)
  })
  electron.ipcMain.handle(DESKTOP_IPC.skylineInspectPoint, (e, p) =>
    findSessionForEvent(e)?.inspectPoint(p.x, p.y) ?? null,
  )
  electron.ipcMain.on(DESKTOP_IPC.skylineCanvasImageResult, (e, p) => {
    findSessionForEvent(e)?.handleSkylineCanvasImageResult(p)
  })
  electron.ipcMain.on(DESKTOP_IPC.skylineCanvasWebGLError, (e, p) => {
    findSessionForEvent(e)?.handleSkylineCanvasWebGLError(p)
  })
  electron.ipcMain.on(DESKTOP_IPC.pickerResolve, (e, p) => {
    findSessionForEvent(e)?.resolveHostPicker(p.requestId, p.result)
  })
  electron.ipcMain.on(DESKTOP_IPC.pickerColumnChange, (e, p) => {
    findSessionForEvent(e)?.pushPickerColumnChange(p.sessionId, p.column, p.value)
  })
  electron.ipcMain.on(DESKTOP_IPC.hostDialogResolve, (e, p) => {
    findSessionForEvent(e)?.resolveHostDialog(p.requestId, p.result)
  })

  // Embedded Chromium DevTools dock
  electron.ipcMain.handle(DESKTOP_IPC.devtoolsSyncDock, (e, p) => findSessionForEvent(e)?.syncDevToolsDock(p))
  electron.ipcMain.handle(DESKTOP_IPC.devtoolsSetTarget, (e, p) => findSessionForEvent(e)?.setDevToolsTarget(p.targetId))
  electron.ipcMain.handle(DESKTOP_IPC.devtoolsSetUndocked, (e, p) => findSessionForEvent(e)?.setDevToolsUndocked(Boolean(p.undocked)))
  electron.ipcMain.handle(DESKTOP_IPC.devtoolsDebuggerResume, (e) => findSessionForEvent(e)?.debuggerResume())
  electron.ipcMain.handle(DESKTOP_IPC.devtoolsDebuggerStepOver, (e) => findSessionForEvent(e)?.debuggerStepOver())

  // Mini-Program semantic debugger panels
  electron.ipcMain.handle(DESKTOP_IPC.wxmlGetTree, (e) => findSessionForEvent(e)?.getWxmlTree() ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.wxmlInspectNode, (e, p) => findSessionForEvent(e)?.inspectNode(p.nodeId) ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.wxmlInspectPoint, (e, p) => findSessionForEvent(e)?.inspectPoint(p.x, p.y) ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.wxmlSetInlineStyle, (e, p) => findSessionForEvent(e)?.setInlineStyle(p.nodeId, p.inlineStyle) ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.wxmlHighlightNode, (e, p) => findSessionForEvent(e)?.highlightNode(p.nodeId ?? null) ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.appDataGet, (e) => findSessionForEvent(e)?.getAppData() ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.appDataSet, (e, target) => findSessionForEvent(e)?.setAppData(target) ?? null)
  electron.ipcMain.handle(DESKTOP_IPC.networkGetState, (e) =>
    findSessionForEvent(e)?.getNetworkState() ?? { records: [], mocks: [], throttle: 'online', urlCheck: false },
  )
  electron.ipcMain.handle(DESKTOP_IPC.networkClear, (e) => findSessionForEvent(e)?.clearNetwork())
  electron.ipcMain.handle(DESKTOP_IPC.networkSetThrottle, (e, p) => findSessionForEvent(e)?.setNetworkThrottle(p.profile))
  electron.ipcMain.handle(DESKTOP_IPC.networkSaveMock, (e, rule) => findSessionForEvent(e)?.saveNetworkMock(rule) ?? [])
  electron.ipcMain.handle(DESKTOP_IPC.networkDeleteMock, (e, p) => findSessionForEvent(e)?.deleteNetworkMock(p.ruleId) ?? [])
  electron.ipcMain.handle(DESKTOP_IPC.storageGetState, (e) =>
    findSessionForEvent(e)?.getStorageSnapshot() ?? { entries: [], currentSizeKb: 0, limitSizeKb: 10240, files: [] },
  )
  electron.ipcMain.handle(DESKTOP_IPC.storageSetItem, (e, p) => findSessionForEvent(e)?.setStorageItem(p.key, p.valueJson))
  electron.ipcMain.handle(DESKTOP_IPC.storageRemoveItem, (e, p) => findSessionForEvent(e)?.removeStorageItem(p.key))
  electron.ipcMain.handle(DESKTOP_IPC.storageClear, (e) => findSessionForEvent(e)?.clearStorage())
  electron.ipcMain.handle(DESKTOP_IPC.traceStart, (e) => findSessionForEvent(e)?.startTrace())
  electron.ipcMain.handle(DESKTOP_IPC.traceStop, (e) => findSessionForEvent(e)?.stopTrace())
  electron.ipcMain.handle(DESKTOP_IPC.traceGetState, (e) => findSessionForEvent(e)?.getTraceState() ?? { recording: false, files: [] })
  electron.ipcMain.handle(DESKTOP_IPC.traceReadFile, (e, p) => findSessionForEvent(e)?.readTraceFile(p.fileName) ?? '')
  electron.ipcMain.handle(DESKTOP_IPC.sensorGetState, (e) => findSessionForEvent(e)?.getSensorState())
  electron.ipcMain.handle(DESKTOP_IPC.sensorUpdate, (e, patch) => findSessionForEvent(e)?.updateSensorState(patch))

  // Internal Service WebContents & Guest <webview> IPC
  electron.ipcMain.on(DESKTOP_IPC.serviceReady, (e) => {
    findSessionForEvent(e)?.handleServiceReady()
  })
  electron.ipcMain.on(DESKTOP_IPC.serviceSendFrame, (e, rawFrame: string) => {
    findSessionForEvent(e)?.handleServiceFrame(e.sender.id, rawFrame)
  })
  electron.ipcMain.on(DESKTOP_IPC.serviceSyncCall, (e, p: { method: string; payloadJson: string }) => {
    const session = findSessionForEvent(e)
    e.returnValue = session ? session.handleServiceSyncCall(p.method, p.payloadJson) : 'null'
  })
  electron.ipcMain.on(DESKTOP_IPC.serviceCanvasSend, (e, payloadJson: string) => {
    findSessionForEvent(e)?.handleServiceCanvas(payloadJson)
  })
  electron.ipcMain.on(DESKTOP_IPC.serviceLog, (e, p: { level: string; message: string }) => {
    findSessionForEvent(e)?.handleServiceLog(p.level, p.message)
  })
  electron.ipcMain.on(DESKTOP_IPC.serviceError, (e, p: { message: string }) => {
    findSessionForEvent(e)?.handleServiceError(p.message)
  })
  electron.ipcMain.on(`${DESKTOP_IPC.serviceEvalDebug}:reply`, (e, envelope) => {
    findSessionForEvent(e)?.handleServiceDebugReply(envelope)
  })
  electron.ipcMain.on(DESKTOP_IPC.renderPost, (e, payload) => {
    findSessionForEvent(e)?.handleRenderPost(e.sender.id, payload)
  })
  electron.ipcMain.on(`${DESKTOP_IPC.renderInspectDom}:reply`, (e, envelope) => {
    findSessionForEvent(e)?.handleRenderDomInspectReply(envelope)
  })

  // --- Start CLI / Agent Automation Server ---
  const automationServer = new DesktopAutomationServer(
    {
      listSessions: () =>
        [...sessionsById.values()].map((s) => {
          const snap = s.getSnapshot()
          return {
            sessionId: s.sessionId,
            projectDir: s.projectDir,
            projectName: s.projectName,
            currentPage: snap.currentPage,
            activeRenderer: snap.activeRenderer,
            status: snap.status,
          }
        }),
      openProject: async (dir) => {
        const session = await openProjectWorkbench(dir)
        return { sessionId: session.sessionId, snapshot: session.getSnapshot() }
      },
      getSession: (key) => {
        let session: DesktopProjectSession | undefined
        if (!key) {
          session = [...sessionsById.values()][0]
        } else {
          session = sessionsById.get(key) ?? sessionsByDir.get(path.resolve(key))
        }
        if (!session) return null
        return {
          getSnapshot: () => session.getSnapshot(),
          reload: () => session.reload(),
          compile: () => session.compile(),
          navigate: (url) => session.navigate(url),
          back: (d) => session.back(d),
          captureScreenshot: () => session.captureScreenshot(),
          getWxmlTree: () => session.getWxmlTree(),
          inspectNode: (nodeId) => session.inspectNode(nodeId),
          getAppData: () => session.getAppData(),
          setAppData: (t) => session.setAppData(t),
          getNetworkRecords: () => session.getNetworkState().records,
          getStorageSnapshot: () => session.getStorageSnapshot(),
          tap: (x, y) => session.simulateTap(x, y),
          inputText: (text) => session.simulateInputText(text),
        }
      },
    },
    {
      ...(process.env.TINY_DESKTOP_AUTOMATION_FILE
        ? { endpointFilePath: process.env.TINY_DESKTOP_AUTOMATION_FILE }
        : {}),
    },
  )
  await automationServer.start(Number(process.env.TINY_DESKTOP_AUTOMATION_PORT || 0))

  // Check CLI argument `--project <dir>` or `TINY_DESKTOP_PROJECT`
  const projFlagIdx = cliArgs.indexOf('--project')
  const initialProjectDir =
    (projFlagIdx >= 0 && cliArgs[projFlagIdx + 1] ? cliArgs[projFlagIdx + 1] : '')
    || process.env.TINY_DESKTOP_PROJECT
    || ''

  if (initialProjectDir && fs.existsSync(initialProjectDir)) {
    await openProjectWorkbench(initialProjectDir)
  } else {
    await ensureLauncherWindow()
  }

  electron.app.on('activate', () => {
    if (sessionsById.size === 0) {
      void ensureLauncherWindow()
    }
  })

  electron.app.on('before-quit', () => {
    void automationServer.stop()
    for (const s of [...sessionsById.values()]) {
      void s.dispose()
    }
  })
}

if (typeof process !== 'undefined' && (process.versions as Record<string, string>).electron) {
  void launchDesktopDevtools()
}
