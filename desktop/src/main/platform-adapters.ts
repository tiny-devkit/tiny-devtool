import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  NetworkMockRule,
  NetworkRecord,
  NetworkThrottleProfile,
  SensorSimulationState,
  StorageEntrySummary,
  StoragePanelSnapshot,
  VirtualFileEntry,
} from '../shared/protocol.js'

const STORAGE_LIMIT_KB = 10 * 1024

/**
 * Per-project persistent `wx.*Storage` store backed by `<projectDataDir>/storage.json`.
 */
export class ProjectStorageStore {
  private readonly filePath: string
  private data: Record<string, unknown> = {}

  constructor(projectDataDir: string) {
    fs.mkdirSync(projectDataDir, { recursive: true })
    this.filePath = path.join(projectDataDir, 'storage.json')
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.data = parsed as Record<string, unknown>
        }
      }
    } catch {
      this.data = {}
    }
  }

  get(key: string): { value: unknown; data: unknown } {
    const val = Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : undefined
    return { value: val, data: val }
  }

  set(key: string, value: unknown): Record<string, never> {
    this.data[key] = value
    this.flush()
    return {}
  }

  remove(key: string): Record<string, never> {
    delete this.data[key]
    this.flush()
    return {}
  }

  clear(): Record<string, never> {
    this.data = {}
    this.flush()
    return {}
  }

  batchGet(keys: string[]): { dataList: unknown[] } {
    return { dataList: keys.map((k) => this.data[k]) }
  }

  batchSet(kvList: Array<{ key: string; value: unknown }>): Record<string, never> {
    for (const item of kvList) {
      if (item && typeof item.key === 'string') {
        this.data[item.key] = item.value
      }
    }
    this.flush()
    return {}
  }

  info(): { keys: string[]; currentSize: number; limitSize: number } {
    const keys = Object.keys(this.data)
    const rawBytes = Buffer.byteLength(JSON.stringify(this.data), 'utf8')
    return {
      keys,
      currentSize: Math.max(keys.length > 0 ? 1 : 0, Math.ceil(rawBytes / 1024)),
      limitSize: STORAGE_LIMIT_KB,
    }
  }

  getPanelSnapshot(files: VirtualFileEntry[]): StoragePanelSnapshot {
    const entries: StorageEntrySummary[] = Object.entries(this.data).map(([key, value]) => {
      const json = JSON.stringify(value) ?? 'undefined'
      return {
        key,
        data: value,
        valuePreview: json.length > 160 ? `${json.slice(0, 157)}...` : json,
        dataType: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
        sizeBytes: Buffer.byteLength(key, 'utf8') + Buffer.byteLength(json, 'utf8'),
      }
    })
    const info = this.info()
    return {
      entries,
      currentSizeKb: info.currentSize,
      limitSizeKb: info.limitSize,
      files,
    }
  }

  private flush(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8')
    } catch {
      // Ignore write races.
    }
  }
}

/**
 * Sandboxed `wxfile://usr` and `wxfile://tmp` virtual file system for a project.
 */
export class ProjectVirtualFs {
  readonly usrDir: string
  readonly tmpDir: string

  constructor(projectDataDir: string, private readonly packageSourceDir: string) {
    this.usrDir = path.join(projectDataDir, 'wxfile/usr')
    this.tmpDir = path.join(projectDataDir, 'wxfile/tmp')
    fs.mkdirSync(this.usrDir, { recursive: true })
    fs.mkdirSync(this.tmpDir, { recursive: true })
  }

  resolveVirtualPath(wxPath: string, allowWrite: boolean): string {
    const raw = String(wxPath ?? '').trim()
    if (raw.startsWith('wxfile://usr')) {
      const rel = raw.slice('wxfile://usr'.length).replace(/^\/+/, '')
      const full = path.resolve(this.usrDir, rel)
      if (full !== this.usrDir && !full.startsWith(`${this.usrDir}${path.sep}`)) {
        throw new Error(`permission denied: ${wxPath}`)
      }
      return full
    }
    if (raw.startsWith('wxfile://tmp')) {
      const rel = raw.slice('wxfile://tmp'.length).replace(/^\/+/, '')
      const full = path.resolve(this.tmpDir, rel)
      if (full !== this.tmpDir && !full.startsWith(`${this.tmpDir}${path.sep}`)) {
        throw new Error(`permission denied: ${wxPath}`)
      }
      return full
    }
    if (allowWrite) {
      throw new Error(`permission denied, write restricted to wxfile://usr or wxfile://tmp: ${wxPath}`)
    }
    const rel = raw.replace(/^\/+/, '')
    const full = path.resolve(this.packageSourceDir, rel)
    if (full !== this.packageSourceDir && !full.startsWith(`${this.packageSourceDir}${path.sep}`)) {
      throw new Error(`permission denied: ${wxPath}`)
    }
    return full
  }

