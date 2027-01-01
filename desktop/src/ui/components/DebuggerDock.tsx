import React, { useEffect, useRef, useState } from 'react'
import type {
  DebuggerDockTab,
  DesktopSessionSnapshot,
  WxmlBoxRect,
} from '../../shared/protocol'
import {
  AppDataPanel,
  NetworkPanel,
  SensorPanel,
  StoragePanel,
  TracePanel,
  WxmlPanel,
} from './SemanticPanels'

const TABS: Array<{ id: DebuggerDockTab; label: string; native?: 'console' | 'sources' | 'memory' }> = [
  { id: 'wxml', label: 'WXML' },
  { id: 'console', label: 'Console', native: 'console' },
  { id: 'sources', label: 'Sources', native: 'sources' },
  { id: 'network', label: 'Network' },
  { id: 'appdata', label: 'AppData' },
  { id: 'storage', label: 'Storage' },
  { id: 'memory', label: 'Memory', native: 'memory' },
  { id: 'trace', label: 'Trace' },
  { id: 'sensor', label: 'Sensor' },
]

export default function DebuggerDock({
  snapshot,
  activeTab,
  onTabChange,
  pickMode,
  onTogglePickMode,
  selectedNodeId,
  onSelectNodeId,
  onHighlightBox,
  overlayOccludingNative,
}: {
  snapshot: DesktopSessionSnapshot
  activeTab: DebuggerDockTab
  onTabChange: (tab: DebuggerDockTab) => void
  pickMode: boolean
  onTogglePickMode: () => void
  selectedNodeId: string
  onSelectNodeId: (id: string) => void
  onHighlightBox: (rect: WxmlBoxRect | null, label?: string) => void
  overlayOccludingNative: boolean
}) {
  const bridge = window.tinyDesktop
  const nativeSlotRef = useRef<HTMLDivElement | null>(null)
  const [navInput, setNavInput] = useState(snapshot.currentPage || '')

  useEffect(() => {
    if (snapshot.currentPage) setNavInput(snapshot.currentPage)
  }, [snapshot.currentPage])

  // Auto-switch to Sources when V8 hits a breakpoint
  useEffect(() => {
    if (snapshot.debuggerPaused && activeTab !== 'sources') {
      onTabChange('sources')
    }
  }, [snapshot.debuggerPaused])

  const currentTabSpec = TABS.find((t) => t.id === activeTab)
  const nativePanel = currentTabSpec?.native
  const shouldShowNative = Boolean(nativePanel && !snapshot.devtoolsUndocked && !overlayOccludingNative)

  useEffect(() => {
    if (!bridge) return undefined
    const sync = () => {
      const el = nativeSlotRef.current
      if (!el || !shouldShowNative) {
        void bridge.devtools.syncDock({ visible: false, panel: nativePanel })
        return
      }
      const r = el.getBoundingClientRect()
      void bridge.devtools.syncDock({
        visible: true,
        panel: nativePanel,
        bounds: { x: r.x, y: r.y, width: r.width, height: r.height },
      })
    }

    sync()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    if (observer && nativeSlotRef.current) {
      observer.observe(nativeSlotRef.current)
    }
    window.addEventListener('resize', sync)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [bridge, nativePanel, shouldShowNative])

  return (
    <section className="td-ide-dock">
      {/* Quick Page Stack & Route Bar */}
      <div className="td-ide-routebar">
        <div className="td-ide-stack-chips">
          <span className="td-muted-note">页面栈 ({snapshot.pageStack.length}):</span>
          {(() => {
            const pageById = new Map(snapshot.pages.map((p) => [p.pageId, p]))
            const stackPages = snapshot.pageStack
              .map((pid) => pageById.get(pid))
              .filter((p): p is NonNullable<typeof p> => Boolean(p))
            const list = stackPages.length > 0 ? stackPages : snapshot.pages.filter((p) => !p.cached)
            return list.map((p, idx) => (
              <span
                key={p.pageId}
                className={p.visible ? 'td-route-chip is-active' : 'td-route-chip'}
                title={`${p.pageId} · ${p.renderer}`}
              >
                {idx + 1}. {p.path}
                <em className={p.renderer === 'skyline' ? 'is-sky' : 'is-web'}>
                  {p.renderer === 'skyline' ? 'Skyline' : 'Web'}
                </em>
              </span>
            ))
          })()}
        </div>
        <div className="td-ide-row">
          <input
            className="td-ide-input td-ide-input--xs td-mono"
            style={{ width: 200 }}
            value={navInput}
            placeholder="pages/..."
            onChange={(e) => setNavInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && navInput.trim()) {
                void bridge?.session.navigate(navInput.trim())
              }
            }}
          />
          <button
            type="button"
            className="td-ide-btn td-ide-btn--xs"
            onClick={() => navInput.trim() && void bridge?.session.navigate(navInput.trim())}
          >
            跳转
          </button>
          <button
            type="button"
            className="td-ide-btn td-ide-btn--xs"
            disabled={snapshot.pageStack.length <= 1}
            onClick={() => void bridge?.session.back(1)}
          >
            返回
          </button>
        </div>
      </div>

      {/* Unified Dual-Track Debugger Tab Strip */}
      <div className="td-ide-tabbar">
        <div className="td-ide-tabs">
          <button
            type="button"
            className={pickMode ? 'td-ide-pick-btn is-active' : 'td-ide-pick-btn'}
            title="在模拟器画面点选拾取组件 (WebView & Skyline)"
            onClick={onTogglePickMode}
          >
            ⌖
          </button>
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={activeTab === t.id ? 'td-ide-tab is-active' : 'td-ide-tab'}
              onClick={() => onTabChange(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {nativePanel ? (
          <div className="td-ide-row" style={{ paddingRight: 10 }}>
            <select
              className="td-ide-select td-ide-select--xs"
              value={snapshot.devtoolsTarget}
              title="切换 Chromium V8 调试上下文"
              onChange={(e) => void bridge?.devtools.setTarget(e.target.value)}
            >
              {snapshot.availableDevtoolsTargets.map((target) => (
                <option key={target.id} value={target.id}>{target.label}</option>
              ))}
            </select>
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs"
              onClick={() => void bridge?.devtools.setUndocked(!snapshot.devtoolsUndocked)}
            >
              {snapshot.devtoolsUndocked ? '↙ 停靠回面板' : '↗ 独立窗口'}
            </button>
          </div>
        ) : null}
      </div>

      {/* Panel Body */}
      <div className="td-ide-dock-body">
        {nativePanel ? (
          <div ref={nativeSlotRef} className="td-ide-native-slot">
            {snapshot.devtoolsUndocked ? (
              <div className="td-ide-empty">
                <p>Chromium DevTools 已弹出为独立窗口</p>
                <button
                  type="button"
                  className="td-ide-btn td-ide-btn--primary"
                  onClick={() => void bridge?.devtools.setUndocked(false)}
                >
                  停靠回主工作台
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {activeTab === 'wxml' ? (
          <WxmlPanel
            snapshot={snapshot}
            selectedNodeId={selectedNodeId}
            onSelectNodeId={onSelectNodeId}
            onHighlightBox={onHighlightBox}
          />
        ) : null}
        {activeTab === 'appdata' ? <AppDataPanel snapshot={snapshot} /> : null}
        {activeTab === 'network' ? <NetworkPanel snapshot={snapshot} /> : null}
        {activeTab === 'storage' ? <StoragePanel /> : null}
        {activeTab === 'trace' ? <TracePanel /> : null}
        {activeTab === 'sensor' ? <SensorPanel /> : null}
      </div>
    </section>
  )
}
