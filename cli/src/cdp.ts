import type { WsConnection } from './ws'

export type CdpTargetSummary = {
  id: string
  title: string
  url: string
  type: 'page'
  webSocketDebuggerUrl: string
  devtoolsFrontendUrl: string
}

export type CdpBridgeClient = {
  sendCdpCommand(method: string, params: Record<string, unknown>): Promise<unknown>
}

export type CdpRequestMessage = {
  id?: number
  method?: string
  params?: Record<string, unknown>
  sessionId?: string
}

/**
 * Thin Chrome DevTools Protocol (CDP) discovery & WebSocket adapter (ADR-0037 Phase 4B).
 *
 * Exposes standard `/json/version`, `/json/list`, and `/devtools/page/<id>` endpoints,
 * projecting Tiny's dual-thread Service + Render architecture as multi-target CDP
 * (`Target.attachedToTarget`) while bridging `DOM`, `CSS`, `Overlay`, and `Tracing`
 * to the connected DevTools / Tiny Explorer client.
 */
export class TinyCdpAdapter {
  private readonly cdpSockets = new Set<WsConnection>()
  private bridgeClient: CdpBridgeClient | null = null

  constructor(private readonly getOrigin: () => { httpOrigin: string; wsOrigin: string; title: string }) {}

  setBridgeClient(client: CdpBridgeClient | null): void {
    this.bridgeClient = client
  }

  versionJson(): Record<string, unknown> {
    const { wsOrigin } = this.getOrigin()
    return {
      Browser: 'Tiny-DevTools/1.0',
      'Protocol-Version': '1.3',
      'User-Agent': 'Tiny-Engine/3.17.5',
      'V8-Version': 'Tiny-DualThread',
      webSocketDebuggerUrl: `${wsOrigin}/devtools/page/local`,
    }
  }

  listJson(): CdpTargetSummary[] {
    const { httpOrigin, wsOrigin, title } = this.getOrigin()
    const wsUrl = `${wsOrigin}/devtools/page/local`
    return [
      {
        id: 'local',
        title: title || 'Tiny Mini-Program',
        url: `${httpOrigin}/?single=1&dev=1`,
        type: 'page',
        webSocketDebuggerUrl: wsUrl,
        devtoolsFrontendUrl: `devtools://devtools/bundled/inspector.html?ws=${encodeURIComponent(wsUrl.replace(/^ws:\/\//, ''))}`,
      },
    ]
  }

  attachCdpSocket(socket: WsConnection): void {
    this.cdpSockets.add(socket)
    socket.onClose(() => {
      this.cdpSockets.delete(socket)
    })
    socket.onMessage((raw) => {
      let req: CdpRequestMessage
      try {
        req = JSON.parse(raw) as CdpRequestMessage
      } catch {
        return
      }
      if (typeof req.id !== 'number' || typeof req.method !== 'string') return
      void this.handleCdpRequest(socket, req.id, req.method, req.params ?? {})
    })
  }

  emitEvent(method: string, params: Record<string, unknown>): void {
    for (const sock of [...this.cdpSockets]) {
      sock.sendJson({ method, params })
    }
  }

  closeAll(): void {
    for (const sock of [...this.cdpSockets]) {
      sock.close()
    }
    this.cdpSockets.clear()
  }

  private async handleCdpRequest(
    socket: WsConnection,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      const result = await this.dispatchMethod(socket, method, params)
      socket.sendJson({ id, result: result ?? {} })
    } catch (error) {
      socket.sendJson({
        id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }

  private async dispatchMethod(
    socket: WsConnection,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === 'Target.setAutoAttach') {
      if (params.autoAttach === true) {
        socket.sendJson({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'session-tiny-service',
            targetInfo: {
              targetId: 'tiny-service',
              type: 'worker',
              title: 'Tiny Service Thread (glass-easel)',
              url: 'tiny://service',
              attached: true,
            },
            waitingForDebugger: false,
          },
        })
        socket.sendJson({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'session-tiny-render',
            targetInfo: {
              targetId: 'tiny-render',
              type: 'page',
              title: 'Tiny Render Thread (WebView/Skyline)',
              url: 'tiny://render',
              attached: true,
            },
            waitingForDebugger: false,
          },
        })
      }
      return {}
    }

    if (method === 'Target.setDiscoverTargets') {
      if (params.discover === true) {
        socket.sendJson({
          method: 'Target.targetCreated',
          params: {
            targetInfo: {
              targetId: 'tiny-service',
              type: 'worker',
              title: 'Tiny Service Thread (glass-easel)',
              url: 'tiny://service',
              attached: true,
            },
          },
        })
        socket.sendJson({
          method: 'Target.targetCreated',
          params: {
            targetInfo: {
              targetId: 'tiny-render',
              type: 'page',
              title: 'Tiny Render Thread (WebView/Skyline)',
              url: 'tiny://render',
              attached: true,
            },
          },
        })
      }
      return {}
    }

    if (method === 'Target.getTargets') {
      return {
        targetInfos: [
          {
            targetId: 'tiny-service',
            type: 'worker',
            title: 'Tiny Service Thread (glass-easel)',
            url: 'tiny://service',
            attached: true,
          },
          {
            targetId: 'tiny-render',
            type: 'page',
            title: 'Tiny Render Thread (WebView/Skyline)',
            url: 'tiny://render',
            attached: true,
          },
        ],
      }
    }

    if (
      method === 'Runtime.enable'
      || method === 'DOM.enable'
      || method === 'CSS.enable'
      || method === 'Overlay.enable'
      || method === 'Network.enable'
      || method === 'Page.enable'
    ) {
      return {}
    }

    if (method === 'DOM.getDocument' || method === 'Tracing.start' || method === 'Tracing.end') {
      if (!this.bridgeClient) {
        return method === 'DOM.getDocument'
          ? { root: { nodeId: 1, nodeType: 9, nodeName: '#document', childNodeCount: 0, children: [] } }
          : {}
      }
      const res = await this.bridgeClient.sendCdpCommand(method, params)
      if (method === 'Tracing.end' && res && typeof res === 'object') {
        const traceEvents = (res as { traceEvents?: unknown[] }).traceEvents ?? []
        socket.sendJson({ method: 'Tracing.dataCollected', params: { value: traceEvents } })
        socket.sendJson({ method: 'Tracing.tracingComplete', params: { dataLossOccurred: false } })
        return {}
      }
      return res
    }

    if (this.bridgeClient) {
      return this.bridgeClient.sendCdpCommand(method, params)
    }
    return {}
  }
}
