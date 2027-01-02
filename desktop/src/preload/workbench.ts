import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { contextBridge, ipcRenderer } from 'electron'
import {
  DESKTOP_IPC,
  type DesktopHostDialogRequest,
  type DesktopHostPickerRequest,
  type DesktopHostToastNotice,
  type DesktopSessionSnapshot,
  type DesktopSkylineCanvasCommandNotice,
  type DesktopSkylineCanvasRects,
  type DesktopSkylineFrameNotice,
  type DesktopSkylineImeNotice,
  type DesktopSkylinePointerPayload,
  type NetworkRecord,
  type TinyDesktopBridge,
} from '../shared/protocol.js'
import { PersistentShmFrameReader } from './persistent-shm-reader.js'

const shmReader = new PersistentShmFrameReader()
const renderPreloadUrl = pathToFileURL(path.join(__dirname, 'webview-render.cjs')).href

window.addEventListener('unload', () => {
  shmReader.close()
})

const bridge: TinyDesktopBridge = {
  launcher: {
    getState: () => ipcRenderer.invoke(DESKTOP_IPC.launcherGetState),
    pickFolder: () => ipcRenderer.invoke(DESKTOP_IPC.launcherPickFolder),
    openProject: (projectDir) => ipcRenderer.invoke(DESKTOP_IPC.launcherOpenProject, { projectDir }),
    createTemplate: (parentDir, name, template, appId) =>
      ipcRenderer.invoke(DESKTOP_IPC.launcherCreateTemplate, { parentDir, name, template, appId }),
    removeRecent: (projectDir) => ipcRenderer.invoke(DESKTOP_IPC.launcherRemoveRecent, { projectDir }),
    setPreferredEditor: (editor) => ipcRenderer.invoke(DESKTOP_IPC.launcherSetEditor, { editor }),
    setDebuggerVisible: (visible) => ipcRenderer.invoke(DESKTOP_IPC.launcherSetDebuggerVisible, { visible }),
    showLauncherWindow: () => ipcRenderer.invoke(DESKTOP_IPC.launcherShowWindow),
  },
  session: {
    getSnapshot: () => ipcRenderer.invoke(DESKTOP_IPC.sessionGetSnapshot),
    onSnapshot(listener: (snapshot: DesktopSessionSnapshot) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopSessionSnapshot)
      }
      ipcRenderer.on(DESKTOP_IPC.sessionStatePush, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.sessionStatePush, handler)
    },
    compile: () => ipcRenderer.invoke(DESKTOP_IPC.sessionCompile),
    reload: () => ipcRenderer.invoke(DESKTOP_IPC.sessionReload),
    navigate: (url) => ipcRenderer.invoke(DESKTOP_IPC.sessionNavigate, { url }),
    reLaunchHome: () => ipcRenderer.invoke(DESKTOP_IPC.sessionReLaunchHome),
    back: (delta = 1) => ipcRenderer.invoke(DESKTOP_IPC.sessionBack, { delta }),
    switchTab: (index) => ipcRenderer.invoke(DESKTOP_IPC.sessionSwitchTab, { index }),
    foreground: () => ipcRenderer.invoke(DESKTOP_IPC.sessionForeground),
    background: () => ipcRenderer.invoke(DESKTOP_IPC.sessionBackground),
    selectDevice: (deviceId) => ipcRenderer.invoke(DESKTOP_IPC.sessionSelectDevice, { deviceId }),
    rotateDevice: () => ipcRenderer.invoke(DESKTOP_IPC.sessionRotateDevice),
    updateViewport: (layout) => ipcRenderer.invoke(DESKTOP_IPC.sessionSetViewport, layout),
    tapStatusBar: () => ipcRenderer.invoke(DESKTOP_IPC.sessionTapStatusBar),
    triggerPullDownRefresh: () => ipcRenderer.invoke(DESKTOP_IPC.sessionPullDownRefresh),
    share: (kind) => ipcRenderer.invoke(DESKTOP_IPC.sessionShare, { kind }),
    clearCache: (scope) => ipcRenderer.invoke(DESKTOP_IPC.sessionClearCache, { scope }),
    saveCondition: (condition) => ipcRenderer.invoke(DESKTOP_IPC.sessionSaveCondition, condition),
    deleteCondition: (conditionId) => ipcRenderer.invoke(DESKTOP_IPC.sessionDeleteCondition, { conditionId }),
    selectCondition: (conditionId) => ipcRenderer.invoke(DESKTOP_IPC.sessionSelectCondition, { conditionId }),
    getDetails: () => ipcRenderer.invoke(DESKTOP_IPC.sessionGetDetails),
    setUrlCheck: (enabled) => ipcRenderer.invoke(DESKTOP_IPC.sessionSetUrlCheck, { enabled }),
    setDebuggerVisible: (visible) => ipcRenderer.invoke(DESKTOP_IPC.sessionSetDebuggerVisible, { visible }),
    toggleLanPreview: (enabled) => ipcRenderer.invoke(DESKTOP_IPC.sessionToggleLanPreview, { enabled }),
    openInEditor: (target) => ipcRenderer.invoke(DESKTOP_IPC.sessionOpenInEditor, target ?? {}),
  },
  webview: {
    registerGuest: (pageId, webContentsId) =>
      ipcRenderer.invoke(DESKTOP_IPC.webviewRegisterGuest, { pageId, webContentsId }),
    registerPrewarm: (webContentsId) =>
      ipcRenderer.invoke(DESKTOP_IPC.webviewRegisterPrewarm, { webContentsId }),
    getPreloadUrl: () => renderPreloadUrl,
  },
  skyline: {
    ensurePage: (pageId, width, height, dpr) =>
      ipcRenderer.invoke(DESKTOP_IPC.skylineEnsure, { pageId, width, height, dpr }),
    resize: (width, height, dpr) =>
      ipcRenderer.invoke(DESKTOP_IPC.skylineResize, { width, height, dpr }),
    focusPage: (pageId) =>
      ipcRenderer.invoke(DESKTOP_IPC.skylineFocus, { pageId }),
    destroyPage: (pageId) =>
      ipcRenderer.invoke(DESKTOP_IPC.skylineDestroy, { pageId }),
    sendPointer: (payload: DesktopSkylinePointerPayload) =>
      ipcRenderer.send(DESKTOP_IPC.skylinePointer, payload),
    sendTextInput: (jsonPayload: string) =>
      ipcRenderer.send(DESKTOP_IPC.skylineTextInput, jsonPayload),
    inspectPoint: (pageId, x, y) =>
      ipcRenderer.invoke(DESKTOP_IPC.skylineInspectPoint, { pageId, x, y }),
    setHighlight: (pageId, nodeId, visible) =>
      ipcRenderer.send(DESKTOP_IPC.skylineHighlight, { pageId, nodeId, visible }),
    copyLatestFrame: (shmPath, slotCapacityBytes, lastFrameId) =>
      shmReader.readLatest(shmPath, slotCapacityBytes, lastFrameId),
    onFrameReady(listener: (notice: DesktopSkylineFrameNotice) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopSkylineFrameNotice)
      }
      ipcRenderer.on(DESKTOP_IPC.skylineFrameReady, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.skylineFrameReady, handler)
    },
    onImeNotice(listener: (notice: DesktopSkylineImeNotice) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopSkylineImeNotice)
      }
      ipcRenderer.on(DESKTOP_IPC.skylineImeNotice, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.skylineImeNotice, handler)
    },
    onCanvasCommand(listener: (notice: DesktopSkylineCanvasCommandNotice) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopSkylineCanvasCommandNotice)
      }
      ipcRenderer.on(DESKTOP_IPC.skylineCanvasCommand, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.skylineCanvasCommand, handler)
    },
    onCanvasRects(listener: (notice: DesktopSkylineCanvasRects) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopSkylineCanvasRects)
      }
      ipcRenderer.on(DESKTOP_IPC.skylineCanvasRects, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.skylineCanvasRects, handler)
    },
    sendCanvasImageResult(payload) {
      ipcRenderer.send(DESKTOP_IPC.skylineCanvasImageResult, payload)
    },
    sendCanvasWebGLError(payload) {
      ipcRenderer.send(DESKTOP_IPC.skylineCanvasWebGLError, payload)
    },
  },
  hostUi: {
    onPickerShow(listener: (req: DesktopHostPickerRequest) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopHostPickerRequest)
      }
      ipcRenderer.on(DESKTOP_IPC.pickerShowPush, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.pickerShowPush, handler)
    },
    onPickerUpdate(listener: (patch: Partial<DesktopHostPickerRequest>) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as Partial<DesktopHostPickerRequest>)
      }
      ipcRenderer.on(DESKTOP_IPC.pickerUpdatePush, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.pickerUpdatePush, handler)
    },
    resolvePicker(requestId, result) {
      ipcRenderer.send(DESKTOP_IPC.pickerResolve, { requestId, result })
    },
    emitPickerColumnChange(sessionId, column, value) {
      ipcRenderer.send(DESKTOP_IPC.pickerColumnChange, { sessionId, column, value })
    },
    onDialogShow(listener: (req: DesktopHostDialogRequest) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopHostDialogRequest)
      }
      ipcRenderer.on(DESKTOP_IPC.hostDialogPush, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.hostDialogPush, handler)
    },
    resolveDialog(requestId, result) {
      ipcRenderer.send(DESKTOP_IPC.hostDialogResolve, { requestId, result })
    },
    onToast(listener: (notice: DesktopHostToastNotice) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as DesktopHostToastNotice)
      }
      ipcRenderer.on(DESKTOP_IPC.hostToastPush, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.hostToastPush, handler)
    },
  },
  devtools: {
    syncDock: (params) => ipcRenderer.invoke(DESKTOP_IPC.devtoolsSyncDock, params),
    setTarget: (targetId) => ipcRenderer.invoke(DESKTOP_IPC.devtoolsSetTarget, { targetId }),
    setUndocked: (undocked) => ipcRenderer.invoke(DESKTOP_IPC.devtoolsSetUndocked, { undocked }),
    debuggerResume: () => ipcRenderer.invoke(DESKTOP_IPC.devtoolsDebuggerResume),
    debuggerStepOver: () => ipcRenderer.invoke(DESKTOP_IPC.devtoolsDebuggerStepOver),
  },
  inspector: {
    getWxmlTree: () => ipcRenderer.invoke(DESKTOP_IPC.wxmlGetTree),
    inspectNode: (nodeId) => ipcRenderer.invoke(DESKTOP_IPC.wxmlInspectNode, { nodeId }),
    inspectPoint: (x, y) => ipcRenderer.invoke(DESKTOP_IPC.wxmlInspectPoint, { x, y }),
    setInlineStyle: (nodeId, inlineStyle) =>
      ipcRenderer.invoke(DESKTOP_IPC.wxmlSetInlineStyle, { nodeId, inlineStyle }),
    highlightNode: (nodeId) => ipcRenderer.invoke(DESKTOP_IPC.wxmlHighlightNode, { nodeId }),
    getAppData: () => ipcRenderer.invoke(DESKTOP_IPC.appDataGet),
    setAppData: (target) => ipcRenderer.invoke(DESKTOP_IPC.appDataSet, target),
    getNetwork: () => ipcRenderer.invoke(DESKTOP_IPC.networkGetState),
    clearNetwork: () => ipcRenderer.invoke(DESKTOP_IPC.networkClear),
    setNetworkThrottle: (profile) => ipcRenderer.invoke(DESKTOP_IPC.networkSetThrottle, { profile }),
    saveNetworkMock: (rule) => ipcRenderer.invoke(DESKTOP_IPC.networkSaveMock, rule),
    deleteNetworkMock: (ruleId) => ipcRenderer.invoke(DESKTOP_IPC.networkDeleteMock, { ruleId }),
    onNetworkUpdate(listener: (records: NetworkRecord[]) => void): () => void {
      const handler = (_e: unknown, payload: unknown): void => {
        listener(payload as NetworkRecord[])
      }
      ipcRenderer.on(DESKTOP_IPC.networkEventPush, handler)
      return () => ipcRenderer.removeListener(DESKTOP_IPC.networkEventPush, handler)
    },
    getStorage: () => ipcRenderer.invoke(DESKTOP_IPC.storageGetState),
    setStorageItem: (key, valueJson) => ipcRenderer.invoke(DESKTOP_IPC.storageSetItem, { key, valueJson }),
    removeStorageItem: (key) => ipcRenderer.invoke(DESKTOP_IPC.storageRemoveItem, { key }),
    clearStorage: () => ipcRenderer.invoke(DESKTOP_IPC.storageClear),
    startTrace: () => ipcRenderer.invoke(DESKTOP_IPC.traceStart),
    stopTrace: () => ipcRenderer.invoke(DESKTOP_IPC.traceStop),
    getTraceState: () => ipcRenderer.invoke(DESKTOP_IPC.traceGetState),
    readTraceFile: (fileName) => ipcRenderer.invoke(DESKTOP_IPC.traceReadFile, { fileName }),
    getSensorState: () => ipcRenderer.invoke(DESKTOP_IPC.sensorGetState),
    updateSensorState: (patch) => ipcRenderer.invoke(DESKTOP_IPC.sensorUpdate, patch),
  },
}

contextBridge.exposeInMainWorld('tinyDesktop', bridge)
