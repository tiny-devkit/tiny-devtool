import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type {
  AppDataPanelSnapshot,
  DesktopSessionSnapshot,
  NetworkRecord,
  StoragePanelSnapshot,
  WxmlInspectNode,
  WxssStyleInspection,
} from '../shared/protocol.js'

export interface IdeAutomationController {
  listSessions(): Array<{ sessionId: string; projectDir: string; projectName: string; currentPage: string; activeRenderer: string; status: string }>
  openProject(projectDir: string): Promise<{ sessionId: string; snapshot: DesktopSessionSnapshot }>
  getSession(sessionOrDir?: string): {
    getSnapshot(): DesktopSessionSnapshot
    reload(): Promise<void>
    compile(): Promise<void>
    navigate(url: string): Promise<void>
    back(delta?: number): Promise<void>
    captureScreenshot(): Promise<Buffer>
    getWxmlTree(): Promise<WxmlInspectNode | null>
    inspectNode(nodeId: string): Promise<WxssStyleInspection | null>
    getAppData(): Promise<AppDataPanelSnapshot | null>
    setAppData(target: { nodeId?: string; patch: Record<string, unknown> }): Promise<AppDataPanelSnapshot | null>
    getNetworkRecords(): NetworkRecord[]
    getStorageSnapshot(): StoragePanelSnapshot
    tap(x: number, y: number): Promise<void>
    inputText(text: string): Promise<void>
  } | null
}

export type DesktopAutomationEndpointFile = {
  pid: number
  port: number
  token: string
  startedAt: number
}

export function defaultAutomationEndpointFile(): string {
  return path.join(os.homedir(), '.tiny-devtool', 'desktop.json')
}

/**
 * Local HTTP/JSON automation control server (`127.0.0.1`) enabling `@tiny-devkit/cli`
 * (`tiny open` / `tiny ide ...`), CI E2E harnesses, and AI coding agents to drive
 * the running Tiny Desktop Companion IDE programmatically (ADR-0039).
 */
export class DesktopAutomationServer {
  private server: http.Server | null = null
  private readonly token = crypto.randomBytes(16).toString('hex')
  private readonly endpointFilePath: string
  private boundPort = 0

  constructor(
    private readonly controller: IdeAutomationController,
    options: { endpointFilePath?: string } = {},
  ) {
    this.endpointFilePath = options.endpointFilePath ?? defaultAutomationEndpointFile()
  }

  get port(): number {
    return this.boundPort
  }

  get authToken(): string {
    return this.token
  }

  async start(preferredPort = 0): Promise<DesktopAutomationEndpointFile> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(preferredPort, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    const addr = server.address() as AddressInfo | null
    this.boundPort = addr?.port ?? preferredPort
    const info: DesktopAutomationEndpointFile = {
      pid: process.pid,
      port: this.boundPort,
      token: this.token,
      startedAt: Date.now(),
    }
    try {
      fs.mkdirSync(path.dirname(this.endpointFilePath), { recursive: true })
      fs.writeFileSync(this.endpointFilePath, `${JSON.stringify(info, null, 2)}\n`, 'utf8')
    } catch {
      // Ignore if homedir is read-only in sandboxed test runs.
    }
    return info
  }

  async stop(): Promise<void> {
    try {
      if (fs.existsSync(this.endpointFilePath)) {
        const current = JSON.parse(fs.readFileSync(this.endpointFilePath, 'utf8')) as { pid?: number }
        if (current.pid === process.pid) {
          fs.unlinkSync(this.endpointFilePath)
        }
      }
    } catch {
      // Ignore cleanup race.
    }
    const srv = this.server
    this.server = null
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const auth = req.headers['x-tiny-ide-token']
    if (auth !== this.token) {
      this.sendJson(res, 401, { ok: false, error: 'Unauthorized automation token' })
      return
    }
    let bodyObj: Record<string, any> = {}
    if (req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      if (chunks.length > 0) {
        try {
          bodyObj = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
        } catch {
          this.sendJson(res, 400, { ok: false, error: 'Invalid JSON body' })
          return
        }
      }
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const sessionKey = String(bodyObj.session ?? url.searchParams.get('session') ?? '')

    try {
      if (url.pathname === '/api/status') {
        this.sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          sessions: this.controller.listSessions(),
        })
        return
      }

      if (url.pathname === '/api/open' && req.method === 'POST') {
        const projectDir = String(bodyObj.projectDir ?? '')
        if (!projectDir) {
          this.sendJson(res, 400, { ok: false, error: 'Missing projectDir' })
          return
        }
        const opened = await this.controller.openProject(projectDir)
        this.sendJson(res, 200, { ok: true, ...opened })
        return
      }

      const session = this.controller.getSession(sessionKey || undefined)
      if (!session) {
        this.sendJson(res, 404, { ok: false, error: 'No active project session found' })
        return
      }

      switch (url.pathname) {
        case '/api/snapshot':
          this.sendJson(res, 200, { ok: true, snapshot: session.getSnapshot() })
          return
        case '/api/reload':
          await session.reload()
          this.sendJson(res, 200, { ok: true, snapshot: session.getSnapshot() })
          return
        case '/api/compile':
          await session.compile()
          this.sendJson(res, 200, { ok: true, snapshot: session.getSnapshot() })
          return
        case '/api/navigate':
          await session.navigate(String(bodyObj.url ?? ''))
          this.sendJson(res, 200, { ok: true, snapshot: session.getSnapshot() })
          return
        case '/api/back':
          await session.back(Number(bodyObj.delta ?? 1))
          this.sendJson(res, 200, { ok: true, snapshot: session.getSnapshot() })
          return
        case '/api/screenshot': {
          const png = await session.captureScreenshot()
          this.sendJson(res, 200, {
            ok: true,
            pngBase64: png.toString('base64'),
            byteLength: png.byteLength,
          })
          return
        }
        case '/api/wxml':
          if (bodyObj.nodeId || url.searchParams.get('nodeId')) {
            const detail = await session.inspectNode(String(bodyObj.nodeId ?? url.searchParams.get('nodeId')))
            this.sendJson(res, 200, { ok: true, detail })
          } else {
            const tree = await session.getWxmlTree()
            this.sendJson(res, 200, { ok: true, tree })
          }
          return
        case '/api/appdata':
          if (req.method === 'POST' && bodyObj.patch) {
            const updated = await session.setAppData({ nodeId: bodyObj.nodeId, patch: bodyObj.patch })
            this.sendJson(res, 200, { ok: true, appData: updated })
          } else {
            const appData = await session.getAppData()
            this.sendJson(res, 200, { ok: true, appData })
          }
          return
        case '/api/console':
          this.sendJson(res, 200, { ok: true, diagnostics: session.getSnapshot().diagnostics })
          return
        case '/api/network':
          this.sendJson(res, 200, { ok: true, records: session.getNetworkRecords() })
          return
        case '/api/storage':
          this.sendJson(res, 200, { ok: true, storage: session.getStorageSnapshot() })
          return
        case '/api/tap':
          await session.tap(Number(bodyObj.x ?? 0), Number(bodyObj.y ?? 0))
          this.sendJson(res, 200, { ok: true })
          return
        case '/api/input':
          await session.inputText(String(bodyObj.text ?? ''))
          this.sendJson(res, 200, { ok: true })
          return
        default:
          this.sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${url.pathname}` })
      }
    } catch (err) {
      this.sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(JSON.stringify(payload))
  }
}
