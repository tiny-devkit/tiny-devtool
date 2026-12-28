import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Diagnostic } from '@tiny-devkit/manifest'
import { createIncrementalCompiler, type CompileResult } from '@tiny-devkit/compiler'
import { TinyCdpAdapter } from './cdp'
import { formatDiagnostic } from './format'
import { buildExplorerDeepLink, buildExplorerShortLink, detectLanIpv4, renderQrSvg, renderTerminalQr } from './lan'
import { acceptWebSocket, type WsConnection } from './ws'

export type DevServerOptions = {
  sourceDir: string
  /** Fixed output directory; defaults to a temporary directory removed on stop. */
  outputDir?: string
  host?: string
  port?: number
  /** Bind LAN interface and display scannable Tiny Explorer QR code (ADR-0037 Phase 4B). */
  lan?: boolean
  typecheck?: boolean
  stdout?: (line: string) => void
  stderr?: (line: string) => void
}

export type DevServerHandle = {
  url: string
  wsUrl: string
  cdpUrl: string
  explorerUrl?: string
  outputDir: string
  stop: () => Promise<void>
}

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 5189
const RUNTIME_ROUTE = '/runtime/'
const REGISTRY_ROUTE = '/runtime/apps.json'
const WS_ROUTE = '/__tiny_dev/ws'
const CDP_WS_PREFIX = '/devtools/page/'
const DEVTOOL_APP_ID = 'local'

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.fpcssb': 'application/octet-stream',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

type BuildMeta = {
  ok: boolean
  pages: number
  components: number
  title: string
  firstPage: string
  diagnostics: Diagnostic[]
  errors: string[]
}

type DevStatus = {
  ok: boolean
  diagnostics: string[]
}

function resolveDevtoolUiDir(): string {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'devtool-ui')
  if (!fs.existsSync(path.join(dir, 'index.html'))) {
    throw new Error(
      'The embedded Tiny devtool UI is missing. ' +
        'From the repository root run `pnpm build:devtool-ui` (or `pnpm build`). ' +
        'The packaged @tiny-devkit/cli includes it automatically.',
    )
  }
  return dir
}

function summarizeCompileResult(result: CompileResult): BuildMeta {
  const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')
  const manifest = result.manifest
  const effective = manifest.app?.configuration?.effective as {
    window?: { navigationBarTitleText?: unknown }
  } | undefined
  const title = typeof effective?.window?.navigationBarTitleText === 'string'
    ? effective.window.navigationBarTitleText
    : ''
  const subPackagePages = (manifest.subPackages ?? []).reduce(
    (total, subPackage) => total + subPackage.pages.length,
    0,
  )
  return {
    ok: errors.length === 0,
    pages: manifest.pages.length + subPackagePages,
    components: manifest.components.length,
    title,
    firstPage: manifest.pages[0]?.path ?? '',
    diagnostics: result.diagnostics,
    errors: errors.map(formatDiagnostic),
  }
}

function printDiagnostics(
  diagnostics: Diagnostic[],
  errors: string[],
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): void {
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === 'error') stderr(formatDiagnostic(diagnostic))
    else if (diagnostic.severity === 'warning') stdout(formatDiagnostic(diagnostic))
  }
  for (const error of errors) {
    if (!diagnostics.some((diagnostic) => formatDiagnostic(diagnostic) === error)) {
      stderr(error)
    }
  }
}

function sendText(
  response: http.ServerResponse,
  statusCode: number,
  body: string,
  contentType = 'text/plain; charset=utf-8',
  headOnly = false,
): void {
  response.statusCode = statusCode
  response.setHeader('Content-Type', contentType)
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Access-Control-Allow-Origin', '*')
  response.end(headOnly ? undefined : body)
}

async function serveFile(
  response: http.ServerResponse,
  filePath: string,
  headOnly: boolean,
): Promise<void> {
  try {
    const data = await fsPromises.readFile(filePath)
    response.statusCode = 200
    response.setHeader(
      'Content-Type',
      CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    )
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Access-Control-Allow-Origin', '*')
    response.end(headOnly ? undefined : data)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    sendText(
      response,
      code === 'ENOENT' ? 404 : 500,
      code === 'ENOENT' ? 'Not found' : 'Read failed',
      'text/plain; charset=utf-8',
      headOnly,
    )
  }
}

/**
 * Compile, incrementally watch, and serve a mini-program over a unified
 * bidirectional WebSocket (`/ __tiny_dev/ws`) with CDP discovery and optional
 * LAN QR code for `Tiny Explorer` (ADR-0037 Phase 4A + 4B).
 */