  writeTempFile(ext: string, data: Uint8Array): string {
    const cleanExt = ext.startsWith('.') ? ext : `.${ext || 'bin'}`
    const name = `tmp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${cleanExt}`
    fs.writeFileSync(path.join(this.tmpDir, name), data)
    return `wxfile://tmp/${name}`
  }

  importTempFileFromHost(hostPath: string): { tempFilePath: string; size: number } {
    const bytes = fs.readFileSync(hostPath)
    const ext = path.extname(hostPath) || '.bin'
    const tempFilePath = this.writeTempFile(ext, bytes)
    return { tempFilePath, size: bytes.byteLength }
  }

  clearAll(): void {
    fs.rmSync(this.usrDir, { recursive: true, force: true })
    fs.rmSync(this.tmpDir, { recursive: true, force: true })
    fs.mkdirSync(this.usrDir, { recursive: true })
    fs.mkdirSync(this.tmpDir, { recursive: true })
  }

  listSandboxFiles(): VirtualFileEntry[] {
    const entries: VirtualFileEntry[] = []
    const walk = (baseDir: string, prefix: string): void => {
      if (!fs.existsSync(baseDir)) return
      for (const item of fs.readdirSync(baseDir, { withFileTypes: true })) {
        const full = path.join(baseDir, item.name)
        const vpath = `${prefix}/${item.name}`
        if (item.isDirectory()) {
          walk(full, vpath)
        } else if (item.isFile()) {
          try {
            const st = fs.statSync(full)
            entries.push({ virtualPath: vpath, sizeBytes: st.size, mtimeMs: st.mtimeMs })
          } catch {
            // Skip deleted file.
          }
        }
      }
    }
    walk(this.usrDir, 'wxfile://usr')
    walk(this.tmpDir, 'wxfile://tmp')
    return entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  }

  handleFsCallSync(method: string, params: Record<string, any>): Record<string, unknown> {
    const filePath = String(params.filePath ?? params.dirPath ?? params.path ?? '')
    switch (method) {
      case 'fs.access': {
        const target = this.resolveVirtualPath(filePath, false)
        if (!fs.existsSync(target)) throw new Error(`no such file or directory, access '${filePath}'`)
        return {}
      }
      case 'fs.readFile': {
        const target = this.resolveVirtualPath(filePath, false)
        const buf = fs.readFileSync(target)
        const encoding = params.encoding ? String(params.encoding).toLowerCase() : ''
        if (!encoding || encoding === 'binary') {
          return { dataBase64: buf.toString('base64') }
        }
        return { data: buf.toString(encoding === 'utf-8' ? 'utf8' : (encoding as BufferEncoding)) }
      }
      case 'fs.writeFile':
      case 'fs.appendFile': {
        const target = this.resolveVirtualPath(filePath, true)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        const encoding = String(params.encoding ?? 'utf8').toLowerCase()
        const content = typeof params.dataBase64 === 'string'
          ? Buffer.from(params.dataBase64, 'base64')
          : Buffer.from(String(params.data ?? ''), encoding === 'base64' ? 'base64' : 'utf8')
        if (method === 'fs.appendFile') fs.appendFileSync(target, content)
        else fs.writeFileSync(target, content)
        return {}
      }
      case 'fs.mkdir': {
        const target = this.resolveVirtualPath(filePath, true)
        fs.mkdirSync(target, { recursive: Boolean(params.recursive) })
        return {}
      }
      case 'fs.readdir': {
        const target = this.resolveVirtualPath(filePath, false)
        return { files: fs.readdirSync(target) }
      }
      case 'fs.stat': {
        const target = this.resolveVirtualPath(filePath, false)
        const st = fs.statSync(target)
        return {
          stats: {
            mode: st.mode,
            size: st.size,
            lastAccessedTime: Math.floor(st.atimeMs / 1000),
            lastModifiedTime: Math.floor(st.mtimeMs / 1000),
            isDirectory: st.isDirectory(),
            isFile: st.isFile(),
          },
        }
      }
      case 'fs.unlink': {
        const target = this.resolveVirtualPath(filePath, true)
        fs.unlinkSync(target)
        return {}
      }
      case 'fs.rmdir': {
        const target = this.resolveVirtualPath(filePath, true)
        fs.rmSync(target, { recursive: Boolean(params.recursive), force: false })
        return {}
      }
      case 'fs.copyFile': {
        const src = this.resolveVirtualPath(String(params.srcPath ?? ''), false)
        const dst = this.resolveVirtualPath(String(params.destPath ?? ''), true)
        fs.mkdirSync(path.dirname(dst), { recursive: true })
        fs.copyFileSync(src, dst)
        return {}
      }
      case 'fs.rename': {
        const oldP = this.resolveVirtualPath(String(params.oldPath ?? ''), true)
        const newP = this.resolveVirtualPath(String(params.newPath ?? ''), true)
        fs.mkdirSync(path.dirname(newP), { recursive: true })
        fs.renameSync(oldP, newP)
        return {}
      }
      default:
        throw new Error(`unsupported fs operation: ${method}`)
    }
  }
}

