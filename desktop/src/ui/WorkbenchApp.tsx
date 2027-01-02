import React, { useEffect, useState } from 'react'
import { PREVIEW_DEVICES } from '@tiny-devkit/devtool-simulator'
import type {
  DebuggerDockTab,
  DesktopSessionSnapshot,
  ProjectDetailsSummary,
  WxmlBoxRect,
} from '../shared/protocol'
import DesktopSimulatorPane from './components/DesktopSimulatorPane'
import DebuggerDock from './components/DebuggerDock'

export default function WorkbenchApp() {
  const bridge = window.tinyDesktop
  const [snapshot, setSnapshot] = useState<DesktopSessionSnapshot | null>(null)
  const [activeTab, setActiveTab] = useState<DebuggerDockTab>('wxml')
  const [pickMode, setPickMode] = useState(false)
  const [selectedNodeId, setSelectedNodeId] = useState('')
  const [highlightRect, setHighlightRect] = useState<WxmlBoxRect | null>(null)
  const [highlightLabel, setHighlightLabel] = useState<string | undefined>(undefined)

  // Topbar modals / drawers
  const [activeModal, setActiveModal] = useState<'none' | 'condition' | 'qr' | 'clear' | 'details'>('none')
  const [details, setDetails] = useState<ProjectDetailsSummary | null>(null)

  // New compile condition form
  const [condName, setCondName] = useState('')
  const [condPath, setCondPath] = useState('')
  const [condQuery, setCondQuery] = useState('')
  const [condScene, setCondScene] = useState(1001)

  useEffect(() => {
    if (!bridge) return undefined
    void bridge.session.getSnapshot().then((s) => {
      if (s) setSnapshot(s)
    })
    return bridge.session.onSnapshot((next) => {
      setSnapshot(next)
    })
  }, [bridge])

  const debuggerVisible = snapshot?.debuggerVisible !== false

  useEffect(() => {
    if (!debuggerVisible) {
      setPickMode(false)
      setHighlightRect(null)
    }
  }, [debuggerVisible])

  if (!snapshot) {
    return (
      <div className="td-ide-loading">
        <div className="td-spinner" />
        <span>正在初始化小程序工作台…</span>
      </div>
    )
  }

  const openDetails = async () => {
    if (!bridge) return
    setDetails(await bridge.session.getDetails())
    setActiveModal('details')
  }

  const openQrPreview = async () => {
    if (!bridge) return
    if (!snapshot.lanPreview.active) {
      await bridge.session.toggleLanPreview(true)
    }
    setActiveModal('qr')
  }

  const toggleDebugger = () => {
    void bridge?.session.setDebuggerVisible(!debuggerVisible)
  }

  return (
    <div className={debuggerVisible ? 'td-ide-workbench' : 'td-ide-workbench is-sim-only'}>
      {/* macOS hiddenInset Top Toolbar */}
      <header className="td-ide-topbar">
        <div className="td-ide-topbar-left">
          <img src="./favicon.svg" alt="Tiny" width={20} height={20} style={{ borderRadius: 4, flexShrink: 0 }} />
          <button
            type="button"
            className="td-ide-btn td-ide-btn--xs"
            title="打开项目启动器"
            onClick={() => void bridge?.launcher.showLauncherWindow()}
          >
            {debuggerVisible ? '☰ 项目' : '☰'}
          </button>
          <strong className="td-ide-proj-title">{snapshot.projectName}</strong>
          {debuggerVisible ? (
            <>
              <span className={snapshot.activeRenderer === 'skyline' ? 'td-pill td-pill--skyline' : 'td-pill td-pill--webview'}>
                {snapshot.activeRenderer === 'skyline' ? 'Skyline' : 'WebView'}
              </span>
              {snapshot.lastHmr ? (
                <span className="td-pill td-pill--good" title={snapshot.lastHmr.changedFiles.join(', ')}>
                  HMR [{snapshot.lastHmr.kind}] {snapshot.lastHmr.durationMs}ms
                </span>
              ) : null}
            </>
          ) : null}
        </div>

        {debuggerVisible ? (
          <div className="td-ide-topbar-center">
            <button
              type="button"
              className="td-ide-btn td-ide-btn--primary"
              onClick={() => void bridge?.session.compile()}
            >
              编译
            </button>
            <button
              type="button"
              className="td-ide-btn"
              onClick={() => void bridge?.session.reload()}
            >
              重载
            </button>

            <select
              className="td-ide-select"
              value={snapshot.activeConditionId}
              onChange={(e) => {
                const val = e.target.value
                if (val === '__add__') {
                  setCondPath(snapshot.currentPage || snapshot.pages[0]?.path || 'pages/index/index')
                  setActiveModal('condition')
                } else {
                  void bridge?.session.selectCondition(val)
                }
              }}
            >
              <option value="default">普通编译 (首页)</option>
              {snapshot.compileConditions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.pathName})
                </option>
              ))}
              <option value="__add__">+ 添加自定义编译条件…</option>
            </select>

            <select
              className="td-ide-select"
              value={snapshot.deviceId}
              onChange={(e) => void bridge?.session.selectDevice(e.target.value)}
            >
              {PREVIEW_DEVICES.map((d: { id: string; label: string }) => (
                <option key={d.id} value={d.id}>{d.label}</option>
              ))}
            </select>
            <button
              type="button"
              className="td-ide-btn"
              title="旋转模拟器横竖屏"
              onClick={() => void bridge?.session.rotateDevice()}
            >
              {snapshot.orientation === 'portrait' ? '竖屏' : '横屏'}
            </button>
          </div>
        ) : null}

        <div className="td-ide-topbar-right">
          {debuggerVisible ? (
            <>
              <button
                type="button"
                className="td-ide-btn"
                title={`在 ${snapshot.preferredEditor} 中打开项目或当前页面`}
                onClick={() => void bridge?.session.openInEditor()}
              >
                编辑器打开 ↗
              </button>
              <button type="button" className="td-ide-btn" onClick={openQrPreview}>
                真机预览
              </button>
              <button
                type="button"
                className="td-ide-btn"
                onClick={() => setActiveModal(activeModal === 'clear' ? 'none' : 'clear')}
              >
                清缓存
              </button>
              <button type="button" className="td-ide-btn" onClick={openDetails}>
                详情
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="td-ide-btn td-ide-btn--xs td-ide-btn--primary"
                onClick={() => void bridge?.session.compile()}
              >
                编译
              </button>
              <button
                type="button"
                className="td-ide-btn td-ide-btn--xs"
                onClick={() => void bridge?.session.reload()}
              >
                重载
              </button>
            </>
          )}
          <button
            type="button"
            className={debuggerVisible ? 'td-ide-btn td-ide-btn--toggle is-active' : 'td-ide-btn td-ide-btn--xs td-ide-btn--toggle'}
            title={debuggerVisible ? '隐藏调试器，切换为纯模拟器模式 (⌘⌥I)' : '展开调试器面板 (⌘⌥I)'}
            aria-pressed={debuggerVisible}
            onClick={toggleDebugger}
          >
            <span className="td-toggle-dot" aria-hidden="true" />
            调试器
          </button>
        </div>
      </header>

      {/* Compact secondary control bar when running in Simulator-only mode */}
      {!debuggerVisible ? (
        <div className="td-ide-sim-subbar">
          <div className="td-ide-row">
            <select
              className="td-ide-select td-ide-select--xs"
              value={snapshot.deviceId}
              onChange={(e) => void bridge?.session.selectDevice(e.target.value)}
            >
              {PREVIEW_DEVICES.map((d: { id: string; label: string }) => (
                <option key={d.id} value={d.id}>{d.label}</option>
              ))}
            </select>
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs"
              title="旋转模拟器横竖屏"
              onClick={() => void bridge?.session.rotateDevice()}
            >
              {snapshot.orientation === 'portrait' ? '竖屏' : '横屏'}
            </button>
          </div>
          <div className="td-ide-row">
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs"
              title={`在 ${snapshot.preferredEditor} 中打开项目或当前页面`}
              onClick={() => void bridge?.session.openInEditor()}
            >
              编辑器 ↗
            </button>
            <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={openQrPreview}>
              预览
            </button>
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs"
              onClick={() => setActiveModal(activeModal === 'clear' ? 'none' : 'clear')}
            >
              清缓存
            </button>
            <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={openDetails}>
              详情
            </button>
          </div>
        </div>
      ) : null}

      {/* Main Split Workspace: Left Simulator | Right Dual-Track Debugger (optional) */}
      <div className="td-ide-workspace">
        <DesktopSimulatorPane
          snapshot={snapshot}
          pickMode={debuggerVisible && pickMode}
          highlightRect={debuggerVisible ? highlightRect : null}
          highlightLabel={highlightLabel}
          onHoverInspectRect={(rect, label) => {
            setHighlightRect(rect)
            setHighlightLabel(label)
          }}
          onPickNode={(nodeId) => {
            setPickMode(false)
            setActiveTab('wxml')
            setSelectedNodeId(nodeId)
          }}
        />

        {debuggerVisible ? (
          <DebuggerDock
            snapshot={snapshot}
            activeTab={activeTab}
            onTabChange={(t) => {
              setActiveTab(t)
              if (t !== 'wxml') setHighlightRect(null)
            }}
            pickMode={pickMode}
            onTogglePickMode={() => {
              const next = !pickMode
              setPickMode(next)
              if (next) setActiveTab('wxml')
              else setHighlightRect(null)
            }}
            selectedNodeId={selectedNodeId}
            onSelectNodeId={setSelectedNodeId}
            onHighlightBox={(rect, label) => {
              setHighlightRect(rect)
              setHighlightLabel(label)
            }}
            overlayOccludingNative={activeModal !== 'none'}
          />
        ) : null}
      </div>

      {/* Topbar Modals / Drawers */}
      {activeModal !== 'none' ? (
        <div className="td-ide-modal-backdrop" onClick={() => setActiveModal('none')}>
          <div className="td-ide-modal" onClick={(e) => e.stopPropagation()}>
            {activeModal === 'condition' ? (
              <div>
                <h3>自定义编译条件</h3>
                <div className="td-form-field">
                  <span>模式名称</span>
                  <input className="td-ide-input" value={condName} onChange={(e) => setCondName(e.target.value)} placeholder="例如: 商品详情页调优" />
                </div>
                <div className="td-form-field">
                  <span>启动页面</span>
                  <select className="td-ide-select" value={condPath} onChange={(e) => setCondPath(e.target.value)}>
                    {(details?.pageInventory ?? snapshot.pages).map((p) => (
                      <option key={p.path} value={p.path}>{p.path}</option>
                    ))}
                  </select>
                </div>
                <div className="td-form-field">
                  <span>启动参数 (Query)</span>
                  <input className="td-ide-input td-mono" value={condQuery} onChange={(e) => setCondQuery(e.target.value)} placeholder="id=42&from=share" />
                </div>
                <div className="td-form-field">
                  <span>进入场景值 (Scene)</span>
                  <select className="td-ide-select" value={condScene} onChange={(e) => setCondScene(Number(e.target.value))}>
                    <option value={1001}>1001 · 发现栏小程序主入口</option>
                    <option value={1007}>1007 · 单人聊天会话中的小程序消息卡片</option>
                    <option value={1011}>1011 · 扫描二维码</option>
                    <option value={1047}>1047 · 扫描小程序码</option>
                  </select>
                </div>
                <div className="td-ide-row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
                  <button type="button" className="td-ide-btn" onClick={() => setActiveModal('none')}>取消</button>
                  <button
                    type="button"
                    className="td-ide-btn td-ide-btn--primary"
                    onClick={async () => {
                      await bridge?.session.saveCondition({
                        name: condName || condPath,
                        pathName: condPath,
                        query: condQuery,
                        scene: condScene,
                      })
                      setActiveModal('none')
                    }}
                  >
                    保存并编译
                  </button>
                </div>
              </div>
            ) : null}

            {activeModal === 'qr' ? (
              <div style={{ textAlign: 'center' }}>
                <h3>Tiny Explorer 真机扫码预览</h3>
                <p className="td-muted-note">使用 iOS 或 Android Tiny Explorer 扫描下方二维码实时连接局域网热更新</p>
                {snapshot.lanPreview.qrSvg ? (
                  <div
                    className="td-qr-box"
                    dangerouslySetInnerHTML={{ __html: snapshot.lanPreview.qrSvg }}
                  />
                ) : null}
                <code className="td-project-card-path" style={{ display: 'block', marginTop: 10 }}>
                  {snapshot.lanPreview.explorerUrl || '正在启动局域网服务…'}
                </code>
                <div className="td-ide-row" style={{ marginTop: 16, justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="td-ide-btn td-ide-btn--danger"
                    onClick={async () => {
                      await bridge?.session.toggleLanPreview(false)
                      setActiveModal('none')
                    }}
                  >
                    关闭局域网服务
                  </button>
                  <button type="button" className="td-ide-btn" onClick={() => setActiveModal('none')}>
                    完成
                  </button>
                </div>
              </div>
            ) : null}

            {activeModal === 'clear' ? (
              <div>
                <h3>清除项目缓存</h3>
                <div className="td-project-list">
                  {([
                    ['storage', '清除数据缓存 (Storage)', '清空当前项目持久化的 wx.*Storage 数据'],
                    ['files', '清除文件缓存 (wxfile://)', '清空 wxfile://usr 与 wxfile://tmp 沙箱目录'],
                    ['compile', '清除编译与浏览器缓存', '清空 Chromium 分区缓存并重新全量编译'],
                    ['all', '全部清除并重启运行时', '清空 Storage、虚拟文件与编译缓存'],
                  ] as const).map(([scope, label, desc]) => (
                    <div
                      key={scope}
                      className="td-project-card"
                      onClick={async () => {
                        await bridge?.session.clearCache(scope)
                        setActiveModal('none')
                      }}
                    >
                      <div className="td-project-card-main">
                        <strong>{label}</strong>
                        <span className="td-project-card-desc">{desc}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {activeModal === 'details' && details ? (
              <div>
                <h3>项目详情 — {details.projectName}</h3>
                <div className="td-kv-table td-mono" style={{ marginBottom: 12 }}>
                  <div className="td-kv-row"><span className="td-kv-key">AppID</span><span className="td-kv-val">{details.appId}</span></div>
                  <div className="td-kv-row"><span className="td-kv-key">项目目录</span><span className="td-kv-val">{details.projectDir}</span></div>
                  <div className="td-kv-row"><span className="td-kv-key">主包产物大小</span><span className="td-kv-val">{(details.mainPackageBytes / 1024).toFixed(1)} KB / 2048 KB</span></div>
                  <div className="td-kv-row"><span className="td-kv-key">页面统计</span><span className="td-kv-val">共 {details.totalPages} 页 (WebView: {details.webviewPages}, Skyline: {details.skylinePages})</span></div>
                </div>
                <label className="td-ide-checkbox" style={{ marginBottom: 12 }}>
                  <input
                    type="checkbox"
                    checked={!details.urlCheck}
                    onChange={async (e) => {
                      const next = !e.target.checked
                      await bridge?.session.setUrlCheck(next)
                      setDetails({ ...details, urlCheck: next })
                    }}
                  />
                  不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书
                </label>
                <div className="td-style-title">页面渲染器清单 (点击直接跳转)</div>
                <div className="td-scroll-area td-mono" style={{ maxHeight: 200, marginTop: 6 }}>
                  {details.pageInventory.map((p) => (
                    <div
                      key={p.path}
                      className="td-kv-row"
                      style={{ cursor: 'pointer', padding: '4px 6px' }}
                      onClick={() => {
                        void bridge?.session.navigate(`/${p.path}`)
                        setActiveModal('none')
                      }}
                    >
                      <span>{p.path}</span>
                      <span className={p.renderer === 'skyline' ? 'td-pill td-pill--skyline' : 'td-pill td-pill--webview'}>
                        {p.renderer}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
