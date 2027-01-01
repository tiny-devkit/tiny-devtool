export interface DevToolsInspectableWebContents {
  id: number
  isDestroyed(): boolean
  setDevToolsWebContents(devtools: DevToolsInspectableWebContents): void
  openDevTools(options?: { mode?: 'detach' | 'right' | 'bottom'; activate?: boolean }): void
  closeDevTools(): void
  isDevToolsOpened(): boolean
  executeJavaScript(code: string): Promise<unknown>
  debugger: {
    isAttached(): boolean
    attach(protocolVersion?: string): void
    detach(): void
    sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<any>
    on(event: 'message', listener: (_e: unknown, method: string, params: any) => void): void
    on(event: 'detach', listener: () => void): void
  }
}

export interface NativeDevToolsViewLike {
  webContents: DevToolsInspectableWebContents
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void
  setVisible(visible: boolean): void
}

export interface WindowContentViewHost {
  addChildView(view: NativeDevToolsViewLike): void
  removeChildView(view: NativeDevToolsViewLike): void
}

/**
 * Manages the embedded Chromium DevTools `WebContentsView` (`Console` / `Sources` / `Memory`)
 * inside a `WorkbenchWindow` alongside Mini-Program semantic React tabs (ADR-0039).
 */
export class DesktopDevToolsDock {
  private devtoolsView: NativeDevToolsViewLike | null = null
  private currentTarget: DevToolsInspectableWebContents | null = null
  private currentTargetId = 'service'
  private undocked = false
  private dockVisible = false
  private lastBounds = { x: 0, y: 0, width: 0, height: 0 }
  private activePanel: 'console' | 'sources' | 'memory' = 'console'
  private monitoredService: DevToolsInspectableWebContents | null = null

  constructor(
    private readonly hostView: WindowContentViewHost,
    private readonly createView: () => NativeDevToolsViewLike,
    private readonly onDebuggerPaused: (paused: { reason: string; scriptUrl?: string; lineNumber?: number } | null) => void,
  ) {}

  getTargetId(): string {
    return this.currentTargetId
  }

  isUndocked(): boolean {
    return this.undocked
  }

  monitorServiceDebugger(serviceWc: DevToolsInspectableWebContents): void {
    if (this.monitoredService === serviceWc) return
    this.detachServiceDebugger()
    this.monitoredService = serviceWc
    try {
      if (!serviceWc.debugger.isAttached()) {
        serviceWc.debugger.attach('1.3')
      }
      void serviceWc.debugger.sendCommand('Debugger.enable').catch(() => {})
      serviceWc.debugger.on('message', (_e, method, params) => {
        if (method === 'Debugger.paused') {
          const topFrame = Array.isArray(params?.callFrames) ? params.callFrames[0] : null
          this.onDebuggerPaused({
            reason: String(params?.reason ?? 'breakpoint'),
            ...(topFrame?.url ? { scriptUrl: String(topFrame.url) } : {}),
            ...(typeof topFrame?.location?.lineNumber === 'number'
              ? { lineNumber: Number(topFrame.location.lineNumber) + 1 }
              : {}),
          })
        } else if (method === 'Debugger.resumed') {
          this.onDebuggerPaused(null)
        }
      })
      serviceWc.debugger.on('detach', () => {
        this.onDebuggerPaused(null)
      })
    } catch {
      // Debugger may already be attached by docked DevTools frontend.
    }
  }

  async debuggerResume(): Promise<void> {
    if (!this.monitoredService || this.monitoredService.isDestroyed()) return
    try {
      if (this.monitoredService.debugger.isAttached()) {
        await this.monitoredService.debugger.sendCommand('Debugger.resume')
      }
    } catch {
      // Ignore if not paused.
    }
    this.onDebuggerPaused(null)
  }

  async debuggerStepOver(): Promise<void> {
    if (!this.monitoredService || this.monitoredService.isDestroyed()) return
    try {
      if (this.monitoredService.debugger.isAttached()) {
        await this.monitoredService.debugger.sendCommand('Debugger.stepOver')
      }
    } catch {
      // Ignore if not paused.
    }
  }

