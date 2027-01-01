import React, { useEffect, useRef, useState } from 'react'
import {
  resolvePreviewDevice,
  SimulatorStage,
  type SimulatorSurfaceLayout,
} from '@tiny-devkit/devtool-simulator'
import type {
  DesktopHostDialogRequest,
  DesktopHostPickerRequest,
  DesktopHostToastNotice,
  DesktopPageEntry,
  DesktopSessionSnapshot,
  WxmlBoxRect,
} from '../../shared/protocol'
import {
  mapClientPointToLogical,
  SkylineWebGLSurface,
} from '../../renderer/skyline-webgl-surface'
import { SkylineCanvasOverlay } from '../../renderer/skyline-canvas-overlay'
import {
  HostAboutSheet,
  HostCapsuleSheet,
  HostDialogOverlay,
  HostPickerSheet,
  HostToastOverlay,
} from './HostOverlays'

interface GuestWebViewElement extends HTMLElement {
  getWebContentsId?: () => number
}

type WebViewTransitionRole = 'none' | 'push-enter' | 'push-leave' | 'pop-enter'

type WebViewTransitionState = {
  id: number
  kind: 'push' | 'pop'
  enteringId: string
  leavingId?: string
}

const WEBVIEW_TRANSITION_MS = 320

function GuestWebViewItem({
  page,
  partition,
  visible,
  transitionRole,
}: {
  page: DesktopPageEntry
  partition: string
  visible: boolean
  transitionRole: WebViewTransitionRole
}) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const registeredRef = useRef(false)

  useEffect(() => {
    const container = hostRef.current
    const bridge = window.tinyDesktop
    if (!container || !bridge || !page.renderUrl) return

    registeredRef.current = false
    const webview = document.createElement('webview') as GuestWebViewElement
    webview.setAttribute('partition', partition)
    webview.setAttribute('src', page.renderUrl)
    webview.dataset.pageId = page.pageId
    webview.style.position = 'absolute'
    webview.style.inset = '0'
    webview.style.width = '100%'
    webview.style.height = '100%'
    webview.style.border = '0'
    webview.style.background = 'transparent'

    const tryRegister = () => {
      if (registeredRef.current) return
      const wcId = typeof webview.getWebContentsId === 'function' ? webview.getWebContentsId() : 0
      if (wcId > 0) {
        registeredRef.current = true
        void bridge.webview.registerGuest(page.pageId, wcId)
      }
    }

    webview.addEventListener('dom-ready', tryRegister)
    container.appendChild(webview)

    return () => {
      webview.removeEventListener('dom-ready', tryRegister)
      webview.remove()
    }
  }, [page.pageId, page.renderUrl, partition])

  const isLeaving = transitionRole === 'push-leave'
  const shown = visible || isLeaving
  const cls = transitionRole === 'none'
    ? 'td-wv-slot'
    : `td-wv-slot td-wv-slot--${transitionRole}`

  return (
    <div
      ref={hostRef}
      data-guest-slot={page.pageId}
      className={cls}
      style={{
        visibility: shown ? 'visible' : 'hidden',
        pointerEvents: visible ? 'auto' : 'none',
        zIndex: visible ? 2 : 1,
      }}
    />
  )
}

