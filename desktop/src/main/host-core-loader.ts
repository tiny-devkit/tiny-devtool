import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { WasmHostCore, initSync } from '@tiny-devkit/host-core-wasm'
import type { RendererKind } from '@tiny-devkit/manifest'

export type StylePreloadDescriptor = {
  path: string
  outputPath: string
  bincodeOutputPath?: string
}

export type HostCoreAction =
  | { type: 'sendServiceFrame'; frame: Record<string, unknown> }
  | { type: 'sendRenderFrame'; pageId: string; frame: Record<string, unknown> }
  | {
      type: 'createPage'
      pageId: string
      path: string
      renderer: RendererKind
      stylePreload?: StylePreloadDescriptor[]
    }
  | { type: 'activatePage'; pageId: string }
  | { type: 'destroyPage'; pageId: string }
  | { type: 'setAppVisible'; visible: boolean }
  | { type: 'updateUIState'; state: Record<string, unknown> }
  | { type: 'commandResult'; command: string; result: unknown }
  | { type: 'platformCall'; requestId: string; method: string; params: Record<string, unknown>; pageId?: string }
  | { type: 'renderHostRequest'; requestId: string; pageId: string; method: string; payload: unknown }
  | { type: 'diagnostic'; level: string; payload: Record<string, unknown> }

export interface DesktopHostCoreInstance {
  start(nowMs: number): HostCoreAction[]
  handleEvent(event: Record<string, unknown>, nowMs: number): HostCoreAction[]
  setAppVisible(visible: boolean): HostCoreAction[]
  exportTraceJson(): unknown
  dispose(): void
}

let wasmInitPromise: Promise<void> | null = null

async function ensureHostCoreWasmInitialized(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const req = createRequire(import.meta.url)
      const jsEntry = req.resolve('@tiny-devkit/host-core-wasm')
      const wasmPath = path.join(path.dirname(jsEntry), 'tiny_host_core_wasm_bg.wasm')
      const bytes = await fs.readFile(wasmPath)
      const compiled = await WebAssembly.compile(new Uint8Array(bytes))
      initSync({ module: compiled })
    })().catch((err) => {
      wasmInitPromise = null
      throw err
    })
  }
  await wasmInitPromise
}

/**
 * Instantiate the shared Rust `HostCore` via WebAssembly inside Electron's Main
 * process so Main loads zero native `.node` C++/Rust addons (ADR-0039).
 */
export async function createDesktopHostCore(config: {
  appId: string
  manifest: unknown
  initialPath: string
  maxPageStack?: number
  initialExitState?: unknown
}): Promise<DesktopHostCoreInstance> {
  await ensureHostCoreWasmInitialized()
  const core = new WasmHostCore(JSON.stringify(config))
  let disposed = false

  const decodeActions = (rawJson: string): HostCoreAction[] => {
    try {
      const parsed = JSON.parse(rawJson)
      return Array.isArray(parsed) ? (parsed as HostCoreAction[]) : []
    } catch {
      return []
    }
  }

  return {
    start(nowMs) {
      if (disposed) return []
      return decodeActions(core.start(nowMs))
    },
    handleEvent(event, nowMs) {
      if (disposed) return []
      return decodeActions(core.handle_event(JSON.stringify(event), nowMs))
    },
    setAppVisible(visible) {
      if (disposed) return []
      return decodeActions(core.set_app_visible(visible))
    },
    exportTraceJson() {
      if (disposed) return { traceEvents: [] }
      try {
        return JSON.parse(core.export_trace_json())
      } catch {
        return { traceEvents: [] }
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      core.free()
    },
  }
}
