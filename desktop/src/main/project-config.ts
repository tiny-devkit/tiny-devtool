import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  CompileCondition,
  ExternalEditorKind,
  LauncherSnapshot,
  ProjectTemplateKind,
  RecentProjectEntry,
} from '../shared/protocol.js'

export type ParsedMiniProgramConfig = {
  projectDir: string
  sourceDir: string
  appId: string
  projectName: string
  urlCheck: boolean
  compileConditions: CompileCondition[]
}

type PersistedIdeSettings = {
  preferredEditor: ExternalEditorKind
  recentProjects: RecentProjectEntry[]
  debuggerVisible?: boolean
}

const EDITOR_SPECS: Record<ExternalEditorKind, { cli: string; macApps: string[] }> = {
  cursor: { cli: 'cursor', macApps: ['/Applications/Cursor.app'] },
  code: { cli: 'code', macApps: ['/Applications/Visual Studio Code.app'] },
  antigravity: { cli: 'agy', macApps: ['/Applications/Antigravity.app'] },
  zed: { cli: 'zed', macApps: ['/Applications/Zed.app'] },
  webstorm: { cli: 'webstorm', macApps: ['/Applications/WebStorm.app'] },
}

function readJsonSafe(filePath: string): Record<string, any> | null {
  try {
    if (!fs.existsSync(filePath)) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, any>
  } catch {
    return null
  }
}

export function projectHashId(projectDir: string): string {
  return crypto.createHash('sha1').update(path.resolve(projectDir)).digest('hex').slice(0, 12)
}

/**
 * Resolve WeChat-compatible `project.config.json`, `project.private.config.json`,
 * `miniprogramRoot`, and `app.json` from a local project folder.
 */
export function parseMiniProgramProjectConfig(rawDir: string): ParsedMiniProgramConfig {
  const projectDir = path.resolve(rawDir)
  const pubCfg = readJsonSafe(path.join(projectDir, 'project.config.json')) ?? {}
  const privCfg = readJsonSafe(path.join(projectDir, 'project.private.config.json')) ?? {}

  const miniprogramRoot = typeof pubCfg.miniprogramRoot === 'string' && pubCfg.miniprogramRoot.trim()
    ? pubCfg.miniprogramRoot.trim()
    : ''
  const candidateSource = miniprogramRoot ? path.resolve(projectDir, miniprogramRoot) : projectDir
  const sourceDir = fs.existsSync(path.join(candidateSource, 'app.json')) ? candidateSource : projectDir

  const appJson = readJsonSafe(path.join(sourceDir, 'app.json'))
  if (!appJson) {
    throw new Error(`未找到 app.json（目录: ${sourceDir}）`)
  }

  const appId = String(privCfg.appid ?? pubCfg.appid ?? 'touristappid')
  const projectName = String(
    privCfg.projectname
    ?? pubCfg.projectname
    ?? appJson.window?.navigationBarTitleText
    ?? path.basename(projectDir),
  )

  const setting = { ...(pubCfg.setting ?? {}), ...(privCfg.setting ?? {}) }
  const urlCheck = typeof setting.urlCheck === 'boolean' ? setting.urlCheck : false

  const rawList: Array<Record<string, any>> =
    privCfg.condition?.miniprogram?.list
    ?? pubCfg.condition?.miniprogram?.list
    ?? []
  const compileConditions: CompileCondition[] = []
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    const pathName = String(item.pathName ?? '').replace(/^\/+/, '')
    if (!pathName) continue
    compileConditions.push({
      id: String(item.id ?? `cond-${i + 1}`),
      name: String(item.name ?? pathName),
      pathName,
      query: String(item.query ?? ''),
      scene: Number(item.scene ?? 1001) || 1001,
    })
  }

  return {
    projectDir,
    sourceDir,
    appId,
    projectName,
    urlCheck,
    compileConditions,
  }
}

