import type { DesktopRendererKind, TinyDesktopBridge } from '../shared/protocol.js'
import { SkylineWebGLSurface } from './skyline-webgl-surface.js'
import {
  DesktopHybridRuntimePort,
  type DesktopGuestWebViewSurfaceHost,
} from './desktop-runtime-port.js'

declare global {
  interface Window {
    tinyDesktop?: TinyDesktopBridge
    __TINY_DESKTOP_PORT__?: DesktopHybridRuntimePort
  }
}

export interface DesktopRendererShellOptions {
  mountElement: HTMLElement
  webviewHost?: DesktopGuestWebViewSurfaceHost
  resolveRenderer?: (pageId: string, url: string) => DesktopRendererKind
}

const noopWebviewHost: DesktopGuestWebViewSurfaceHost = {
  ensurePage() {},
  updateLayout() {},
  focusPage() {},
  hideAll() {},
  destroyPage() {},
}

/**
 * Mounts the low-level hybrid Skyline + Guest `<webview>` surface controller inside a DOM slot.
 */
export function mountDesktopDevtoolsShell(
  options: DesktopRendererShellOptions,
): DesktopHybridRuntimePort | null {
  const bridge = window.tinyDesktop
  if (!bridge) return null

  const root = options.mountElement
  const surfaceHost = root.ownerDocument.createElement('div')
  surfaceHost.dataset.tinyDesktopSkylineHost = 'true'
  surfaceHost.style.position = 'relative'
  surfaceHost.style.width = '100%'
  surfaceHost.style.height = '100%'
  root.appendChild(surfaceHost)

  const skylineSurface = new SkylineWebGLSurface(surfaceHost, bridge.skyline)
  const port = new DesktopHybridRuntimePort(
    bridge.skyline,
    options.webviewHost ?? noopWebviewHost,
    skylineSurface,
    options.resolveRenderer ?? ((_id, url) => (url.startsWith('skyline://') ? 'skyline' : 'webview')),
  )
  window.__TINY_DESKTOP_PORT__ = port
  return port
}