  attachTarget(targetId: string, targetWc: DevToolsInspectableWebContents | null): void {
    this.currentTargetId = targetId
    if (this.currentTarget === targetWc) {
      this.applyVisibilityAndBounds()
      return
    }
    if (this.currentTarget && !this.currentTarget.isDestroyed()) {
      try {
        this.currentTarget.closeDevTools()
      } catch {
        // Ignore teardown race.
      }
    }
    this.currentTarget = targetWc
    if (!targetWc || targetWc.isDestroyed()) {
      this.devtoolsView?.setVisible(false)
      return
    }

    if (this.undocked) {
      this.destroyEmbeddedView()
      targetWc.openDevTools({ mode: 'detach', activate: true })
      return
    }

    // Recreate clean embedded view when switching targets so Mojo DevTools bindings reset cleanly.
    this.destroyEmbeddedView()
    const view = this.createView()
    this.devtoolsView = view
    this.hostView.addChildView(view)
    view.setVisible(false)

    // Detach programmatic CDP monitor before binding DevTools frontend so Chromium doesn't reject dual clients.
    if (this.monitoredService === targetWc && targetWc.debugger.isAttached()) {
      try {
        targetWc.debugger.detach()
      } catch {
        // Ignore.
      }
    }

    try {
      targetWc.setDevToolsWebContents(view.webContents)
      targetWc.openDevTools({ mode: 'detach', activate: false })
    } catch {
      // Ignore transient attach error during reload.
    }
    this.applyVisibilityAndBounds()
    void this.switchPanel(this.activePanel)
  }

  setUndocked(undocked: boolean): void {
    if (this.undocked === undocked) return
    this.undocked = undocked
    const target = this.currentTarget
    this.currentTarget = null
    this.attachTarget(this.currentTargetId, target)
  }

  async syncDock(params: {
    visible: boolean
    panel?: 'console' | 'sources' | 'memory'
    bounds?: { x: number; y: number; width: number; height: number }
  }): Promise<void> {
    this.dockVisible = params.visible
    if (params.bounds) {
      this.lastBounds = {
        x: Math.max(0, Math.round(params.bounds.x)),
        y: Math.max(0, Math.round(params.bounds.y)),
        width: Math.max(0, Math.round(params.bounds.width)),
        height: Math.max(0, Math.round(params.bounds.height)),
      }
    }
    this.applyVisibilityAndBounds()
    if (params.panel && params.panel !== this.activePanel) {
      this.activePanel = params.panel
      if (this.dockVisible) {
        await this.switchPanel(params.panel)
      }
    } else if (params.panel && this.dockVisible) {
      await this.switchPanel(params.panel)
    }
  }

  dispose(): void {
    this.detachServiceDebugger()
    if (this.currentTarget && !this.currentTarget.isDestroyed()) {
      try {
        this.currentTarget.closeDevTools()
      } catch {
        // Ignore.
      }
    }
    this.currentTarget = null
    this.destroyEmbeddedView()
  }

  private detachServiceDebugger(): void {
    if (this.monitoredService && !this.monitoredService.isDestroyed()) {
      try {
        if (this.monitoredService.debugger.isAttached()) {
          this.monitoredService.debugger.detach()
        }
      } catch {
        // Ignore.
      }
    }
    this.monitoredService = null
  }

  private destroyEmbeddedView(): void {
    if (!this.devtoolsView) return
    const view = this.devtoolsView
    this.devtoolsView = null
    try {
      view.setVisible(false)
      this.hostView.removeChildView(view)
    } catch {
      // Ignore window closing race.
    }
  }

  private applyVisibilityAndBounds(): void {
    if (!this.devtoolsView) return
    const shouldShow =
      !this.undocked
      && this.dockVisible
      && Boolean(this.currentTarget && !this.currentTarget.isDestroyed())
      && this.lastBounds.width > 20
      && this.lastBounds.height > 20
    if (shouldShow) {
      this.devtoolsView.setBounds(this.lastBounds)
      this.devtoolsView.setVisible(true)
    } else {
      this.devtoolsView.setVisible(false)
    }
  }

  private async switchPanel(panel: 'console' | 'sources' | 'memory'): Promise<void> {
    if (!this.devtoolsView || this.devtoolsView.webContents.isDestroyed()) return
    const devPanelId = panel === 'memory' ? 'heap_profiler' : panel
    const script = `
      (() => {
        try {
          const ui = globalThis.UI;
          if (ui && ui.inspectorView && typeof ui.inspectorView.showPanel === 'function') {
            ui.inspectorView.showPanel(${JSON.stringify(devPanelId)});
            return true;
          }
        } catch {}
        return false;
      })()
    `
    try {
      await this.devtoolsView.webContents.executeJavaScript(script)
    } catch {
      // DevTools frontend may still be initializing; safe to ignore.
    }
  }
}
