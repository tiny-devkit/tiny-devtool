import { contextBridge, ipcRenderer } from 'electron'
import { DESKTOP_IPC } from '../shared/protocol.js'

/**
 * Sandboxed Preload for Guest `<webview>` mini-program WebView render pages.
 */
let frameListener: ((raw: string) => void) | null = null
const pendingFrames: string[] = []

let hostEventListener: ((evt: { name?: string; payload?: unknown }) => void) | null = null
const pendingHostEvents: Array<{ name?: string; payload?: unknown }> = []

let bindPageListener: ((appId: string, pageId: string) => void) | null = null
let pendingBind: { appId: string; pageId: string } | null = null

let domInspectorHandler: ((req: { action: string; payload?: unknown }) => unknown) | null = null

ipcRenderer.on(DESKTOP_IPC.renderReceiveFrame, (_e, raw: unknown) => {
  const str = String(raw ?? '')
  if (frameListener) frameListener(str)
  else pendingFrames.push(str)
})

ipcRenderer.on(DESKTOP_IPC.renderHostEvent, (_e, evt: unknown) => {
  const parsed = typeof evt === 'string' ? JSON.parse(evt) : evt
  if (hostEventListener) hostEventListener(parsed as { name?: string; payload?: unknown })
  else pendingHostEvents.push(parsed as { name?: string; payload?: unknown })
})

ipcRenderer.on(DESKTOP_IPC.renderBindPage, (_e, payload: { appId: string; pageId: string }) => {
  if (bindPageListener) bindPageListener(payload.appId, payload.pageId)
  else pendingBind = payload
})

ipcRenderer.on(DESKTOP_IPC.renderInspectDom, (_e, envelope: { requestId: string; action: string; payload?: unknown }) => {
  try {
    const result = domInspectorHandler
      ? domInspectorHandler({ action: envelope.action, payload: envelope.payload })
      : null
    ipcRenderer.send(`${DESKTOP_IPC.renderInspectDom}:reply`, {
      requestId: envelope.requestId,
      ok: true,
      result,
    })
  } catch (err) {
    ipcRenderer.send(`${DESKTOP_IPC.renderInspectDom}:reply`, {
      requestId: envelope.requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
})

contextBridge.exposeInMainWorld('__tinyDesktopRenderBridge', {
  postNative(payload: Record<string, unknown>): void {
    ipcRenderer.send(DESKTOP_IPC.renderPost, payload)
  },
  onReceiveFrame(cb: (raw: string) => void): void {
    frameListener = cb
    while (pendingFrames.length > 0) cb(pendingFrames.shift()!)
  },
  onHostEvent(cb: (evt: { name?: string; payload?: unknown }) => void): void {
    hostEventListener = cb
    while (pendingHostEvents.length > 0) cb(pendingHostEvents.shift()!)
  },
  onBindPage(cb: (appId: string, pageId: string) => void): void {
    bindPageListener = cb
    if (pendingBind) {
      const { appId, pageId } = pendingBind
      pendingBind = null
      cb(appId, pageId)
    }
  },
  onInspectDom(cb: (req: { action: string; payload?: unknown }) => unknown): void {
    domInspectorHandler = cb
  },
})