export async function startDevServer(options: DevServerOptions): Promise<DevServerHandle> {
  const sourceDir = path.resolve(options.sourceDir)
  const outputDir = options.outputDir
    ? path.resolve(options.outputDir)
    : await fsPromises.mkdtemp(path.join(os.tmpdir(), 'tiny-dev-'))
  const ownsOutput = !options.outputDir
  const host = options.lan ? '0.0.0.0' : (options.host ?? DEFAULT_HOST)
  const port = options.port ?? DEFAULT_PORT
  const stdout = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))

  let stopped = false
  let latestStatus: DevStatus = { ok: false, diagnostics: [] }
  let building = false
  const pendingChangedFiles = new Set<string>()
  let rebuildTimer: ReturnType<typeof setTimeout> | undefined
  const wsClients = new Set<WsConnection>()
  const pendingCdpCalls = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let cdpCallSeq = 0
  let watcher: fs.FSWatcher | undefined
  let activeServer: http.Server | undefined

  const broadcast = (payload: unknown): void => {
    for (const client of [...wsClients]) {
      client.sendJson(payload)
    }
  }

  try {
    const devtoolUiDir = resolveDevtoolUiDir()
    const projectLabel = path.basename(sourceDir) || sourceDir
    let projectMeta = { title: '', pages: 0, firstPage: '' }
    const rememberProjectMeta = (meta: BuildMeta): void => {
      if (meta.pages === 0 && !meta.firstPage && !meta.title) return
      projectMeta = {
        title: meta.title,
        pages: meta.pages,
        firstPage: meta.firstPage,
      }
    }
    const registryJson = (): string => JSON.stringify({
      schemaVersion: 1,
      apps: [{
        id: DEVTOOL_APP_ID,
        label: projectLabel,
        title: projectMeta.title,
        pages: projectMeta.pages,
        firstPage: projectMeta.firstPage,
      }],
    }, null, 2)

    const compiler = createIncrementalCompiler({
      sourceDir,
      outputDir,
      clean: true,
      ...(options.typecheck === false ? { typecheck: false } : {}),
    })

    const startedAt = Date.now()
    try {
      const initialResult = await compiler.initialBuild()
      const meta = summarizeCompileResult(initialResult)
      latestStatus = { ok: meta.ok, diagnostics: meta.errors }
      rememberProjectMeta(meta)
      printDiagnostics(meta.diagnostics, meta.errors, stdout, stderr)
      if (meta.ok) {
        stdout(`Compiled in ${Date.now() - startedAt}ms`)
      } else {
        stderr(`Initial build failed (${Date.now() - startedAt}ms)`)
      }
    } catch (error) {
      const msg = `Build failed: ${error instanceof Error ? error.message : String(error)}`
      latestStatus = { ok: false, diagnostics: [msg] }
      stderr(msg)
    }

    const tracesDir = path.join(sourceDir, '.tiny-traces')
    let boundOrigin = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`
    let boundWsOrigin = boundOrigin.replace(/^http:/, 'ws:')
    let explorerShortUrl: string | undefined

    const cdpAdapter = new TinyCdpAdapter(() => ({
      httpOrigin: boundOrigin,
      wsOrigin: boundWsOrigin,
      title: projectMeta.title || projectLabel,
    }))

    cdpAdapter.setBridgeClient({
      sendCdpCommand: (method, params) => {
        const target = [...wsClients][0]
        if (!target) return Promise.resolve({})
        const reqId = `cdp-${++cdpCallSeq}`
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingCdpCalls.delete(reqId)
            reject(new Error(`CDP request ${method} timed out`))
          }, 10_000)
          pendingCdpCalls.set(reqId, {
            resolve: (v) => { clearTimeout(timer); resolve(v) },
            reject: (e) => { clearTimeout(timer); reject(e) },
          })
          target.sendJson({ type: 'cdpRequest', id: reqId, method, params })
        })
      },
    })

    const handleRequest = async (
      request: http.IncomingMessage,
      response: http.ServerResponse,
    ): Promise<void> => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendText(response, 405, 'Method not allowed')
        return
      }
      let url: URL
      try {
        url = new URL(request.url ?? '/', 'http://localhost')
      } catch {
        sendText(response, 400, 'Bad request')
        return
      }
      if (url.pathname === '/__tiny_dev/qr.svg') {
        const targetLink = explorerShortUrl ?? buildExplorerShortLink(boundOrigin, DEVTOOL_APP_ID)
        sendText(
          response,
          200,
          renderQrSvg(targetLink, 12),
          'image/svg+xml; charset=utf-8',
          request.method === 'HEAD',
        )
        return
      }
      if (url.pathname === '/__tiny_dev/traces') {
        let files: Array<{ name: string; size: number; mtimeMs: number; url: string }> = []
        try {
          const names = await fsPromises.readdir(tracesDir)
          for (const name of names) {
            if (!name.endsWith('.perfetto.json')) continue
            const stat = await fsPromises.stat(path.join(tracesDir, name))
            files.push({
              name,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              url: `/__tiny_dev/traces/${encodeURIComponent(name)}`,
            })
          }
          files.sort((a, b) => b.mtimeMs - a.mtimeMs)
        } catch {}
        sendText(response, 200, JSON.stringify({ dir: tracesDir, files }, null, 2), 'application/json; charset=utf-8', request.method === 'HEAD')
        return
      }
      if (url.pathname.startsWith('/__tiny_dev/traces/')) {
        const rawName = decodeURIComponent(url.pathname.slice('/__tiny_dev/traces/'.length))
        if (!rawName || rawName.includes('/') || rawName.includes('..') || !rawName.endsWith('.perfetto.json')) {
          sendText(response, 400, 'Invalid trace filename')
          return
        }
        const target = path.join(tracesDir, rawName)
        try {
          const content = await fsPromises.readFile(target)
          response.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="${rawName}"`,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
          })
          if (request.method === 'HEAD') response.end()
          else response.end(content)
        } catch {
          sendText(response, 404, 'Trace file not found')
        }
        return
      }
      if (url.pathname === '/__tiny_dev/qr') {
        const targetLink = explorerShortUrl ?? buildExplorerShortLink(boundOrigin, DEVTOOL_APP_ID)
        const svg = renderQrSvg(targetLink, 12)
        const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tiny Explorer 扫码调试</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,sans-serif;color:#111}.card{background:#fff;border-radius:20px;padding:32px;box-shadow:0 12px 36px rgba(0,0,0,.08);text-align:center;width:100%;max-width:440px}h1{font-size:20px;margin:0 0 8px}p{margin:0 0 18px;color:#666;font-size:13px}.qr{display:inline-block;padding:12px;background:#fff;border-radius:12px;border:1px solid #eee}.qr svg{display:block;width:280px;height:280px}code{display:block;margin-top:16px;padding:10px 12px;background:#f3f4f6;border-radius:8px;font-size:12px;word-break:break-all;user-select:all}.traces{margin-top:24px;text-align:left;border-top:1px solid #eee;padding-top:16px}.traces h2{font-size:13px;margin:0 0 10px;color:#333;display:flex;justify-content:space-between;align-items:center}.traces ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}.traces li a{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;color:#111;text-decoration:none;font-size:12px}.traces li a:hover{background:#eef2ff;border-color:#c7d2fe}.empty{font-size:12px;color:#888}</style></head><body><div class="card"><h1>Tiny Explorer 真机扫码</h1><p>用 iOS Tiny Explorer 扫描下方二维码即可连接局域网热更新</p><div class="qr">${svg}</div><code>${targetLink}</code><div class="traces"><h2><span>真机回传 Perfetto Trace</span><a href="https://ui.perfetto.dev/" target="_blank" style="font-size:12px;color:#2563eb;text-decoration:none">打开 Perfetto UI ↗</a></h2><div id="trace-list" class="empty">暂无录制文件（在手机点右上角「...」→「性能录制」停止后自动出现在这里）</div></div></div><script>async function refresh(){try{const r=await fetch('/__tiny_dev/traces');const d=await r.json();const el=document.getElementById('trace-list');if(!d.files||!d.files.length){el.className='empty';el.textContent='暂无录制文件（在手机点右上角「...」→「性能录制」停止后自动出现在这里）';return;}el.className='';el.innerHTML='<ul>'+d.files.map(f=>'<li><a href="'+f.url+'" download><span>'+f.name+'</span><span style="color:#666">'+(f.size/1024).toFixed(1)+' KB ↓</span></a></li>').join('')+'</ul>';}catch{}}refresh();setInterval(refresh,2000);</script></body></html>`
        sendText(response, 200, html, 'text/html; charset=utf-8', request.method === 'HEAD')
        return
      }
      if (url.pathname === '/json/version') {
        sendText(
          response,
          200,
          JSON.stringify(cdpAdapter.versionJson(), null, 2),
          'application/json; charset=utf-8',
          request.method === 'HEAD',
        )
        return
      }
      if (url.pathname === '/json/list' || url.pathname === '/json') {
        sendText(
          response,
          200,
          JSON.stringify(cdpAdapter.listJson(), null, 2),
          'application/json; charset=utf-8',
          request.method === 'HEAD',
        )
        return
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        if (url.searchParams.get('single') !== '1' || url.searchParams.get('dev') !== '1') {
          const params = new URLSearchParams(url.search)
          params.set('single', '1')
          params.set('dev', '1')
          response.writeHead(302, {
            Location: `/?${params.toString()}`,
            'Cache-Control': 'no-store',
          })
          response.end()
          return
        }
        await serveFile(
          response,
          path.join(devtoolUiDir, 'index.html'),
          request.method === 'HEAD',
        )
        return
      }
      if (url.pathname === REGISTRY_ROUTE) {
        sendText(
          response,
          200,
          registryJson(),
          'application/json; charset=utf-8',
          request.method === 'HEAD',
        )
        return
      }
      if (url.pathname.startsWith(RUNTIME_ROUTE)) {
        const prefix = `${RUNTIME_ROUTE}apps/${DEVTOOL_APP_ID}/generated/`
        if (!url.pathname.startsWith(prefix)) {
          sendText(response, 404, 'Not found')
          return
        }
        let relative: string
        try {
          relative = decodeURIComponent(url.pathname.slice(prefix.length))
        } catch {
          sendText(response, 400, 'Bad request')
          return
        }
        const target = path.resolve(outputDir, relative)
        if (target !== outputDir && !target.startsWith(`${outputDir}${path.sep}`)) {
          sendText(response, 403, 'Forbidden')
          return
        }
        await serveFile(response, target, request.method === 'HEAD')
        return
      }

      let relative: string
      try {
        relative = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
      } catch {
        sendText(response, 400, 'Bad request')
        return
      }
      const target = path.resolve(devtoolUiDir, relative)
      if (target !== devtoolUiDir && !target.startsWith(`${devtoolUiDir}${path.sep}`)) {
        sendText(response, 403, 'Forbidden')
        return
      }
      await serveFile(response, target, request.method === 'HEAD')
    }

    const server = http.createServer((request, response) => {
      void handleRequest(request, response)
    })
    server.requestTimeout = 0
    activeServer = server

    server.on('upgrade', (request, socket, head) => {
      let pathname = '/'
      try {
        pathname = new URL(request.url ?? '/', 'http://localhost').pathname
      } catch {
        socket.destroy()
        return
      }
      if (pathname === WS_ROUTE) {
        const conn = acceptWebSocket(request, socket, head)
        if (!conn) return
        wsClients.add(conn)
        conn.sendJson({ type: 'errors', diagnostics: latestStatus.diagnostics })
        conn.onMessage((raw) => {
          let msg: Record<string, unknown>
          try {
            msg = JSON.parse(raw) as Record<string, unknown>
          } catch {
            return
          }
          if (msg.type === 'cdpResponse' && typeof msg.id === 'string') {
            const pending = pendingCdpCalls.get(msg.id)
            if (pending) {
              pendingCdpCalls.delete(msg.id)
              if (msg.error) pending.reject(new Error(String(msg.error)))
              else pending.resolve(msg.result)
            }
            return
          }
          if (msg.type === 'traceExport' && msg.trace) {
            const traceFile = path.join(tracesDir, `tiny-trace-${Date.now()}.perfetto.json`)
            void fsPromises
              .mkdir(tracesDir, { recursive: true })
              .then(() => fsPromises.writeFile(traceFile, JSON.stringify(msg.trace, null, 2), 'utf8'))
              .then(() => {
                stdout(`Saved remote Perfetto trace -> ${traceFile}`)
                conn.sendJson({ type: 'traceSaved', file: traceFile })
              })
              .catch(() => undefined)
            return
          }
          if (msg.type === 'diagnostic' && msg.message) {
            stdout(`[device] ${String(msg.message)}`)
          }
        })
        conn.onClose(() => {
          wsClients.delete(conn)
        })
        return
      }
      if (pathname.startsWith(CDP_WS_PREFIX)) {
        const conn = acceptWebSocket(request, socket, head)
        if (!conn) return
        cdpAdapter.attachCdpSocket(conn)
        return
      }
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })

    const address = server.address() as AddressInfo | null
    const actualPort = address?.port ?? port
    const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
    boundOrigin = `http://${displayHost}:${actualPort}`
    boundWsOrigin = `ws://${displayHost}:${actualPort}`
    const url = `${boundOrigin}/`
    const wsUrl = `${boundWsOrigin}${WS_ROUTE}`
    const cdpUrl = `${boundOrigin}/json/list`

    let explorerUrl: string | undefined
    if (options.lan || host === '0.0.0.0') {
      const lanIp = detectLanIpv4() ?? displayHost
      const lanOrigin = `http://${lanIp}:${actualPort}`
      explorerUrl = buildExplorerDeepLink(lanOrigin, DEVTOOL_APP_ID)
      explorerShortUrl = buildExplorerShortLink(lanOrigin, DEVTOOL_APP_ID)
      stdout(`LAN preview:      ${lanOrigin}/`)
      stdout(`QR code page:     ${boundOrigin}/__tiny_dev/qr`)
      stdout(`Tiny Explorer:    ${explorerShortUrl}`)
      stdout(renderTerminalQr(explorerShortUrl))
    }

    const isIgnoredPath = (filename: string): boolean => {
      const relative = path.relative(sourceDir, path.resolve(sourceDir, filename))
      if (!relative) return false
      const segments = relative.split(path.sep)
      if (segments.includes('node_modules') || segments.includes('.git') || segments.includes('.tiny-traces')) return true
      const absolute = path.resolve(sourceDir, relative)
      return absolute === outputDir || absolute.startsWith(`${outputDir}${path.sep}`)
    }

    const rebuild = async (): Promise<void> => {
      if (stopped) return
      if (building) return
      building = true
      const changed = [...pendingChangedFiles]
      pendingChangedFiles.clear()
      try {
        const update = await compiler.handleChange(changed)
        const meta = update.result ? summarizeCompileResult(update.result) : null
        const errors = meta?.errors ?? (update.ok ? [] : [update.reason ?? 'Build failed'])
        latestStatus = { ok: update.ok, diagnostics: errors }
        if (meta) {
          rememberProjectMeta(meta)
          printDiagnostics(meta.diagnostics, meta.errors, stdout, stderr)
        } else if (!update.ok) {
          stderr(errors.join('\n'))
        }
        if (update.ok) {
          stdout(`HMR [${update.kind}] rebuilt in ${update.durationMs}ms`)
          if (update.kind === 'full-reload') {
            broadcast({ type: 'reload', reason: update.reason })
          } else {
            broadcast({
              type: 'hmr',
              update: {
                kind: update.kind,
                ownerPath: update.ownerPath,
                changedFiles: update.changedFiles,
                ...(update.stylePatch ? { stylePatch: update.stylePatch } : {}),
                ...(update.templatesSource ? { templatesSource: update.templatesSource } : {}),
              },
            })
          }
        } else {
          stderr(`Rebuild failed (${update.durationMs}ms)`)
          broadcast({ type: 'errors', diagnostics: errors })
        }
      } finally {
        building = false
        if (pendingChangedFiles.size > 0) {
          rebuildTimer = setTimeout(() => {
            rebuildTimer = undefined
            void rebuild()
          }, 0)
        }
      }
    }
    const scheduleRebuild = (filename?: string): void => {
      if (stopped) return
      if (filename) pendingChangedFiles.add(filename)
      if (rebuildTimer) clearTimeout(rebuildTimer)
      rebuildTimer = setTimeout(() => {
        rebuildTimer = undefined
        void rebuild()
      }, 120)
    }

    watcher = fs.watch(sourceDir, { recursive: true }, (_event, filename) => {
      const name = filename ? String(filename) : undefined
      if (name && isIgnoredPath(name)) return
      scheduleRebuild(name)
    })
    watcher.on('error', (error) => {
      stderr(`Watcher error: ${error instanceof Error ? error.message : String(error)}`)
    })

    return {
      url,
      wsUrl,
      cdpUrl,
      ...(explorerUrl ? { explorerUrl } : {}),
      outputDir,
      stop: async () => {
        if (stopped) return
        stopped = true
        if (rebuildTimer) clearTimeout(rebuildTimer)
        rebuildTimer = undefined
        watcher?.close()
        watcher = undefined
        cdpAdapter.closeAll()
        for (const client of [...wsClients]) client.close()
        wsClients.clear()
        const closed = new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
        server.closeAllConnections?.()
        await closed
        if (ownsOutput) {
          await fsPromises.rm(outputDir, { recursive: true, force: true }).catch(() => undefined)
        }
      },
    }
  } catch (error) {
    watcher?.close()
    if (activeServer?.listening) {
      const closingServer = activeServer
      const closed = new Promise<void>((resolve) => {
        closingServer.close(() => resolve())
      })
      closingServer.closeAllConnections?.()
      await closed
    }
    if (ownsOutput) await fsPromises.rm(outputDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}
