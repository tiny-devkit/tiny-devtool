import { contextBridge, ipcRenderer } from 'electron'
import { DESKTOP_IPC } from '../shared/protocol.js'

/**
 * Sandboxed Preload for the Hidden Service `WebContents` (ADR-0039 Plan A).
 *
 * Bridges `@tiny-devkit/host-native/service` to:
 * - Main process `HostCore` & synchronous host state (`system.info` 0ms cached, `storage.*` / `fs.*` sync)
 * - Direct Mojo `MessagePort` binary channel to the Skyline `utilityProcess`
 */
let cachedSystemSnapshot: {
  systemInfo: Record<string, unknown>
  menuButton: Record<string, unknown>
} | null = null

let skylinePort: MessagePort | null = null
const pendingSkylineMsgs: Array<{ msg: unknown; transfer?: Transferable[] }> = []

let nextSharedId = 1
let nextMapperId = 1
const sharedValues = new Map<number, string>()

ipcRenderer.on(DESKTOP_IPC.serviceSystemSnapshot, (_e, snapshot) => {
  if (snapshot && typeof snapshot === 'object') {
    cachedSystemSnapshot = snapshot as {
      systemInfo: Record<string, unknown>
      menuButton: Record<string, unknown>
    }
  }
})

ipcRenderer.on(DESKTOP_IPC.serviceSkylinePort, (event) => {
  const port = event.ports?.[0]
  if (!port) return
  skylinePort = port
  port.onmessage = (msgEvent) => {
    const data = msgEvent.data as { type?: string; updates?: Record<string, unknown> } | undefined
    if (data?.type === 'sharedValueSync' && data.updates) {
      for (const [k, v] of Object.entries(data.updates)) {
        const sid = Number(k)
        if (Number.isInteger(sid) && sid > 0) {
          sharedValues.set(sid, JSON.stringify(v))
        }
      }
    }
  }
  port.start()
  for (const item of pendingSkylineMsgs.splice(0)) {
    port.postMessage(item.msg, item.transfer ?? [])
  }
})

function postSkyline(msg: unknown, transfer?: Transferable[]): void {
  if (skylinePort) {
    skylinePort.postMessage(msg, transfer ?? [])
  } else {
    pendingSkylineMsgs.push({ msg, transfer })
  }
}

let frameListener: ((raw: string) => void) | null = null
const queuedFrames: string[] = []

ipcRenderer.on(DESKTOP_IPC.serviceReceiveFrame, (_e, raw: unknown) => {
  const str = String(raw ?? '')
  if (frameListener) frameListener(str)
  else queuedFrames.push(str)
})

let debugEvalHandler: ((req: { action: string; payload?: unknown }) => unknown) | null = null

