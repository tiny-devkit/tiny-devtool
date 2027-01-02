import React, { useEffect, useState } from 'react'
import type {
  ExternalEditorKind,
  LauncherSnapshot,
  ProjectTemplateKind,
} from '../shared/protocol'

const EDITOR_LABELS: Record<ExternalEditorKind, string> = {
  cursor: 'Cursor',
  code: 'VS Code',
  antigravity: 'Antigravity',
  zed: 'Zed',
  webstorm: 'WebStorm',
}

export default function LauncherApp() {
  const bridge = window.tinyDesktop
  const [tab, setTab] = useState<'recent' | 'create' | 'fixtures' | 'settings'>('recent')
  const [snapshot, setSnapshot] = useState<LauncherSnapshot>({
    recentProjects: [],
    fixtureProjects: [],
    preferredEditor: 'cursor',
    availableEditors: ['cursor', 'code'],
    debuggerVisible: true,
  })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // Create template state
  const [projectName, setProjectName] = useState('my-tiny-app')
  const [parentDir, setParentDir] = useState('')
  const [appId, setAppId] = useState('touristappid')
  const [template, setTemplate] = useState<ProjectTemplateKind>('hybrid')

  useEffect(() => {
    if (!bridge) return
    void bridge.launcher.getState().then((s) => {
      setSnapshot(s)
      if (s.recentProjects.length === 0 && s.fixtureProjects.length > 0) {
        setTab('fixtures')
      }
    })
  }, [bridge])

  const handleImport = async () => {
    if (!bridge || busy) return
    setError('')
    const picked = await bridge.launcher.pickFolder()
    if (!picked) return
    setBusy(true)
    const res = await bridge.launcher.openProject(picked)
    setBusy(false)
    if (!res.ok) setError(res.error || '打开项目失败')
  }

  const handleOpen = async (dir: string) => {
    if (!bridge || busy) return
    setError('')
    setBusy(true)
    const res = await bridge.launcher.openProject(dir)
    setBusy(false)
    if (!res.ok) setError(res.error || '打开项目失败')
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!bridge || busy) return
    if (!parentDir.trim()) {
      setError('请先选择存放目录')
      return
    }
    setError('')
    setBusy(true)
    const res = await bridge.launcher.createTemplate(parentDir, projectName, template, appId)
    setBusy(false)
    if (!res.ok) setError(res.error || '创建项目失败')
  }

  return (
    <div className="td-launcher-win">
      <header className="td-launcher-titlebar">
        <div className="td-launcher-brand">
          <img src="./favicon.svg" alt="Tiny" width={22} height={22} style={{ borderRadius: 5 }} />
          <span>Tiny DevTools</span>
          <span className="td-pill td-pill--muted">Companion IDE</span>
        </div>
        <button type="button" className="td-ide-btn td-ide-btn--primary" onClick={handleImport} disabled={busy}>
          导入项目…
        </button>
      </header>

      <div className="td-launcher-body">
        <aside className="td-launcher-nav">
          <button
            type="button"
            className={tab === 'recent' ? 'td-lnav-item is-active' : 'td-lnav-item'}
            onClick={() => setTab('recent')}
          >
            最近打开
            {snapshot.recentProjects.length > 0 ? (
              <span className="td-lnav-count">{snapshot.recentProjects.length}</span>
            ) : null}
          </button>
          <button
            type="button"
            className={tab === 'create' ? 'td-lnav-item is-active' : 'td-lnav-item'}
            onClick={() => setTab('create')}
          >
            新建小程序
          </button>
          <button
            type="button"
            className={tab === 'fixtures' ? 'td-lnav-item is-active' : 'td-lnav-item'}
            onClick={() => setTab('fixtures')}
          >
            内置示例
            {snapshot.fixtureProjects.length > 0 ? (
              <span className="td-lnav-count">{snapshot.fixtureProjects.length}</span>
            ) : null}
          </button>
          <button
            type="button"
            className={tab === 'settings' ? 'td-lnav-item is-active' : 'td-lnav-item'}
            onClick={() => setTab('settings')}
          >
            外部编辑器
          </button>
        </aside>

        <main className="td-launcher-main">
          {error ? <div className="td-ide-error-banner">{error}</div> : null}

          {tab === 'recent' ? (
            <div className="td-launcher-section">
              <div className="td-launcher-sec-head">
                <h2>最近项目</h2>
                <button type="button" className="td-ide-btn" onClick={() => setTab('create')}>
                  + 新建项目
                </button>
              </div>
              {snapshot.recentProjects.length === 0 ? (
                <div className="td-ide-empty">
                  <p>暂无最近打开的小程序项目</p>
                  <div className="td-ide-row">
                    <button type="button" className="td-ide-btn td-ide-btn--primary" onClick={handleImport}>
                      选择本地小程序目录
                    </button>
                    <button type="button" className="td-ide-btn" onClick={() => setTab('create')}>
                      从模板新建
                    </button>
                  </div>
                </div>
              ) : (
                <div className="td-project-list">
                  {snapshot.recentProjects.map((proj) => (
                    <div key={proj.projectDir} className="td-project-card" onClick={() => handleOpen(proj.projectDir)}>
                      <div className="td-project-card-main">
                        <div className="td-project-card-title">
                          <strong>{proj.name}</strong>
                          {proj.rendererSummary ? (
                            <span className="td-pill td-pill--accent">{proj.rendererSummary}</span>
                          ) : null}
                        </div>
                        <code className="td-project-card-path">{proj.projectDir}</code>
                      </div>
                      <button
                        type="button"
                        className="td-ide-icon-btn"
                        title="从最近列表移除"
                        onClick={async (e) => {
                          e.stopPropagation()
                          if (!bridge) return
                          setSnapshot(await bridge.launcher.removeRecent(proj.projectDir))
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {tab === 'create' ? (
            <form className="td-launcher-section" onSubmit={handleCreate}>
              <h2>从模板新建小程序</h2>
              <div className="td-form-grid">
                <label className="td-form-field">
                  <span>项目名称</span>
                  <input
                    className="td-ide-input"
                    value={projectName}
                    onChange={(e) => setProjectName(e.target.value)}
                    required
                  />
                </label>
                <label className="td-form-field">
                  <span>AppID</span>
                  <input
                    className="td-ide-input"
                    value={appId}
                    onChange={(e) => setAppId(e.target.value)}
                  />
                </label>
              </div>

              <label className="td-form-field">
                <span>存放目录</span>
                <div className="td-ide-row">
                  <input
                    className="td-ide-input"
                    style={{ flex: 1 }}
                    value={parentDir}
                    onChange={(e) => setParentDir(e.target.value)}
                    placeholder="/Users/.../workspace"
                    required
                  />
                  <button
                    type="button"
                    className="td-ide-btn"
                    onClick={async () => {
                      const dir = await bridge?.launcher.pickFolder()
                      if (dir) setParentDir(dir)
                    }}
                  >
                    浏览…
                  </button>
                </div>
              </label>

              <div className="td-form-field">
                <span>渲染架构模板</span>
                <div className="td-template-cards">
                  {([
                    ['hybrid', 'Hybrid 混合渲染 (推荐)', 'WebView 首页 + Skyline 原生页同栈跳转'],
                    ['skyline', 'Skyline 原生渲染', '全 Skyline + glass-easel 高帧率渲染'],
                    ['webview', 'WebView 标准模式', '100% 微信 WebView DOM 兼容基线'],
                  ] as const).map(([key, title, desc]) => (
                    <div
                      key={key}
                      className={template === key ? 'td-tpl-card is-selected' : 'td-tpl-card'}
                      onClick={() => setTemplate(key)}
                    >
                      <strong>{title}</strong>
                      <span>{desc}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="td-ide-row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
                <button type="submit" className="td-ide-btn td-ide-btn--primary" disabled={busy}>
                  创建并打开工作台
                </button>
              </div>
            </form>
          ) : null}

          {tab === 'fixtures' ? (
            <div className="td-launcher-section">
              <h2>内置测试与对齐示例</h2>
              {snapshot.fixtureProjects.length === 0 ? (
                <div className="td-ide-empty">
                  <p>未设置 TINY_TESTS_DIR，可通过“导入项目…”直接选择任意小程序目录。</p>
                </div>
              ) : (
                <div className="td-project-list">
                  {snapshot.fixtureProjects.map((fx) => (
                    <div key={fx.id} className="td-project-card" onClick={() => handleOpen(fx.projectDir)}>
                      <div className="td-project-card-main">
                        <div className="td-project-card-title">
                          <strong>{fx.name}</strong>
                        </div>
                        <span className="td-project-card-desc">{fx.description}</span>
                        <code className="td-project-card-path">{fx.projectDir}</code>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {tab === 'settings' ? (
            <div className="td-launcher-section">
              <h2>工作台默认布局</h2>
              <p className="td-muted-note">
                支持以完整「模拟器 + 调试器」或轻量「仅模拟器」窗口打开项目，进入工作台后也可随时点击顶栏「调试器」或按 ⌘⌥I 切换。
              </p>
              <div className="td-project-list" style={{ marginBottom: 20 }}>
                {([
                  [true, '模拟器 + 调试器', '左侧实时双渲染模拟器 + 右侧 WXML / Console / Sources / Network / AppData 调试器'],
                  [false, '仅模拟器（轻量伴侣模式）', '紧凑窄窗仅显示模拟器，适合与 Cursor / VS Code 并排预览，按需随时展开调试器'],
                ] as const).map(([visible, label, desc]) => {
                  const active = snapshot.debuggerVisible === visible
                  return (
                    <div
                      key={String(visible)}
                      className={active ? 'td-project-card is-selected' : 'td-project-card'}
                      onClick={async () => {
                        if (!bridge) return
                        setSnapshot(await bridge.launcher.setDebuggerVisible(visible))
                      }}
                    >
                      <div className="td-project-card-main">
                        <div className="td-project-card-title">
                          <strong>{label}</strong>
                          {active ? <span className="td-pill td-pill--accent">当前默认</span> : null}
                        </div>
                        <span className="td-project-card-desc">{desc}</span>
                      </div>
                    </div>
                  )
                })}
              </div>

              <h2>Companion IDE 外部编辑器联动</h2>
              <p className="td-muted-note">
                点击顶栏“在编辑器中打开”、编译错误定位或 WXML 组件源码链接时，将自动调用所选编辑器精准跳转到对应文件与行列。
              </p>
              <div className="td-project-list">
                {(['cursor', 'code', 'antigravity', 'zed', 'webstorm'] as ExternalEditorKind[]).map((ed) => {
                  const detected = snapshot.availableEditors.includes(ed)
                  const active = snapshot.preferredEditor === ed
                  return (
                    <div
                      key={ed}
                      className={active ? 'td-project-card is-selected' : 'td-project-card'}
                      onClick={async () => {
                        if (!bridge) return
                        setSnapshot(await bridge.launcher.setPreferredEditor(ed))
                      }}
                    >
                      <div className="td-project-card-main">
                        <div className="td-project-card-title">
                          <strong>{EDITOR_LABELS[ed]}</strong>
                          {detected ? <span className="td-pill td-pill--good">已检测到</span> : null}
                          {active ? <span className="td-pill td-pill--accent">当前默认</span> : null}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
        </main>
      </div>
    </div>
  )
}
