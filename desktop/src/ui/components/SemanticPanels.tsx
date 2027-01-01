import React, { useEffect, useState } from 'react'
import type {
  AppDataPanelSnapshot,
  DesktopSessionSnapshot,
  NetworkMockRule,
  NetworkRecord,
  NetworkThrottleProfile,
  SensorSimulationState,
  StoragePanelSnapshot,
  TracePanelSnapshot,
  WxmlBoxRect,
  WxmlInspectNode,
  WxssStyleInspection,
} from '../../shared/protocol'

// --- 1. Unified WXML + WXSS Panel ---

function WxmlTreeNodeView({
  node,
  depth,
  selectedId,
  onSelect,
  onHover,
}: {
  node: WxmlInspectNode
  depth: number
  selectedId: string
  onSelect: (node: WxmlInspectNode) => void
  onHover: (node: WxmlInspectNode | null) => void
}) {
  const [expanded, setExpanded] = useState(depth < 3)
  if (node.tag === '#text') {
    return (
      <div className="td-wxml-line td-wxml-text" style={{ paddingLeft: depth * 14 + 12 }}>
        {node.text}
      </div>
    )
  }
  const hasChildren = node.children.length > 0
  const isSelected = selectedId === node.id

  return (
    <div>
      <div
        className={isSelected ? 'td-wxml-line is-selected' : 'td-wxml-line'}
        style={{ paddingLeft: depth * 14 }}
        onClick={() => onSelect(node)}
        onMouseEnter={() => onHover(node)}
        onMouseLeave={() => onHover(null)}
      >
        <span
          className="td-wxml-arrow"
          onClick={(e) => {
            e.stopPropagation()
            if (hasChildren) setExpanded(!expanded)
          }}
        >
          {hasChildren ? (expanded ? '▾' : '▸') : ' '}
        </span>
        <span className="td-wxml-tag">&lt;{node.tag}</span>
        {node.domId ? (
          <span className="td-wxml-attr">
            {' '}id=<span className="td-wxml-val">"{node.domId}"</span>
          </span>
        ) : null}
        {node.classes.length > 0 ? (
          <span className="td-wxml-attr">
            {' '}class=<span className="td-wxml-val">"{node.classes.join(' ')}"</span>
          </span>
        ) : null}
        {node.componentPath ? (
          <span className="td-pill td-pill--accent" style={{ marginLeft: 6 }}>
            {node.componentPath}
          </span>
        ) : null}
        <span className="td-wxml-tag">&gt;</span>
        {!hasChildren && node.text ? <span className="td-wxml-inline-txt">{node.text}</span> : null}
        {!hasChildren ? <span className="td-wxml-tag">&lt;/{node.tag}&gt;</span> : null}
      </div>
      {hasChildren && expanded ? (
        <div>
          {node.children.map((child, idx) => (
            <WxmlTreeNodeView
              key={`${child.id}-${idx}`}
              node={child}
              depth={depth + 1}
              selectedId={selectedId}
              onSelect={onSelect}
              onHover={onHover}
            />
          ))}
          <div className="td-wxml-line td-wxml-close" style={{ paddingLeft: depth * 14 + 12 }}>
            <span className="td-wxml-tag">&lt;/{node.tag}&gt;</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function WxmlPanel({
  snapshot,
  selectedNodeId,
  onSelectNodeId,
  onHighlightBox,
}: {
  snapshot: DesktopSessionSnapshot
  selectedNodeId: string
  onSelectNodeId: (id: string) => void
  onHighlightBox: (rect: WxmlBoxRect | null, label?: string) => void
}) {
  const bridge = window.tinyDesktop
  const [tree, setTree] = useState<WxmlInspectNode | null>(null)
  const [detail, setDetail] = useState<WxssStyleInspection | null>(null)
  const [inlineDraft, setInlineDraft] = useState('')

  const refreshTree = async () => {
    if (!bridge) return
    const next = await bridge.inspector.getWxmlTree()
    setTree(next)
  }

  useEffect(() => {
    onSelectNodeId('')
    setDetail(null)
    onHighlightBox(null)
    void bridge?.inspector.highlightNode(null)
  }, [snapshot.activePageId])

  useEffect(() => {
    if (snapshot.status === 'running') {
      const t = setTimeout(() => void refreshTree(), 180)
      return () => clearTimeout(t)
    }
    return undefined
  }, [snapshot.activePageId, snapshot.status, snapshot.lastHmr?.timestamp])

  useEffect(() => {
    if (!bridge || !selectedNodeId) {
      setDetail(null)
      return
    }
    void bridge.inspector.inspectNode(selectedNodeId).then((res) => {
      setDetail(res)
      setInlineDraft(res?.inlineStyle ?? '')
    })
  }, [bridge, selectedNodeId])

  const handleHover = async (node: WxmlInspectNode | null) => {
    if (!bridge) return
    if (!node) {
      await bridge.inspector.highlightNode(null)
      onHighlightBox(null)
      return
    }
    const rect = await bridge.inspector.highlightNode(node.id)
    onHighlightBox(rect ?? node.rect ?? null, `<${node.tag}>`)
  }

  const applyInlineStyle = async () => {
    if (!bridge || !selectedNodeId) return
    const updated = await bridge.inspector.setInlineStyle(selectedNodeId, inlineDraft)
    if (updated) {
      setDetail(updated)
      if (updated.rect) onHighlightBox(updated.rect, `<${updated.tag}>`)
    }
  }

  return (
    <div className="td-panel-split">
      <div className="td-panel-left">
        <div className="td-subtoolbar">
          <span>组件树 ({snapshot.activeRenderer === 'skyline' ? 'Skyline Composed' : 'WebView Shadow'})</span>
          <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={refreshTree}>
            刷新树
          </button>
        </div>
        <div className="td-scroll-area td-mono">
          {tree ? (
            <WxmlTreeNodeView
              node={tree}
              depth={0}
              selectedId={selectedNodeId}
              onSelect={(n) => onSelectNodeId(n.id)}
              onHover={handleHover}
            />
          ) : (
            <div className="td-ide-empty-sm">等待页面树就绪…</div>
          )}
        </div>
      </div>

      <div className="td-panel-right">
        <div className="td-subtoolbar">
          <span>WXSS 样式与盒模型 {detail ? `<${detail.tag}> == $0` : ''}</span>
          {detail?.sourceFiles ? (
            <div className="td-ide-row">
              {detail.sourceFiles.wxml ? (
                <button
                  type="button"
                  className="td-ide-btn td-ide-btn--xs"
                  onClick={() => void bridge?.session.openInEditor({ filePath: detail.sourceFiles!.wxml })}
                >
                  .wxml ↗
                </button>
              ) : null}
              {detail.sourceFiles.wxss ? (
                <button
                  type="button"
                  className="td-ide-btn td-ide-btn--xs"
                  onClick={() => void bridge?.session.openInEditor({ filePath: detail.sourceFiles!.wxss })}
                >
                  .wxss ↗
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="td-scroll-area">
          {!detail ? (
            <div className="td-ide-empty-sm">点击左侧节点或使用 ⌖ 拾取页面元素</div>
          ) : (
            <div className="td-style-inspector">
              {detail.rect ? (
                <div className="td-box-badge">
                  盒尺寸: <strong>{Math.round(detail.rect.width)} × {Math.round(detail.rect.height)}</strong>
                  {' '}(x: {Math.round(detail.rect.left)}, y: {Math.round(detail.rect.top)})
                </div>
              ) : null}

              <div className="td-style-group">
                <div className="td-style-title">element.style (实时编辑回车生效)</div>
                <div className="td-ide-row" style={{ marginTop: 6 }}>
                  <input
                    className="td-ide-input td-mono"
                    style={{ flex: 1 }}
                    value={inlineDraft}
                    placeholder="例如: background: #07c160; padding: 16px;"
                    onChange={(e) => setInlineDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void applyInlineStyle()
                    }}
                  />
                  <button type="button" className="td-ide-btn td-ide-btn--xs td-ide-btn--primary" onClick={applyInlineStyle}>
                    应用
                  </button>
                </div>
              </div>

              <div className="td-style-group">
                <div className="td-style-title">Computed WXSS</div>
                <div className="td-kv-table td-mono">
                  {Object.entries(detail.computed).map(([k, v]) => (
                    <div key={k} className="td-kv-row">
                      <span className="td-kv-key">{k}</span>
                      <span className="td-kv-val">{v}</span>
                    </div>
                  ))}
                </div>
              </div>

              {detail.properties && Object.keys(detail.properties).length > 0 ? (
                <div className="td-style-group">
                  <div className="td-style-title">Attributes / Properties</div>
                  <div className="td-kv-table td-mono">
                    {Object.entries(detail.properties).map(([k, v]) => (
                      <div key={k} className="td-kv-row">
                        <span className="td-kv-key">{k}</span>
                        <span className="td-kv-val">{JSON.stringify(v)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// --- 2. AppData Live Inspector & Mutator Panel ---

export function AppDataPanel({ snapshot }: { snapshot: DesktopSessionSnapshot }) {
  const bridge = window.tinyDesktop
  const [appData, setAppData] = useState<AppDataPanelSnapshot | null>(null)
  const [jsonText, setJsonText] = useState('{}')
  const [statusMsg, setStatusMsg] = useState('')

  const load = async () => {
    if (!bridge) return
    const res = await bridge.inspector.getAppData()
    setAppData(res)
    setJsonText(JSON.stringify(res?.data ?? {}, null, 2))
  }

  useEffect(() => {
    if (snapshot.status === 'running') {
      void load()
    }
  }, [snapshot.activePageId, snapshot.status, snapshot.lastHmr?.timestamp])

  const handleApplySetData = async () => {
    if (!bridge) return
    try {
      const parsed = JSON.parse(jsonText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setStatusMsg('JSON 顶层必须是对象')
        return
      }
      const updated = await bridge.inspector.setAppData({ patch: parsed as Record<string, unknown> })
      setAppData(updated)
      setJsonText(JSON.stringify(updated?.data ?? parsed, null, 2))
      setStatusMsg('已调用 Page.setData 实时更新')
    } catch (err) {
      setStatusMsg(`JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return (
    <div className="td-panel-col">
      <div className="td-subtoolbar">
        <span>当前页面 Data: <code>{appData?.path || snapshot.currentPage || '-'}</code></span>
        <div className="td-ide-row">
          {statusMsg ? <span className="td-muted-note">{statusMsg}</span> : null}
          <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={load}>
            刷新快照
          </button>
          <button type="button" className="td-ide-btn td-ide-btn--xs td-ide-btn--primary" onClick={handleApplySetData}>
            应用 setData
          </button>
        </div>
      </div>
      <textarea
        className="td-json-editor td-mono"
        value={jsonText}
        onChange={(e) => setJsonText(e.target.value)}
        spellCheck={false}
      />
    </div>
  )
}

// --- 3. Network Proxy, Throttling & Mock Panel ---

export function NetworkPanel({ snapshot }: { snapshot: DesktopSessionSnapshot }) {
  const bridge = window.tinyDesktop
  const [records, setRecords] = useState<NetworkRecord[]>([])
  const [mocks, setMocks] = useState<NetworkMockRule[]>([])
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<NetworkRecord | null>(null)
  const [showMocks, setShowMocks] = useState(false)
  const [mockPattern, setMockPattern] = useState('/api/')
  const [mockBody, setMockBody] = useState('{"ok":true,"mock":true}')

  useEffect(() => {
    if (!bridge) return
    void bridge.inspector.getNetwork().then((s) => {
      setRecords(s.records)
      setMocks(s.mocks)
    })
    return bridge.inspector.onNetworkUpdate((next) => setRecords(next))
  }, [bridge])

  const filtered = records.filter((r) => !filter || r.url.toLowerCase().includes(filter.toLowerCase()))

  return (
    <div className="td-panel-col">
      <div className="td-subtoolbar">
        <div className="td-ide-row">
          <button
            type="button"
            className="td-ide-btn td-ide-btn--xs"
            onClick={() => {
              void bridge?.inspector.clearNetwork()
              setSelected(null)
            }}
          >
            清空
          </button>
          <input
            className="td-ide-input td-ide-input--xs"
            placeholder="过滤 URL…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <select
            className="td-ide-select td-ide-select--xs"
            value={snapshot.networkThrottle}
            onChange={(e) => void bridge?.inspector.setNetworkThrottle(e.target.value as NetworkThrottleProfile)}
          >
            <option value="online">无网速限制 (Online)</option>
            <option value="4g">4G (90ms RTT)</option>
            <option value="3g">3G 弱网 (320ms RTT)</option>
            <option value="offline">断网 (Offline)</option>
          </select>
          <label className="td-ide-checkbox">
            <input
              type="checkbox"
              checked={!snapshot.urlCheck}
              onChange={(e) => void bridge?.session.setUrlCheck(!e.target.checked)}
            />
            不校验合法域名
          </label>
        </div>
        <button
          type="button"
          className={showMocks ? 'td-ide-btn td-ide-btn--xs td-ide-btn--primary' : 'td-ide-btn td-ide-btn--xs'}
          onClick={() => setShowMocks(!showMocks)}
        >
          Mock 规则 ({mocks.length})
        </button>
      </div>

      {showMocks ? (
        <div className="td-mock-drawer">
          <div className="td-ide-row">
            <input
              className="td-ide-input td-ide-input--xs"
              value={mockPattern}
              onChange={(e) => setMockPattern(e.target.value)}
              placeholder="URL 匹配子串 (如 /api/user)"
            />
            <input
              className="td-ide-input td-ide-input--xs td-mono"
              style={{ flex: 1 }}
              value={mockBody}
              onChange={(e) => setMockBody(e.target.value)}
              placeholder="响应 JSON"
            />
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs td-ide-btn--primary"
              onClick={async () => {
                if (!bridge || !mockPattern.trim()) return
                setMocks(
                  await bridge.inspector.saveNetworkMock({
                    enabled: true,
                    urlPattern: mockPattern.trim(),
                    statusCode: 200,
                    responseBody: mockBody,
                  }),
                )
              }}
            >
              + 添加 Mock
            </button>
          </div>
          {mocks.map((m) => (
            <div key={m.id} className="td-kv-row td-mono" style={{ marginTop: 6 }}>
              <span>{m.urlPattern} → {m.statusCode}</span>
              <button
                type="button"
                className="td-ide-btn td-ide-btn--xs"
                onClick={async () => {
                  if (!bridge) return
                  setMocks(await bridge.inspector.deleteNetworkMock(m.id))
                }}
              >
                删除
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="td-panel-split" style={{ flex: 1 }}>
        <div className="td-panel-left td-scroll-area">
          {filtered.length === 0 ? (
            <div className="td-ide-empty-sm">暂无 wx.request / downloadFile 请求记录</div>
          ) : (
            <table className="td-net-table td-mono">
              <thead>
                <tr>
                  <th>Method</th>
                  <th>Status</th>
                  <th>URL</th>
                  <th>Time</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((rec) => (
                  <tr
                    key={rec.id}
                    className={selected?.id === rec.id ? 'is-selected' : ''}
                    onClick={() => setSelected(rec)}
                  >
                    <td>{rec.method}</td>
                    <td className={rec.status >= 400 || rec.status === 0 ? 'is-err' : 'is-ok'}>
                      {rec.status || 'ERR'}{rec.mocked ? ' (Mock)' : ''}
                    </td>
                    <td className="td-net-url" title={rec.url}>{rec.url}</td>
                    <td>{rec.durationMs}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="td-panel-right td-scroll-area td-mono">
          {!selected ? (
            <div className="td-ide-empty-sm">点击请求查看 Headers 与 Response</div>
          ) : (
            <div className="td-style-inspector">
              <div><strong>{selected.method}</strong> {selected.url}</div>
              {selected.blockedReason ? <div className="td-ide-error-banner">{selected.blockedReason}</div> : null}
              <div className="td-style-title">Response Preview ({selected.sizeBytes} B)</div>
              <pre className="td-code-pre">{selected.responseBody || '(empty)'}</pre>
              <div className="td-style-title">Request Headers</div>
              <pre className="td-code-pre">{JSON.stringify(selected.requestHeaders, null, 2)}</pre>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// --- 4. Storage & wxfile:// Sandbox Panel ---

export function StoragePanel() {
  const bridge = window.tinyDesktop
  const [state, setState] = useState<StoragePanelSnapshot>({
    entries: [],
    currentSizeKb: 0,
    limitSizeKb: 10240,
    files: [],
  })
  const [newKey, setNewKey] = useState('')
  const [newVal, setNewVal] = useState('')

  const refresh = async () => {
    if (!bridge) return
    setState(await bridge.inspector.getStorage())
  }

  useEffect(() => {
    void refresh()
  }, [])

  return (
    <div className="td-panel-split">
      <div className="td-panel-left td-panel-col">
        <div className="td-subtoolbar">
          <span>Storage ({state.currentSizeKb} KB / {state.limitSizeKb} KB)</span>
          <div className="td-ide-row">
            <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={refresh}>刷新</button>
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs"
              onClick={async () => bridge && setState(await bridge.inspector.clearStorage())}
            >
              清空全部
            </button>
          </div>
        </div>
        <div className="td-ide-row" style={{ padding: '6px 10px', borderBottom: '1px solid #1e293b' }}>
          <input
            className="td-ide-input td-ide-input--xs"
            style={{ width: 120 }}
            placeholder="Key"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
          />
          <input
            className="td-ide-input td-ide-input--xs td-mono"
            style={{ flex: 1 }}
            placeholder='Value (JSON 或字符串)'
            value={newVal}
            onChange={(e) => setNewVal(e.target.value)}
          />
          <button
            type="button"
            className="td-ide-btn td-ide-btn--xs td-ide-btn--primary"
            onClick={async () => {
              if (!bridge || !newKey.trim()) return
              setState(await bridge.inspector.setStorageItem(newKey.trim(), newVal))
              setNewKey('')
              setNewVal('')
            }}
          >
            保存
          </button>
        </div>
        <div className="td-scroll-area td-mono">
          {state.entries.length === 0 ? (
            <div className="td-ide-empty-sm">Storage 为空</div>
          ) : (
            <table className="td-net-table">
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Type</th>
                  <th>Value</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {state.entries.map((item) => (
                  <tr key={item.key}>
                    <td>{item.key}</td>
                    <td>{item.dataType}</td>
                    <td className="td-net-url">{item.valuePreview}</td>
                    <td>
                      <button
                        type="button"
                        className="td-ide-btn td-ide-btn--xs"
                        onClick={async () => bridge && setState(await bridge.inspector.removeStorageItem(item.key))}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="td-panel-right td-panel-col">
        <div className="td-subtoolbar">
          <span>虚拟沙箱文件 (wxfile://usr & wxfile://tmp)</span>
        </div>
        <div className="td-scroll-area td-mono">
          {state.files.length === 0 ? (
            <div className="td-ide-empty-sm">暂无写入的 wxfile:// 文件</div>
          ) : (
            state.files.map((f) => (
              <div key={f.virtualPath} className="td-kv-row">
                <span className="td-kv-key">{f.virtualPath}</span>
                <span className="td-kv-val">{(f.sizeBytes / 1024).toFixed(1)} KB</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

// --- 5. HostCore 5-Lane Perfetto Trace Panel ---

export function TracePanel() {
  const bridge = window.tinyDesktop
  const [traceState, setTraceState] = useState<TracePanelSnapshot>({ recording: false, files: [] })

  useEffect(() => {
    void bridge?.inspector.getTraceState().then(setTraceState)
  }, [bridge])

  const toggle = async () => {
    if (!bridge) return
    if (traceState.recording) {
      setTraceState(await bridge.inspector.stopTrace())
    } else {
      setTraceState(await bridge.inspector.startTrace())
    }
  }

  return (
    <div className="td-panel-split">
      <div className="td-panel-left td-panel-col">
        <div className="td-subtoolbar">
          <span>跨线程 Perfetto Trace (Service / HostCore / WebView / Skyline)</span>
          <button
            type="button"
            className={traceState.recording ? 'td-ide-btn td-ide-btn--xs td-ide-btn--danger' : 'td-ide-btn td-ide-btn--xs td-ide-btn--primary'}
            onClick={toggle}
          >
            {traceState.recording ? '■ 停止录制并落盘' : '● 开始录制 Trace'}
          </button>
        </div>
        <div className="td-scroll-area" style={{ padding: 12 }}>
          {traceState.lastSummary ? (
            <div className="td-style-inspector">
              <div className="td-box-badge">
                最近一次录制共采集 <strong>{traceState.lastSummary.totalEvents}</strong> 个跨线程事件
              </div>
              <div className="td-style-title">泳道分布 (Lanes)</div>
              <div className="td-kv-table td-mono">
                {Object.entries(traceState.lastSummary.lanes).map(([lane, count]) => (
                  <div key={lane} className="td-kv-row">
                    <span className="td-kv-key">{lane}</span>
                    <span className="td-kv-val">{count} spans</span>
                  </div>
                ))}
              </div>
              <div className="td-style-title">耗时最高阶段 (Top Spans)</div>
              <div className="td-kv-table td-mono">
                {traceState.lastSummary.topSpans.map((sp, idx) => (
                  <div key={`${sp.name}-${idx}`} className="td-kv-row">
                    <span className="td-kv-key">[{sp.lane}] {sp.name}</span>
                    <span className="td-kv-val">{sp.durMs} ms</span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="td-ide-empty-sm">
              点击“开始录制 Trace”，在模拟器执行页面跳转或交互后点击停止，即可采集五泳道火焰图数据并保存到项目 .tiny-traces/ 目录。
            </div>
          )}
        </div>
      </div>

      <div className="td-panel-right td-panel-col">
        <div className="td-subtoolbar">
          <span>已保存 Trace 文件 (.tiny-traces/)</span>
        </div>
        <div className="td-scroll-area td-mono">
          {traceState.files.length === 0 ? (
            <div className="td-ide-empty-sm">暂无历史录制文件</div>
          ) : (
            traceState.files.map((f) => (
              <div key={f.name} className="td-kv-row" style={{ padding: '6px 10px' }}>
                <span title={f.filePath}>{f.name}</span>
                <span className="td-kv-val">{(f.sizeBytes / 1024).toFixed(1)} KB</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

// --- 6. Sensor, Theme & Device Environment Panel ---

export function SensorPanel() {
  const bridge = window.tinyDesktop
  const [sensor, setSensor] = useState<SensorSimulationState | null>(null)

  useEffect(() => {
    void bridge?.inspector.getSensorState().then(setSensor)
  }, [bridge])

  const patch = async (next: Partial<SensorSimulationState>) => {
    if (!bridge) return
    setSensor(await bridge.inspector.updateSensorState(next))
  }

  if (!sensor) return <div className="td-ide-empty-sm">加载传感器状态…</div>

  return (
    <div className="td-scroll-area" style={{ padding: 14 }}>
      <div className="td-sensor-grid">
        <div className="td-sensor-card">
          <div className="td-style-title">系统主题与网络状态</div>
          <div className="td-ide-row" style={{ marginTop: 8 }}>
            <span>外观主题:</span>
            <button
              type="button"
              className={sensor.theme === 'light' ? 'td-ide-btn td-ide-btn--xs td-ide-btn--primary' : 'td-ide-btn td-ide-btn--xs'}
              onClick={() => void patch({ theme: 'light' })}
            >
              浅色 (Light)
            </button>
            <button
              type="button"
              className={sensor.theme === 'dark' ? 'td-ide-btn td-ide-btn--xs td-ide-btn--primary' : 'td-ide-btn td-ide-btn--xs'}
              onClick={() => void patch({ theme: 'dark' })}
            >
              深色 (Dark)
            </button>
          </div>
          <div className="td-ide-row" style={{ marginTop: 10 }}>
            <span>网络类型:</span>
            <select
              className="td-ide-select td-ide-select--xs"
              value={sensor.networkType}
              onChange={(e) => void patch({ networkType: e.target.value as SensorSimulationState['networkType'] })}
            >
              <option value="wifi">Wi-Fi</option>
              <option value="4g">4G</option>
              <option value="3g">3G</option>
              <option value="2g">2G</option>
              <option value="none">无网络 (none)</option>
            </select>
          </div>
        </div>

        <div className="td-sensor-card">
          <div className="td-style-title">地理位置模拟 (wx.getLocation)</div>
          <div className="td-ide-row" style={{ marginTop: 8 }}>
            <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={() => void patch({ latitude: 31.2304, longitude: 121.4737 })}>
              上海
            </button>
            <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={() => void patch({ latitude: 39.9042, longitude: 116.4074 })}>
              北京
            </button>
            <button type="button" className="td-ide-btn td-ide-btn--xs" onClick={() => void patch({ latitude: 22.5431, longitude: 114.0579 })}>
              深圳
            </button>
          </div>
          <div className="td-sensor-coords">
            <label className="td-sensor-coord-field">
              <span>纬度 (Latitude)</span>
              <input
                className="td-ide-input td-ide-input--xs td-mono"
                type="number"
                step="0.0001"
                value={sensor.latitude}
                onChange={(e) => void patch({ latitude: Number(e.target.value) })}
              />
            </label>
            <label className="td-sensor-coord-field">
              <span>经度 (Longitude)</span>
              <input
                className="td-ide-input td-ide-input--xs td-mono"
                type="number"
                step="0.0001"
                value={sensor.longitude}
                onChange={(e) => void patch({ longitude: Number(e.target.value) })}
              />
            </label>
          </div>
        </div>

        <div className="td-sensor-card">
          <div className="td-style-title">软键盘弹起高度模拟 ({sensor.keyboardHeight}px)</div>
          <input
            type="range"
            min={0}
            max={340}
            step={10}
            value={sensor.keyboardHeight}
            style={{ width: '100%', marginTop: 10 }}
            onChange={(e) => void patch({ keyboardHeight: Number(e.target.value) })}
          />
        </div>
      </div>
    </div>
  )
}