ipcRenderer.on(DESKTOP_IPC.serviceEvalDebug, (_e, envelope: { requestId: string; action: string; payload?: unknown }) => {
  try {
    const res = debugEvalHandler ? debugEvalHandler({ action: envelope.action, payload: envelope.payload }) : null
    Promise.resolve(res)
      .then((value) => {
        ipcRenderer.send(`${DESKTOP_IPC.serviceEvalDebug}:reply`, {
          requestId: envelope.requestId,
          ok: true,
          result: value,
        })
      })
      .catch((err) => {
        ipcRenderer.send(`${DESKTOP_IPC.serviceEvalDebug}:reply`, {
          requestId: envelope.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      })
  } catch (err) {
    ipcRenderer.send(`${DESKTOP_IPC.serviceEvalDebug}:reply`, {
      requestId: envelope.requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
})

contextBridge.exposeInMainWorld('__tinyDesktopServiceHost', {
  notifyReady(initialPath: string): void {
    ipcRenderer.send(DESKTOP_IPC.serviceReady, { initialPath })
  },
  sendFrame(raw: string): void {
    ipcRenderer.send(DESKTOP_IPC.serviceSendFrame, raw)
  },
  onReceiveFrame(cb: (raw: string) => void): void {
    frameListener = cb
    while (queuedFrames.length > 0) {
      cb(queuedFrames.shift()!)
    }
  },
  onDebugEval(cb: (req: { action: string; payload?: unknown }) => unknown): void {
    debugEvalHandler = cb
  },
  syncHostCall(method: string, payloadJson: string): string {
    if (method === 'system.info' && cachedSystemSnapshot?.systemInfo) {
      return JSON.stringify(cachedSystemSnapshot.systemInfo)
    }
    if (method === 'system.menuButton' && cachedSystemSnapshot?.menuButton) {
      return JSON.stringify(cachedSystemSnapshot.menuButton)
    }
    return String(ipcRenderer.sendSync(DESKTOP_IPC.serviceSyncCall, { method, payloadJson }) ?? 'null')
  },
  canvasSend(payloadJson: string): void {
    ipcRenderer.send(DESKTOP_IPC.serviceCanvasSend, payloadJson)
  },
  log(level: string, message: string): void {
    ipcRenderer.send(DESKTOP_IPC.serviceLog, { level, message })
  },
  error(message: string): void {
    ipcRenderer.send(DESKTOP_IPC.serviceError, { message })
  },
  skyline: {
    applyOpsBinary(pageId: string, tsnoBytes: Uint8Array): void {
      const copy = new Uint8Array(tsnoBytes.byteLength)
      copy.set(tsnoBytes)
      postSkyline({ type: 'applyOpsBinary', pageId, tsnoBytes: copy })
    },
    clearStyles(pageId: string): void {
      postSkyline({ type: 'clearStyles', pageId })
    },
    appendStyle(pageId: string, stylePath: string, content: string, scopeId: number): void {
      postSkyline({ type: 'appendStyle', pageId, stylePath, content, scopeId })
    },
    flush(pageId: string): void {
      postSkyline({ type: 'flush', pageId })
    },
  },
  worklet: {
    createShared(initialJson: string): number {
      const id = nextSharedId++
      sharedValues.set(id, initialJson || '0')
      postSkyline({ type: 'workletCreateShared', expectedId: id, initialJson })
      return id
    },
    getShared(sharedId: number): string {
      return sharedValues.get(sharedId) ?? '0'
    },
    setShared(sharedId: number, valueJson: string): void {
      sharedValues.set(sharedId, valueJson)
      postSkyline({ type: 'workletSetShared', sharedId, valueJson })
    },
    startAnim(sharedId: number, specJson: string): void {
      postSkyline({ type: 'workletStartAnim', sharedId, specJson })
    },
    cancelAnim(sharedId: number): void {
      postSkyline({ type: 'workletCancelAnim', sharedId })
    },
    registerMapper(
      pageId: string,
      nodeId: string,
      deps: number[],
      workletHash: number,
      asString: string,
      closureJson: string,
    ): number {
      const mapperId = nextMapperId++
      postSkyline({
        type: 'workletRegisterMapper',
        expectedMapperId: mapperId,
        pageId,
        nodeId,
        deps,
        workletHash,
        asString,
        closureJson,
      })
      return mapperId
    },
    unregisterMapper(mapperId: number): void {
      postSkyline({ type: 'workletUnregisterMapper', mapperId })
    },
    registerEventBinding(
      pageId: string,
      nodeId: string,
      eventName: string,
      workletHash: number,
      asString: string,
      closureJson: string,
    ): void {
      postSkyline({
        type: 'workletRegisterEventBinding',
        pageId,
        nodeId,
        eventName,
        workletHash,
        asString,
        closureJson,
      })
    },
    unregisterEventBinding(pageId: string, nodeId: string, eventName: string): void {
      postSkyline({
        type: 'workletUnregisterEventBinding',
        pageId,
        nodeId,
        eventName,
      })
    },
  },
})
