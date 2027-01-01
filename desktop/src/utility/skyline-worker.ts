import {
  DesktopSkylineWorkerHost,
  type ServicePortMessage,
  type SkylineSceneStyleInput,
  type SkylineWorkerCommand,
} from './skyline-session.js'

export {
  DesktopSkylineWorkerHost,
  type ServicePortMessage,
  type SkylineSceneStyleInput,
  type SkylineWorkerCommand,
}

type UtilityPortEvent = {
  data: (SkylineWorkerCommand & { rpcId?: number }) | { type: 'attachServicePort' }
  ports?: Array<{
    on(event: 'message', cb: (evt: { data: ServicePortMessage }) => void): void
    start(): void
    close?(): void
  }>
}

const parentPort = (process as unknown as {
  parentPort?: {
    on(event: 'message', listener: (e: UtilityPortEvent) => void): void
    postMessage(msg: unknown): void
  }
}).parentPort

if (parentPort) {
  let servicePort: NonNullable<UtilityPortEvent['ports']>[number] | null = null

  const host = new DesktopSkylineWorkerHost(
    (notice) => {
      parentPort.postMessage({ type: 'frameReady', notice })
    },
    {
      onRenderFrame: (pageId, frame) => {
        parentPort.postMessage({ type: 'renderFrame', pageId, frame })
      },
      onImeNotice: (ime) => {
        parentPort.postMessage({ type: 'imeNotice', ime })
      },
      onNavigateBack: () => {
        parentPort.postMessage({ type: 'navigateBack' })
      },
    },
  )

  parentPort.on('message', (event) => {
    const raw = event.data
    if (!raw || typeof raw !== 'object') return

    if (raw.type === 'attachServicePort') {
      servicePort?.close?.()
      const port = event.ports?.[0] ?? null
      servicePort = port
      if (port) {
        port.on('message', (msgEvt) => {
          if (msgEvt?.data) {
            host.handleServicePortMessage(msgEvt.data)
          }
        })
        port.start()
      }
      return
    }

    const cmd = raw as SkylineWorkerCommand & { rpcId?: number }
    const rpcId = cmd.rpcId

    switch (cmd.type) {
      case 'inspectPoint':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: host.inspectPoint(cmd.pageId, cmd.x, cmd.y),
        })
        return
      case 'inspectTree':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: host.inspectTree(cmd.pageId),
        })
        return
      case 'getCanvasRects':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: host.getCanvasRects(cmd.pageId),
        })
        return
      case 'getComputedStyle':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: host.getComputedStyle(cmd.pageId, cmd.nodeId, cmd.props),
        })
        return
      case 'setInlineStyle':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: { ok: host.setInlineStyle(cmd.pageId, cmd.nodeId, cmd.inlineStyle) },
        })
        return
      case 'applyScene':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: { ok: host.applyScene(cmd.pageId, cmd.styles, cmd.opsJson) },
        })
        return
      case 'traceDrain':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: host.traceDrain(),
        })
        return
      case 'drainEvents':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: host.drainEvents(),
        })
        return
      case 'drainSlivers':
        parentPort.postMessage({
          type: 'rpcReply',
          rpcId,
          result: host.drainSliverRequests(),
        })
        return
      case 'dispose':
        servicePort?.close?.()
        servicePort = null
        break
      default:
        break
    }

    const info = host.handleCommand(cmd)
    if (rpcId !== undefined) {
      parentPort.postMessage({ type: 'rpcReply', rpcId, result: info })
    }
  })
}
