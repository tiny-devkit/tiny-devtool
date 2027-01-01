declare module '@tiny-devkit/devtool-simulator' {
  import type React from 'react'

  export type SimulatorRect = {
    x: number
    y: number
    width: number
    height: number
  }

  export type SimulatorNavigationState = {
    title?: string
    backgroundColor?: string
    textStyle?: 'white' | 'black'
    loading?: boolean
    custom?: boolean
  }

  export type SimulatorTabBarState = {
    visible: boolean
    position?: 'bottom' | 'top'
    borderStyle?: 'black' | 'white'
    backgroundColor?: string
    color?: string
    selectedColor?: string
    selectedIndex?: number
    items: Array<{
      index: number
      pagePath: string
      text?: string
      iconPath?: string
      selectedIconPath?: string
      badge?: string
      redDot?: boolean
    }>
  }

  export type SimulatorSurfaceLayout = {
    screen: SimulatorRect
    content: SimulatorRect
    scale: number
    devicePixelRatio: number
  }

  export interface SimulatorRuntimePort {
    ensurePage(pageId: string, url: string): Promise<void>
    updateSurfaceLayout(layout: SimulatorSurfaceLayout): void | Promise<void>
    focusPage(pageId: string): void | Promise<void>
    sendHostEvent(name: string, payload?: unknown, pageId?: string): boolean
    emitGlobalEvent(name: string, payload?: unknown): void
    destroyPage(pageId: string): void | Promise<void>
    dispose(): void | Promise<void>
  }

  export type PreviewRect = {
    width: number
    height: number
    top: number
    right: number
    bottom: number
    left: number
  }

  export type PreviewOrientation = 'landscape' | 'portrait'

  export type PreviewContentOptions = {
    customNavigation?: boolean
    tabBarVisible?: boolean
    tabBarPosition?: 'bottom' | 'top'
  }

  export type PreviewDeviceProfile = {
    id: string
    label: string
    model: string
    system: string
    orientation: PreviewOrientation
    screenWidth: number
    screenHeight: number
    frameWidth: number
    frameHeight: number
    frameRadius: number
    screenRadius: number
    framePadding: number
    pixelRatio: number
    statusBarHeight: number
    navigationBarHeight: number
    hostChromeHeight: number
    tabBarHeight: number
    homeIndicatorHeight: number
    homeIndicatorWidth: number
    homeIndicatorBottom: number
    cutout: 'island' | 'notch' | 'none'
    cutoutWidth: number
    cutoutHeight: number
    cutoutTop: number
    cutoutLeft: number
    safeArea: {
      top: number
      bottom: number
      left: number
      right: number
      width: number
      height: number
    }
    safeAreaInset: {
      top: number
      right: number
      bottom: number
      left: number
    }
    menuButton: PreviewRect
  }

  export const DEFAULT_PREVIEW_DEVICE_ID: string
  export const PREVIEW_DEVICES: PreviewDeviceProfile[]
  export function resolvePreviewDevice(id?: string | null, orientation?: PreviewOrientation): PreviewDeviceProfile
  export function previewContentHeight(options?: PreviewContentOptions, deviceProfile?: PreviewDeviceProfile): number
  export function previewSystemInfo(windowHeight: number, deviceProfile?: PreviewDeviceProfile): Record<string, unknown>
  export function previewMenuButtonRect(deviceProfile?: PreviewDeviceProfile): PreviewRect

  export const SimulatorStage: React.ComponentType<Record<string, any>>
}

declare module '@tiny-devkit/devtool-simulator/styles.css' {}
