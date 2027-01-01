import fs from 'node:fs/promises'
import path from 'node:path'

export interface ProtocolSessionResolver {
  resolveSessionRequest(
    sessionId: string,
    pathname: string,
    searchParams: URLSearchParams,
  ): Promise<{ body: Uint8Array | string; contentType: string; status?: number } | null>
}

export const TINYAPP_SCHEME = 'tinyapp'

export const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wxss': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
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

export function mimeTypeFor(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

export async function readSafeFileResponse(
  rootDir: string,
  relPath: string,
): Promise<{ body: Uint8Array; contentType: string } | null> {
  const cleanRel = relPath.replace(/^\/+/, '')
  const resolved = path.resolve(rootDir, cleanRel)
  if (resolved !== rootDir && !resolved.startsWith(`${rootDir}${path.sep}`)) {
    return null
  }
  try {
    const bytes = await fs.readFile(resolved)
    return {
      body: new Uint8Array(bytes),
      contentType: mimeTypeFor(resolved),
    }
  } catch {
    return null
  }
}

/**
 * Registers the privileged `tinyapp://<sessionId>/...` protocol in Electron so
 * every opened project runs with full origin isolation, SourceMaps, and zero
 * HTTP port bindings (ADR-0039).
 */
export function registerTinyAppPrivilegedScheme(protocolApi: {
  registerSchemesAsPrivileged(
    schemes: Array<{
      scheme: string
      privileges: Record<string, boolean>
    }>,
  ): void
}): void {
  protocolApi.registerSchemesAsPrivileged([
    {
      scheme: TINYAPP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ])
}

export function installTinyAppProtocolHandler(
  protocolApi: {
    handle(scheme: string, handler: (request: Request) => Promise<Response>): void
  },
  resolver: ProtocolSessionResolver,
): void {
  protocolApi.handle(TINYAPP_SCHEME, async (request: Request): Promise<Response> => {
    let parsed: URL
    try {
      parsed = new URL(request.url)
    } catch {
      return new Response('Bad URL', { status: 400 })
    }
    const sessionId = parsed.hostname
    const hit = await resolver.resolveSessionRequest(sessionId, decodeURIComponent(parsed.pathname), parsed.searchParams)
    if (!hit) {
      return new Response(`Not found: ${request.url}`, { status: 404 })
    }
    return new Response(hit.body as BodyInit, {
      status: hit.status ?? 200,
      headers: {
        'Content-Type': hit.contentType,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    })
  })
}