const THROTTLE_LATENCY_MS: Record<NetworkThrottleProfile, number> = {
  online: 0,
  '4g': 90,
  '3g': 320,
  offline: 0,
}

/**
 * Main-process CORS-free `wx.request` / `downloadFile` / `uploadFile` proxy
 * with `urlCheck` enforcement, mock rules, throttling, and `Network` panel capture.
 */
export class ProjectNetworkProxy {
  private readonly records: NetworkRecord[] = []
  private mocks: NetworkMockRule[] = []
  private throttle: NetworkThrottleProfile = 'online'
  private urlCheck: boolean
  private readonly abortedTasks = new Set<string>()

  constructor(
    initialUrlCheck: boolean,
    private readonly virtualFs: ProjectVirtualFs,
    private readonly onUpdate: (records: NetworkRecord[]) => void,
  ) {
    this.urlCheck = initialUrlCheck
  }

  getState(): {
    records: NetworkRecord[]
    mocks: NetworkMockRule[]
    throttle: NetworkThrottleProfile
    urlCheck: boolean
  } {
    return {
      records: [...this.records],
      mocks: [...this.mocks],
      throttle: this.throttle,
      urlCheck: this.urlCheck,
    }
  }

  setUrlCheck(enabled: boolean): void {
    this.urlCheck = enabled
  }

  setThrottle(profile: NetworkThrottleProfile): void {
    this.throttle = profile
  }

  clearRecords(): void {
    this.records.length = 0
    this.onUpdate([])
  }