export default function DesktopSimulatorPane({
  snapshot,
  pickMode,
  highlightRect,
  highlightLabel,
  onPickNode,
  onHoverInspectRect,
}: {
  snapshot: DesktopSessionSnapshot
  pickMode: boolean
  highlightRect: WxmlBoxRect | null
  highlightLabel?: string
  onPickNode: (nodeId: string) => void
  onHoverInspectRect: (rect: WxmlBoxRect | null, label?: string) => void
}) {
  const bridge = window.tinyDesktop
  const skylineContainerRef = useRef<HTMLDivElement | null>(null)
  const skylineSurfaceRef = useRef<SkylineWebGLSurface | null>(null)
  const skylineCanvasRef = useRef<SkylineCanvasOverlay | null>(null)
  const pickerOverlayRef = useRef<HTMLDivElement | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scaleRef = useRef(1)
  const navTrackRef = useRef<{
    activePageId: string
    renderer: string
    pageStack: string[]
    seq: number
    activeTransition: WebViewTransitionState | null
  }>({
    activePageId: '',
    renderer: 'webview',
    pageStack: [],
    seq: 0,
    activeTransition: null,
  })
  const [, setTransitionTick] = useState(0)
  const [capsuleMenuOpen, setCapsuleMenuOpen] = useState(false)
  const [aboutSheetOpen, setAboutSheetOpen] = useState(false)
  const [pillToast, setPillToast] = useState<string | null>(null)
  const pillToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showPillToast = (msg: string) => {
    if (pillToastTimerRef.current) clearTimeout(pillToastTimerRef.current)
    setPillToast(msg)
    pillToastTimerRef.current = setTimeout(() => {
      pillToastTimerRef.current = null
      setPillToast(null)
    }, 2000)
  }

  // Detect WebView push/pop synchronously on the exact render where `activePageId` changes
  // using canonical `snapshot.pageStack` (not `snapshot.pages`, which also holds cached tabBar
  // pages) so `switchTab` / `redirectTo` / `reLaunch` switch instantaneously like WeChat while
  // `navigateTo` and `navigateBack` animate cleanly on Frame 0 with zero flash.
  {
    const track = navTrackRef.current
    const nextId = snapshot.activePageId
    const nextRenderer = snapshot.activeRenderer
    const nextStack = snapshot.pageStack
    if (nextId !== track.activePageId) {
      const prevId = track.activePageId
      const prevRenderer = track.renderer
      const prevStack = track.pageStack
      track.activePageId = nextId
      track.renderer = nextRenderer
      track.pageStack = [...nextStack]

      let nextTransition: WebViewTransitionState | null = null
      if (nextId && prevId && nextRenderer === 'webview') {
        const prevStackIdx = nextStack.indexOf(prevId)
        const nextStackIdx = nextStack.indexOf(nextId)
        if (prevStackIdx >= 0 && nextStackIdx > prevStackIdx) {
          // `navigateTo`: previous page remains below in `pageStack`, new page pushed on top.
          nextTransition = {
            id: ++track.seq,
            kind: 'push',
            enteringId: nextId,
            ...(prevRenderer === 'webview' ? { leavingId: prevId } : {}),
          }
        } else if (
          prevStackIdx < 0
          && prevStack.length > nextStack.length
          && prevStack.includes(nextId)
          && !snapshot.pages.some((p) => p.pageId === prevId)
        ) {
          // `navigateBack`: previous page was popped and destroyed, revealing an earlier stack page.
          nextTransition = {
            id: ++track.seq,
            kind: 'pop',
            enteringId: nextId,
          }
        }
      }
      track.activeTransition = nextTransition
    } else {
      track.pageStack = [...nextStack]
      if (nextRenderer !== 'webview' && track.activeTransition) {
        track.activeTransition = null
      }
    }
  }
  const wvTransition = navTrackRef.current.activeTransition
  const [activePicker, setActivePicker] = useState<DesktopHostPickerRequest | null>(null)
  const [activeDialog, setActiveDialog] = useState<DesktopHostDialogRequest | null>(null)
  const [activeToast, setActiveToast] = useState<DesktopHostToastNotice | null>(null)

  const device = resolvePreviewDevice(snapshot.deviceId, snapshot.orientation)

  useEffect(() => {
    const container = skylineContainerRef.current
    if (!container || !bridge) return
    const surface = new SkylineWebGLSurface(container, bridge.skyline)
    const canvasOverlay = new SkylineCanvasOverlay(container, bridge.skyline)
    skylineSurfaceRef.current = surface
    skylineCanvasRef.current = canvasOverlay
    return () => {
      canvasOverlay.dispose()
      surface.dispose()
      skylineCanvasRef.current = null
      skylineSurfaceRef.current = null
    }
  }, [bridge])

  useEffect(() => {
    if (!bridge?.hostUi) return undefined
    const offPicker = bridge.hostUi.onPickerShow((req) => setActivePicker(req))
    const offPickerUpd = bridge.hostUi.onPickerUpdate((patch) => {
      setActivePicker((prev) => (prev ? { ...prev, ...patch } : prev))
    })
    const offDialog = bridge.hostUi.onDialogShow((req) => setActiveDialog(req))
    const offToast = bridge.hostUi.onToast((notice) => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current)
        toastTimerRef.current = null
      }
      if (notice.kind === 'hide') {
        setActiveToast(null)
        return
      }
      setActiveToast(notice)
      if (notice.kind === 'toast') {
        toastTimerRef.current = setTimeout(() => {
          toastTimerRef.current = null
          setActiveToast(null)
        }, Math.max(400, Number(notice.duration ?? 1500)))
      }
    })
    return () => {
      offPicker()
      offPickerUpd()
      offDialog()
      offToast()
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    }
  }, [bridge])

  useEffect(() => {
    setActivePicker(null)
    setActiveDialog(null)
    setCapsuleMenuOpen(false)
  }, [snapshot.activePageId])

  useEffect(() => () => {
    if (pillToastTimerRef.current) clearTimeout(pillToastTimerRef.current)
  }, [])

  useEffect(() => {
    const cur = navTrackRef.current.activeTransition
    if (!cur) return undefined
    const transitionId = cur.id
    const timer = setTimeout(() => {
      if (navTrackRef.current.activeTransition?.id === transitionId) {
        navTrackRef.current.activeTransition = null
        setTransitionTick((t) => t + 1)
      }
    }, WEBVIEW_TRANSITION_MS)
    return () => clearTimeout(timer)
  }, [wvTransition?.id])

  useEffect(() => {
    const surface = skylineSurfaceRef.current
    const canvasOverlay = skylineCanvasRef.current
    if (!surface) return
    if (snapshot.skylineShm?.shmPath) {
      surface.setSharedMemoryTarget(
        snapshot.skylineShm.shmPath,
        snapshot.skylineShm.slotCapacityBytes,
      )
    }
    const isSkyVisible = snapshot.activeRenderer === 'skyline' && snapshot.status === 'running'
    surface.setActivePage(snapshot.activePageId)
    surface.setVisible(isSkyVisible)
    canvasOverlay?.setActivePage(snapshot.activePageId)
    canvasOverlay?.setVisible(isSkyVisible)
  }, [
    snapshot.activePageId,
    snapshot.activeRenderer,
    snapshot.skylineShm?.shmPath,
    snapshot.skylineShm?.slotCapacityBytes,
    snapshot.status,
  ])

  const handleSurfaceLayout = (layout: SimulatorSurfaceLayout) => {
    scaleRef.current = layout.scale || 1
    skylineSurfaceRef.current?.setScale(scaleRef.current)
    void bridge?.session.updateViewport(layout)
  }

  const webviewPages = snapshot.pages.filter((p) => p.renderer === 'webview' && p.renderUrl)

  const handlePickerMove = async (e: React.MouseEvent) => {
    if (!pickMode || !bridge || !pickerOverlayRef.current) return
    const rect = pickerOverlayRef.current.getBoundingClientRect()
    const pt = mapClientPointToLogical(e.clientX, e.clientY, rect, scaleRef.current)
    const hit = await bridge.inspector.inspectPoint(pt.x, pt.y)
    if (hit?.rect) {
      onHoverInspectRect(hit.rect, `${hit.tag ? `<${hit.tag}> ` : ''}#${hit.nodeId}`)
    } else {
      onHoverInspectRect(null)
    }
  }

  const handlePickerClick = async (e: React.MouseEvent) => {
    if (!pickMode || !bridge || !pickerOverlayRef.current) return
    e.preventDefault()
    e.stopPropagation()
    const rect = pickerOverlayRef.current.getBoundingClientRect()
    const pt = mapClientPointToLogical(e.clientX, e.clientY, rect, scaleRef.current)
    const hit = await bridge.inspector.inspectPoint(pt.x, pt.y)
    if (hit?.nodeId) {
      onPickNode(hit.nodeId)
    }
  }

  return (
    <div className="td-ide-sim-pane">
      {snapshot.debuggerPaused ? (
        <div className="td-ide-pause-bar">
          <span>⏸ 已在断点处暂停 ({snapshot.debuggerPaused.reason})</span>
          <div className="td-ide-row">
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs td-ide-btn--primary"
              onClick={() => void bridge?.devtools.debuggerResume()}
            >
              ▶ 继续
            </button>
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs"
              onClick={() => void bridge?.devtools.debuggerStepOver()}
            >
              ↷ 单步
            </button>
          </div>
        </div>
      ) : null}

      <SimulatorStage
        launcher={false}
        status={snapshot.status === 'compiling' ? 'connecting' : snapshot.status === 'running' ? 'running' : snapshot.status === 'error' ? 'error' : 'idle'}
        hint={`${snapshot.currentPage || '启动中'} · ${snapshot.activeRenderer === 'skyline' ? 'Skyline 原生渲染' : 'WebView 渲染'}`}
        hostNavigation={!snapshot.navigation.custom}
        navigation={snapshot.navigation}
        tabBar={snapshot.tabBar}
        tabBarAssetBase={snapshot.tabBarAssetBase}
        canGoBack={snapshot.pageStack.length > 1}
        onBack={() => void bridge?.session.back(1)}
        onHome={() => void bridge?.session.reLaunchHome()}
        onTabBarTap={(index: number) => void bridge?.session.switchTab(index)}
        onBackground={() => void bridge?.session.background()}
        onReload={() => void bridge?.session.reload()}
        onMenuClick={() => {
          setAboutSheetOpen(false)
          setCapsuleMenuOpen(true)
        }}
        recording={snapshot.tracing}
        shareEnabled={snapshot.shareMenuVisible}
        refreshing={snapshot.refreshing}
        device={device}
        onStatusBarTap={() => void bridge?.session.tapStatusBar()}
        onSurfaceLayout={handleSurfaceLayout}
        surfaceContent={(
          <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden' }}>
            {webviewPages.map((page) => {
              let role: WebViewTransitionRole = 'none'
              if (wvTransition) {
                if (wvTransition.kind === 'push' && page.pageId === wvTransition.enteringId) {
                  role = 'push-enter'
                } else if (wvTransition.kind === 'push' && page.pageId === wvTransition.leavingId) {
                  role = 'push-leave'
                } else if (wvTransition.kind === 'pop' && page.pageId === wvTransition.enteringId) {
                  role = 'pop-enter'
                }
              }
              return (
                <GuestWebViewItem
                  key={page.pageId}
                  page={page}
                  partition={snapshot.partition}
                  visible={page.visible && snapshot.activeRenderer === 'webview'}
                  transitionRole={role}
                />
              )
            })}

            <div
              ref={skylineContainerRef}
              data-tiny-skyline-slot="true"
              style={{
                position: 'absolute',
                inset: 0,
                zIndex: snapshot.activeRenderer === 'skyline' ? 3 : 0,
                pointerEvents: snapshot.activeRenderer === 'skyline' ? 'auto' : 'none',
              }}
            />

            {/* Unified Top-Level Box-Model Highlight & Element Picker Overlay */}
            <div
              ref={pickerOverlayRef}
              className={pickMode ? 'td-ide-pick-layer is-picking' : 'td-ide-pick-layer'}
              onMouseMove={handlePickerMove}
              onClick={handlePickerClick}
            >
              {highlightRect && highlightRect.width > 0 && highlightRect.height > 0 ? (
                <div
                  className="td-ide-highlight-box"
                  style={{
                    left: highlightRect.left,
                    top: highlightRect.top,
                    width: highlightRect.width,
                    height: highlightRect.height,
                  }}
                >
                  <span className="td-ide-highlight-tag">
                    {highlightLabel ? `${highlightLabel} · ` : ''}
                    {Math.round(highlightRect.width)} × {Math.round(highlightRect.height)}
                  </span>
                </div>
              ) : null}
            </div>
          </div>
        )}
        screenOverlay={(
          <>
            {capsuleMenuOpen ? (
              <HostCapsuleSheet
                appName={snapshot.projectName}
                currentPage={snapshot.currentPage || snapshot.firstPage}
                tracing={snapshot.tracing}
                shareEnabled={snapshot.shareMenuVisible}
                safeBottom={device.orientation === 'portrait' ? Math.min(18, device.homeIndicatorBottom + 8) : 0}
                onClose={() => setCapsuleMenuOpen(false)}
                onOpenAbout={() => {
                  setCapsuleMenuOpen(false)
                  setAboutSheetOpen(true)
                }}
                onReload={() => {
                  setCapsuleMenuOpen(false)
                  void bridge?.session.reload()
                }}
                onGoHome={() => {
                  setCapsuleMenuOpen(false)
                  void bridge?.session.reLaunchHome()
                }}
                onCopyPath={() => {
                  const target = snapshot.currentPage || snapshot.firstPage || ''
                  setCapsuleMenuOpen(false)
                  if (target && navigator.clipboard?.writeText) {
                    void navigator.clipboard.writeText(target).catch(() => {})
                  }
                  showPillToast(`已复制：${target}`)
                }}
                onToggleTrace={async () => {
                  setCapsuleMenuOpen(false)
                  if (snapshot.tracing) {
                    await bridge?.inspector.stopTrace()
                    showPillToast('Perfetto 录制已停止并导出')
                  } else {
                    await bridge?.inspector.startTrace()
                    showPillToast('已开始 Perfetto 性能录制')
                  }
                }}
                onShare={async (kind) => {
                  setCapsuleMenuOpen(false)
                  await bridge?.session.share(kind)
                  showPillToast(kind === 'appMessage' ? '已触发发送给朋友' : '已触发分享到朋友圈')
                }}
              />
            ) : null}

            {aboutSheetOpen ? (
              <HostAboutSheet
                appName={snapshot.projectName}
                appId={snapshot.appId}
                totalPages={snapshot.totalPages || snapshot.pages.length}
                currentPage={snapshot.currentPage}
                firstPage={snapshot.firstPage}
                activeRenderer={snapshot.activeRenderer}
                safeBottom={device.orientation === 'portrait' ? Math.min(18, device.homeIndicatorBottom + 8) : 0}
                onClose={() => setAboutSheetOpen(false)}
              />
            ) : null}

            {pillToast ? (
              <div className="td-host-pill-toast" role="status">
                <span>{pillToast}</span>
              </div>
            ) : null}

            {activePicker ? (
              <HostPickerSheet
                key={activePicker.requestId}
                request={activePicker}
                onColumnChange={(sessionId, column, value) => {
                  bridge?.hostUi.emitPickerColumnChange(sessionId, column, value)
                }}
                onResolve={(res) => {
                  const rid = activePicker.requestId
                  setActivePicker(null)
                  bridge?.hostUi.resolvePicker(rid, res)
                }}
              />
            ) : null}

            {activeDialog ? (
              <HostDialogOverlay
                key={activeDialog.requestId}
                dialog={activeDialog}
                onResolve={(res) => {
                  const rid = activeDialog.requestId
                  setActiveDialog(null)
                  bridge?.hostUi.resolveDialog(rid, res)
                }}
              />
            ) : null}

            {activeToast ? <HostToastOverlay toast={activeToast} /> : null}
          </>
        )}
      />

      {snapshot.buildErrors.length > 0 ? (
        <div className="td-ide-build-overlay">
          <div className="td-ide-build-head">
            <strong>编译错误 ({snapshot.buildErrors.length})</strong>
            <button
              type="button"
              className="td-ide-btn td-ide-btn--xs"
              onClick={() => void bridge?.session.openInEditor()}
            >
              在编辑器中打开修复
            </button>
          </div>
          <pre>{snapshot.buildErrors.join('\n\n')}</pre>
        </div>
      ) : null}
    </div>
  )
}
