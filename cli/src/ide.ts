import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

export type IdeEndpointInfo = {
  pid: number
  port: number
  token: string
  startedAt: number
}

export function resolveIdeEndpointFile(): string {
  return process.env.TINY_DESKTOP_AUTOMATION_FILE || path.join(os.homedir(), '.tiny-devtool', 'desktop.json')
}

export function readIdeEndpoint(): IdeEndpointInfo | null {
  const file = resolveIdeEndpointFile()
  try {
    if (!fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as IdeEndpointInfo
    if (!parsed || typeof parsed.port !== 'number' || !parsed.token) return null
    return parsed
  } catch {
    return null
  }
}

export async function callIdeApi<T = Record<string, any>>(
  endpoint: IdeEndpointInfo,
  route: string,
  method: 'GET' | 'POST' = 'GET',
  body?: Record<string, unknown>,
): Promise<T> {
  const resp = await fetch(`http://127.0.0.1:${endpoint.port}${route}`, {
    method,
    headers: {
      'x-tiny-ide-token': endpoint.token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const json = (await resp.json()) as T & { ok?: boolean; error?: string }
  if (!resp.ok || json.ok === false) {
    throw new Error(json.error || `IDE automation request failed (${resp.status})`)
  }
  return json
}

async function tryPingRunningIde(): Promise<IdeEndpointInfo | null> {
  const ep = readIdeEndpoint()
  if (!ep) return null
  try {
    await callIdeApi(ep, '/api/status', 'GET')
    return ep
  } catch {
    return null
  }
}

function tryLaunchDesktopIdeProcess(projectDir?: string): boolean {
  const appBundle = '/Applications/Tiny DevTools.app/Contents/MacOS/Tiny DevTools'
  const args = projectDir ? ['--project', projectDir] : []
  if (fs.existsSync(appBundle)) {
    const child = spawn(appBundle, args, { detached: true, stdio: 'ignore' })
    child.unref()
    return true
  }
  try {
    const req = createRequire(import.meta.url)
    const desktopPkgJson = req.resolve('@tiny-devkit/devtool-desktop/package.json')
    const desktopDir = path.dirname(desktopPkgJson)
    const electronBin = path.join(desktopDir, 'node_modules/.bin/electron')
    const mainEntry = path.join(desktopDir, 'dist/main/index.js')
    if (fs.existsSync(electronBin) && fs.existsSync(mainEntry)) {
      const child = spawn(electronBin, [mainEntry, ...args], {
        cwd: desktopDir,
        detached: true,
        stdio: 'ignore',
      })
      child.unref()
      return true
    }
  } catch {
    // Package not installed in standalone CLI environment.
  }
  return false
}

export async function runIdeOpenCommand(
  projectDir: string,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): Promise<number> {
  const resolved = path.resolve(projectDir)
  if (!fs.existsSync(resolved)) {
    stderr(`Directory does not exist: ${resolved}`)
    return 1
  }
  const running = await tryPingRunningIde()
  if (running) {
    try {
      const res = await callIdeApi<{ sessionId: string }>(running, '/api/open', 'POST', { projectDir: resolved })
      stdout(`Opened ${resolved} in Tiny Desktop DevTools (session ${res.sessionId})`)
      return 0
    } catch (err) {
      stderr(`Failed to open project in running IDE: ${err instanceof Error ? err.message : String(err)}`)
      return 1
    }
  }

  if (tryLaunchDesktopIdeProcess(resolved)) {
    stdout(`Launching Tiny Desktop DevTools for ${resolved}...`)
    return 0
  }
  stderr('Tiny Desktop DevTools is not running and could not be located locally.')
  return 1
}

export async function runIdeSubcommand(
  args: string[],
  cwd: string,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): Promise<number> {
  const [sub = 'status', ...rest] = args
  if (sub === 'open') {
    const dir = rest[0] ? path.resolve(cwd, rest[0]) : cwd
    return runIdeOpenCommand(dir, stdout, stderr)
  }

  const endpoint = await tryPingRunningIde()
  if (!endpoint) {
    stderr('Tiny Desktop DevTools is not running (use `tiny open [project]` to start it).')
    return 1
  }

  let session: string | undefined
  let outPath: string | undefined
  let nodeId: string | undefined
  let setJson: string | undefined
  let delta = 1
  const positional: string[] = []

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (a === '--session' && rest[i + 1]) {
      session = rest[++i]
    } else if (a === '--out' && rest[i + 1]) {
      outPath = path.resolve(cwd, rest[++i]!)
    } else if (a === '--node' && rest[i + 1]) {
      nodeId = rest[++i]
    } else if (a === '--set' && rest[i + 1]) {
      setJson = rest[++i]
    } else if (a === '--delta' && rest[i + 1]) {
      delta = Number(rest[++i]) || 1
    } else {
      positional.push(a)
    }
  }

  try {
    switch (sub) {
      case 'status': {
        const res = await callIdeApi(endpoint, '/api/status', 'GET')
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'snapshot': {
        const q = session ? `?session=${encodeURIComponent(session)}` : ''
        const res = await callIdeApi(endpoint, `/api/snapshot${q}`, 'GET')
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'compile': {
        const res = await callIdeApi(endpoint, '/api/compile', 'POST', { session })
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'reload': {
        const res = await callIdeApi(endpoint, '/api/reload', 'POST', { session })
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'navigate': {
        const url = positional[0]
        if (!url) {
          stderr('Usage: tiny ide navigate <pagePath>')
          return 1
        }
        const res = await callIdeApi(endpoint, '/api/navigate', 'POST', { session, url })
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'back': {
        const res = await callIdeApi(endpoint, '/api/back', 'POST', { session, delta })
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'screenshot': {
        const res = await callIdeApi<{ pngBase64: string; byteLength: number }>(
          endpoint,
          '/api/screenshot',
          'POST',
          { session },
        )
        const targetFile = outPath ?? path.resolve(cwd, `tiny-ide-screenshot-${Date.now()}.png`)
        fs.mkdirSync(path.dirname(targetFile), { recursive: true })
        fs.writeFileSync(targetFile, Buffer.from(res.pngBase64, 'base64'))
        stdout(targetFile)
        return 0
      }
      case 'wxml': {
        const params = new URLSearchParams()
        if (session) params.set('session', session)
        if (nodeId) params.set('nodeId', nodeId)
        const qs = params.toString() ? `?${params.toString()}` : ''
        const res = await callIdeApi(endpoint, `/api/wxml${qs}`, 'GET')
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'appdata': {
        if (setJson) {
          const patch = JSON.parse(setJson) as Record<string, unknown>
          const res = await callIdeApi(endpoint, '/api/appdata', 'POST', { session, nodeId, patch })
          stdout(JSON.stringify(res, null, 2))
        } else {
          const q = session ? `?session=${encodeURIComponent(session)}` : ''
          const res = await callIdeApi(endpoint, `/api/appdata${q}`, 'GET')
          stdout(JSON.stringify(res, null, 2))
        }
        return 0
      }
      case 'console': {
        const q = session ? `?session=${encodeURIComponent(session)}` : ''
        const res = await callIdeApi(endpoint, `/api/console${q}`, 'GET')
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'network': {
        const q = session ? `?session=${encodeURIComponent(session)}` : ''
        const res = await callIdeApi(endpoint, `/api/network${q}`, 'GET')
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'storage': {
        const q = session ? `?session=${encodeURIComponent(session)}` : ''
        const res = await callIdeApi(endpoint, `/api/storage${q}`, 'GET')
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'tap': {
        const x = Number(positional[0] ?? 0)
        const y = Number(positional[1] ?? 0)
        const res = await callIdeApi(endpoint, '/api/tap', 'POST', { session, x, y })
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      case 'input': {
        const text = positional.join(' ')
        const res = await callIdeApi(endpoint, '/api/input', 'POST', { session, text })
        stdout(JSON.stringify(res, null, 2))
        return 0
      }
      default:
        stderr(`Unknown ide subcommand: ${sub}`)
        return 1
    }
  } catch (err) {
    stderr(`IDE command failed: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}