  saveMock(rule: Omit<NetworkMockRule, 'id'> & { id?: string }): NetworkMockRule[] {
    const id = rule.id ?? `mock-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const normalized: NetworkMockRule = { ...rule, id }
    const idx = this.mocks.findIndex((m) => m.id === id)
    if (idx >= 0) this.mocks[idx] = normalized
    else this.mocks.push(normalized)
    return [...this.mocks]
  }

  deleteMock(ruleId: string): NetworkMockRule[] {
    this.mocks = this.mocks.filter((m) => m.id !== ruleId)
    return [...this.mocks]
  }

  abortTask(taskId: string): void {
    if (taskId) this.abortedTasks.add(taskId)
  }

  async executeRequest(params: Record<string, any>): Promise<Record<string, unknown>> {
    const url = String(params.url ?? '')
    const method = String(params.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    if (params.header && typeof params.header === 'object') {
      for (const [k, v] of Object.entries(params.header as Record<string, unknown>)) {
        headers[k] = String(v)
      }
    }
    const reqBody = params.data === undefined
      ? undefined
      : typeof params.data === 'string'
        ? params.data
        : JSON.stringify(params.data)

    const startedAt = Date.now()
    const id = String(params.taskId ?? `req-${startedAt}-${Math.random().toString(36).slice(2, 7)}`)

    if (this.throttle === 'offline') {
      this.pushRecord({
        id,
        kind: 'request',
        method,
        url,
        status: 0,
        statusText: 'Offline (Throttled)',
        requestHeaders: headers,
        requestBody: reqBody,
        responseHeaders: {},
        startedAt,
        durationMs: 0,
        sizeBytes: 0,
        blockedReason: 'Simulated offline mode',
      })
      throw new Error('request:fail net::ERR_INTERNET_DISCONNECTED')
    }

    if (this.urlCheck && !url.startsWith('https://')) {
      this.pushRecord({
        id,
        kind: 'request',
        method,
        url,
        status: 0,
        statusText: 'Blocked (urlCheck)',
        requestHeaders: headers,
        requestBody: reqBody,
        responseHeaders: {},
        startedAt,
        durationMs: 0,
        sizeBytes: 0,
        blockedReason: '合法域名校验开启：仅允许 HTTPS 请求（可在详情中关闭 urlCheck）',
      })
      throw new Error(`request:fail url not in domain list (${url})`)
    }

    const delayMs = THROTTLE_LATENCY_MS[this.throttle]
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs))
    }
    if (this.abortedTasks.has(id)) {
      this.abortedTasks.delete(id)
      throw new Error('request:fail abort')
    }

    const matchedMock = this.mocks.find(
      (m) => m.enabled && url.includes(m.urlPattern) && (!m.method || m.method.toUpperCase() === method),
    )
    if (matchedMock) {
      const respHeaders = { 'content-type': matchedMock.contentType ?? 'application/json; charset=utf-8' }
      const bodyStr = matchedMock.responseBody
      let parsedData: unknown = bodyStr
      if (params.dataType !== 'text') {
        try {
          parsedData = JSON.parse(bodyStr)
        } catch {
          parsedData = bodyStr
        }
      }
      this.pushRecord({
        id,
        kind: 'request',
        method,
        url,
        status: matchedMock.statusCode,
        statusText: 'OK (Mock)',
        requestHeaders: headers,
        requestBody: reqBody,
        responseHeaders: respHeaders,
        responseBody: bodyStr,
        startedAt,
        durationMs: Date.now() - startedAt,
        sizeBytes: Buffer.byteLength(bodyStr, 'utf8'),
        mocked: true,
      })
      return {
        data: parsedData,
        statusCode: matchedMock.statusCode,
        header: respHeaders,
        cookies: [],
      }
    }

    const resp = await fetch(url, {
      method,
      headers,
      ...(method !== 'GET' && method !== 'HEAD' && reqBody !== undefined ? { body: reqBody } : {}),
    })
    const buf = Buffer.from(await resp.arrayBuffer())
    const respHeaders: Record<string, string> = {}
    resp.headers.forEach((v, k) => {
      respHeaders[k] = v
    })
    const textPreview = buf.toString('utf8')

    this.pushRecord({
      id,
      kind: 'request',
      method,
      url,
      status: resp.status,
      statusText: resp.statusText || 'OK',
      requestHeaders: headers,
      requestBody: reqBody,
      responseHeaders: respHeaders,
      responseBody: textPreview.slice(0, 64_000),
      startedAt,
      durationMs: Date.now() - startedAt,
      sizeBytes: buf.byteLength,
    })

    if (params.responseType === 'arraybuffer') {
      return {
        dataBase64: buf.toString('base64'),
        statusCode: resp.status,
        header: respHeaders,
        cookies: [],
      }
    }
    let data: unknown = textPreview
    if (params.dataType !== 'text') {
      try {
        data = JSON.parse(textPreview)
      } catch {
        data = textPreview
      }
    }
    return {
      data,
      statusCode: resp.status,
      header: respHeaders,
      cookies: [],
    }
  }

  async executeDownload(params: Record<string, any>): Promise<Record<string, unknown>> {
    const url = String(params.url ?? '')
    const startedAt = Date.now()
    const id = String(params.taskId ?? `dl-${startedAt}`)
    if (this.throttle === 'offline') {
      throw new Error('downloadFile:fail net::ERR_INTERNET_DISCONNECTED')
    }
    if (this.urlCheck && !url.startsWith('https://')) {
      throw new Error(`downloadFile:fail url not in domain list (${url})`)
    }
    const resp = await fetch(url)
    const buf = Buffer.from(await resp.arrayBuffer())
    const ext = path.extname(new URL(url).pathname) || '.bin'
    const tempFilePath = params.filePath
      ? (() => {
          const target = this.virtualFs.resolveVirtualPath(String(params.filePath), true)
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, buf)
          return String(params.filePath)
        })()
      : this.virtualFs.writeTempFile(ext, buf)

    const respHeaders: Record<string, string> = {}
    resp.headers.forEach((v, k) => {
      respHeaders[k] = v
    })
    this.pushRecord({
      id,
      kind: 'download',
      method: 'GET',
      url,
      status: resp.status,
      statusText: resp.statusText || 'OK',
      requestHeaders: {},
      responseHeaders: respHeaders,
      responseBody: `[Saved to ${tempFilePath}]`,
      startedAt,
      durationMs: Date.now() - startedAt,
      sizeBytes: buf.byteLength,
    })

    return params.filePath
      ? { filePath: tempFilePath, statusCode: resp.status }
      : { tempFilePath, statusCode: resp.status }
  }

  private pushRecord(record: NetworkRecord): void {
    this.records.push(record)
    if (this.records.length > 300) {
      this.records.splice(0, this.records.length - 300)
    }
    this.onUpdate([...this.records])
  }
}

export function createDefaultSensorState(): SensorSimulationState {
  return {
    latitude: 31.2304,
    longitude: 121.4737,
    accuracy: 15,
    theme: 'light',
    networkType: 'wifi',
    keyboardHeight: 0,
    accelerometer: { x: 0, y: 0, z: -1 },
    compass: { direction: 0, accuracy: 'high' },
  }
}