export function saveProjectPrivateConfig(
  projectDir: string,
  patch: { urlCheck?: boolean; compileConditions?: CompileCondition[] },
): void {
  const filePath = path.join(projectDir, 'project.private.config.json')
  const existing = readJsonSafe(filePath) ?? {}
  if (patch.urlCheck !== undefined) {
    existing.setting = { ...(existing.setting ?? {}), urlCheck: patch.urlCheck }
  }
  if (patch.compileConditions !== undefined) {
    existing.condition = {
      ...(existing.condition ?? {}),
      miniprogram: {
        list: patch.compileConditions.map((c, idx) => ({
          id: idx,
          name: c.name,
          pathName: c.pathName,
          query: c.query,
          scene: c.scene,
        })),
      },
    }
  }
  fs.writeFileSync(filePath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8')
}

export function computeDirectorySizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0
  let total = 0
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.tiny-traces') continue
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      total += computeDirectorySizeBytes(full)
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size
      } catch {
        // Ignore transient files.
      }
    }
  }
  return total
}

export function detectAvailableEditors(): ExternalEditorKind[] {
  const found: ExternalEditorKind[] = []
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const [kind, spec] of Object.entries(EDITOR_SPECS) as Array<[ExternalEditorKind, { cli: string; macApps: string[] }]>) {
    const hasCli = pathDirs.some((d) => fs.existsSync(path.join(d, spec.cli)))
    const hasApp = spec.macApps.some((appPath) => fs.existsSync(appPath))
    if (hasCli || hasApp) found.push(kind)
  }
  return found.length > 0 ? found : ['cursor', 'code']
}

