export interface TinyDesktopNativeAddon {
  abiVersion(): number
  compileCssBincode(stylePath: string, css: string, globalScope: boolean): Uint8Array
  createSession(
    width: number,
    height: number,
    dpr: number,
    shmPath: string,
    engineLibPath: string,
    assetsPath: string,
    icuPath: string,
  ): number
  destroySession(sessionId: number): number
  windowIdOf(sessionId: number): number
  resizeSession(sessionId: number, width: number, height: number, dpr: number): number
  sendPointer(
    sessionId: number,
    phase: number,
    x: number,
    y: number,
    scrollDx: number,
    scrollDy: number,
    signalKind: number,
    timestampUs: number,
  ): number
  sendTextInput(sessionId: number, jsonPayload: string): number
  copyLatestFrame(
    sessionId: number,
    lastFrameId: number,
    target: Uint8Array,
  ): { updated: boolean; frameId: number; width: number; height: number }
  setFrameCallback(
    sessionId: number,
    callback: ((sessionId: number, frameId: number, width: number, height: number) => void) | null,
  ): number
  setEventCallback(
    sessionId: number,
    callback: ((
      windowId: number,
      pageId: number,
      nodeId: number,
      eventKind: number,
      payload: Uint8Array,
    ) => void) | null,
  ): number
  pushPageRoute(windowId: number, pageId: number, configBytes?: Uint8Array): number
  popPageRoute(windowId: number, delta?: number, animated?: boolean): number
  traceSetEnabled(windowId: number, enabled: boolean): number
  traceDrainJson(windowId: number): string
  evalWorkletJson(hash: number, code: string, closureJson: string): string
  createPage(windowId: number, pageId: number, width: number, height: number, dpr: number): number
  destroyPage(windowId: number, pageId: number): number
  setPageViewport(windowId: number, pageId: number, width: number, height: number, dpr: number): number
  setScrollTop(windowId: number, pageId: number, scrollTop: number): number
  setFeatureFlagsJson(windowId: number, pageId: number, flagsJson: string): number
  clearStyleSheets(windowId: number, pageId: number): number
  appendSourceStylesheet(
    windowId: number,
    pageId: number,
    stylePath: string,
    content: string,
    scopeId: number,
  ): number
  appendBincodeStylesheet(
    windowId: number,
    pageId: number,
    stylePath: string,
    bincode: Uint8Array,
    scopeId: number,
  ): number
  applyOpsBinary(windowId: number, pageId: number, tsnoBytes: Uint8Array): number
  enqueueRenderOps(windowId: number, pageId: number, tsroBytes: Uint8Array): number
  playAnimationJson(windowId: number, pageId: number, animationJson: string): number
  clearAnimationJson(windowId: number, pageId: number, clearJson: string): number
  measureJson(windowId: number, pageId: number, idsJson: string): string
  hitTestJson(windowId: number, pageId: number, x: number, y: number): string
  inspectTreeJson(windowId: number, pageId: number): string
  getComputedStyleJson(windowId: number, pageId: number, nodeStrId: string, propsJson: string): string
  nodeStringId(windowId: number, pageId: number, numericNodeId: number): string
  setHoverActive(windowId: number, pageId: number, nodeStrId: string, active: boolean): number
  hoverConfigJson(windowId: number, pageId: number, nodeStrId: string): string
  setInputFocused(windowId: number, pageId: number, numericNodeId: number): number
  setInputValue(windowId: number, pageId: number, numericNodeId: number, value: string): number
  beginFrame(windowId: number, timestampUs: number): number
  workletCreateShared(windowId: number, initialJson: string): number
  workletGetSharedJson(windowId: number, sharedId: number): string
  workletSetSharedJson(windowId: number, sharedId: number, valueJson: string): number
  workletStartAnimationJson(windowId: number, sharedId: number, specJson: string): number
  workletCancelAnimation(windowId: number, sharedId: number): number
  workletRegisterMapper(
    windowId: number,
    pageId: number,
    nodeStrId: string,
    deps: number[],
    hash: number,
    asString: string,
    closureJson: string,
  ): number
  workletUnregisterMapper(windowId: number, mapperId: number): number
  setTextureId(windowId: number, pageId: number, nodeStrId: string, textureId: number): number
  workletRegisterEventBinding(
    windowId: number,
    pageId: number,
    nodeStrId: string,
    eventName: string,
    hash: number,
    asString: string,
    closureJson: string,
  ): number
  workletUnregisterEventBinding(
    windowId: number,
    pageId: number,
    nodeStrId: string,
    eventName: string,
  ): number
  drainEventsJson(windowId: number): string
  drainSliverRequestsJson(windowId: number): string
}

export function loadDesktopSkylineAddon(): TinyDesktopNativeAddon | null

export function compileSkylineCssBincode(
  stylePath: string,
  css: string,
  globalScope: boolean,
): Uint8Array | null