export function openInExternalEditor(
  editor: ExternalEditorKind,
  projectDir: string,
  target?: { filePath?: string; line?: number; column?: number },
): { ok: boolean; error?: string } {
  const spec = EDITOR_SPECS[editor] ?? EDITOR_SPECS.cursor
  const resolvedFile = target?.filePath
    ? (path.isAbsolute(target.filePath) ? target.filePath : path.join(projectDir, target.filePath))
    : ''
  const line = Math.max(1, Number(target?.line ?? 1))
  const col = Math.max(1, Number(target?.column ?? 1))

  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const cliBin = pathDirs.map((d) => path.join(d, spec.cli)).find((p) => fs.existsSync(p))

  // Also check macOS app bundle CLI binaries (e.g. Cursor.app/Contents/Resources/app/bin/cursor)
  const appCliCandidates = spec.macApps.map((appPath) =>
    path.join(appPath, 'Contents/Resources/app/bin', spec.cli),
  )
  const bin = cliBin ?? appCliCandidates.find((p) => fs.existsSync(p))

  try {
    if (bin) {
      const args = resolvedFile
        ? (editor === 'zed' ? [`${resolvedFile}:${line}:${col}`] : ['-g', `${resolvedFile}:${line}:${col}`, projectDir])
        : [projectDir]
      const child = spawn(bin, args, { detached: true, stdio: 'ignore' })
      child.unref()
      return { ok: true }
    }
    const macApp = spec.macApps.find((p) => fs.existsSync(p))
    const openArgs = macApp
      ? ['-a', macApp, resolvedFile || projectDir]
      : [resolvedFile || projectDir]
    const child = spawn('open', openArgs, { detached: true, stdio: 'ignore' })
    child.unref()
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function scaffoldMiniProgramTemplate(
  parentDir: string,
  rawName: string,
  template: ProjectTemplateKind,
  appId = 'touristappid',
): string {
  const safeName = rawName.trim() || `tiny-${template}-app`
  const projectDir = path.resolve(parentDir, safeName)
  if (fs.existsSync(projectDir) && fs.readdirSync(projectDir).length > 0) {
    throw new Error(`目标目录已存在且非空: ${projectDir}`)
  }
  fs.mkdirSync(path.join(projectDir, 'pages/index'), { recursive: true })

  const isSkyline = template === 'skyline'
  const isHybrid = template === 'hybrid'
  const pages = isHybrid
    ? ['pages/index/index', 'pages/skyline/index']
    : ['pages/index/index']

  const appJson: Record<string, unknown> = {
    pages,
    window: {
      navigationBarTitleText: safeName,
      navigationBarBackgroundColor: '#ffffff',
      navigationBarTextStyle: 'black',
    },
    style: 'v2',
    componentFramework: 'glass-easel',
    ...(isSkyline
      ? {
          renderer: 'skyline',
          rendererOptions: { skyline: { defaultDisplayBlock: true, defaultContentBox: true } },
          lazyCodeLoading: 'requiredComponents',
        }
      : {
          rendererOptions: { skyline: { defaultDisplayBlock: true, defaultContentBox: true } },
        }),
  }

  fs.writeFileSync(path.join(projectDir, 'app.json'), `${JSON.stringify(appJson, null, 2)}\n`)
  fs.writeFileSync(
    path.join(projectDir, 'project.config.json'),
    `${JSON.stringify({ appid: appId, projectname: safeName, compileType: 'miniprogram', setting: { urlCheck: false } }, null, 2)}\n`,
  )
  fs.writeFileSync(path.join(projectDir, 'app.js'), `App({\n  globalData: { launchedAt: Date.now() }\n})\n`)
  fs.writeFileSync(path.join(projectDir, 'app.wxss'), `page {\n  background-color: #f6f7f9;\n  color: #111827;\n}\n`)

  // Index page
  fs.writeFileSync(
    path.join(projectDir, 'pages/index/index.json'),
    `${JSON.stringify(isSkyline ? { navigationStyle: 'custom', renderer: 'skyline' } : { navigationBarTitleText: safeName }, null, 2)}\n`,
  )
  fs.writeFileSync(
    path.join(projectDir, 'pages/index/index.wxml'),
    `<view class="container">\n  <view class="hero">\n    <text class="title">${safeName}</text>\n    <text class="sub">Renderer: {{renderer}} · Count: {{count}}</text>\n  </view>\n  <button class="btn" bindtap="onIncrement">点击计数 +1</button>${isHybrid ? '\n  <button class="btn btn-sky" bindtap="onOpenSkyline">打开 Skyline 原生渲染页</button>' : ''}\n</view>\n`,
  )
  fs.writeFileSync(
    path.join(projectDir, 'pages/index/index.wxss'),
    `.container { padding: ${isSkyline ? '64px 20px 24px' : '24px 20px'}; display: flex; flex-direction: column; }\n.hero { background: #ffffff; border-radius: 14px; padding: 20px; margin-bottom: 16px; display: flex; flex-direction: column; }\n.title { font-size: 20px; font-weight: 700; color: #111827; margin-bottom: 6px; }\n.sub { font-size: 13px; color: #6b7280; }\n.btn { background: #07c160; color: #ffffff; border-radius: 10px; padding: 12px; margin-bottom: 12px; text-align: center; }\n.btn-sky { background: #2563eb; }\n`,
  )
  fs.writeFileSync(
    path.join(projectDir, 'pages/index/index.js'),
    `Page({\n  data: { count: 0, renderer: '${isSkyline ? 'Skyline' : 'WebView'}' },\n  onIncrement() {\n    this.setData({ count: this.data.count + 1 })\n  },${isHybrid ? `\n  onOpenSkyline() {\n    wx.navigateTo({ url: '/pages/skyline/index' })\n  },` : ''}\n})\n`,
  )

  if (isHybrid) {
    fs.mkdirSync(path.join(projectDir, 'pages/skyline'), { recursive: true })
    fs.writeFileSync(
      path.join(projectDir, 'pages/skyline/index.json'),
      `${JSON.stringify({ renderer: 'skyline', componentFramework: 'glass-easel', navigationBarTitleText: 'Skyline Page' }, null, 2)}\n`,
    )
    fs.writeFileSync(
      path.join(projectDir, 'pages/skyline/index.wxml'),
      `<view class="sky-page">\n  <view class="sky-card">\n    <text class="sky-title">Skyline 原生渲染页面</text>\n    <text class="sky-desc">与 WebView 页面共享同一 HostCore 页面栈与 Service 逻辑树</text>\n  </view>\n  <button class="sky-back" bindtap="onBack">返回上一页 (navigateBack)</button>\n</view>\n`,
    )
    fs.writeFileSync(
      path.join(projectDir, 'pages/skyline/index.wxss'),
      `.sky-page { padding: 20px; display: flex; flex-direction: column; }\n.sky-card { background-color: #07c160; border-radius: 16px; padding: 20px; margin-bottom: 16px; display: flex; flex-direction: column; }\n.sky-title { font-size: 18px; font-weight: 700; color: #ffffff; margin-bottom: 8px; }\n.sky-desc { font-size: 13px; color: #e6fffa; }\n.sky-back { background-color: #1f2937; color: #ffffff; border-radius: 10px; padding: 12px; }\n`,
    )
    fs.writeFileSync(
      path.join(projectDir, 'pages/skyline/index.js'),
      `Page({\n  onBack() {\n    wx.navigateBack({ delta: 1 })\n  }\n})\n`,
    )
  }

  return projectDir
}

export class DesktopIdeSettingsStore {
  private readonly settingsFile: string
  private state: PersistedIdeSettings

  constructor(userDataDir: string) {
    fs.mkdirSync(userDataDir, { recursive: true })
    this.settingsFile = path.join(userDataDir, 'ide-settings.json')
    const raw = readJsonSafe(this.settingsFile)
    const available = detectAvailableEditors()
    this.state = {
      preferredEditor: (raw?.preferredEditor as ExternalEditorKind) ?? available[0] ?? 'cursor',
      recentProjects: Array.isArray(raw?.recentProjects) ? raw.recentProjects : [],
      debuggerVisible: typeof raw?.debuggerVisible === 'boolean' ? raw.debuggerVisible : true,
    }
  }

  getPreferredEditor(): ExternalEditorKind {
    return this.state.preferredEditor
  }

  setPreferredEditor(editor: ExternalEditorKind): void {
    this.state.preferredEditor = editor
    this.save()
  }

  getDebuggerVisible(): boolean {
    return this.state.debuggerVisible !== false
  }

  setDebuggerVisible(visible: boolean): void {
    this.state.debuggerVisible = Boolean(visible)
    this.save()
  }

  recordRecentProject(entry: RecentProjectEntry): void {
    const filtered = this.state.recentProjects.filter(
      (item) => path.resolve(item.projectDir) !== path.resolve(entry.projectDir),
    )
    this.state.recentProjects = [entry, ...filtered].slice(0, 20)
    this.save()
  }

  removeRecentProject(projectDir: string): void {
    this.state.recentProjects = this.state.recentProjects.filter(
      (item) => path.resolve(item.projectDir) !== path.resolve(projectDir),
    )
    this.save()
  }

  getLauncherSnapshot(): LauncherSnapshot {
    const validRecent = this.state.recentProjects.filter((item) => fs.existsSync(item.projectDir))
    return {
      recentProjects: validRecent,
      fixtureProjects: discoverFixtureProjects(),
      preferredEditor: this.state.preferredEditor,
      availableEditors: detectAvailableEditors(),
      debuggerVisible: this.getDebuggerVisible(),
    }
  }

  private save(): void {
    fs.writeFileSync(this.settingsFile, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
  }
}

function discoverFixtureProjects(): LauncherSnapshot['fixtureProjects'] {
  const testsRoot = process.env.TINY_TESTS_DIR ? path.resolve(process.env.TINY_TESTS_DIR) : ''
  if (!testsRoot || !fs.existsSync(testsRoot)) return []
  const items: LauncherSnapshot['fixtureProjects'] = []
  const parityDir = path.join(testsRoot, 'parity-demo')
  if (fs.existsSync(path.join(parityDir, 'app.json'))) {
    items.push({
      id: 'parity-demo',
      name: 'Parity Demo (WebView + Skyline)',
      projectDir: parityDir,
      description: '61-page WebView & Skyline dual-renderer conformance showcase',
    })
  }
  const appsDir = path.join(testsRoot, 'apps')
  if (fs.existsSync(appsDir)) {
    for (const entry of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(appsDir, entry.name)
      if (fs.existsSync(path.join(dir, 'app.json'))) {
        items.push({
          id: entry.name,
          name: entry.name,
          projectDir: dir,
          description: `Built-in test fixture (${entry.name})`,
        })
      }
    }
  }
  return items
}
