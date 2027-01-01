# Desktop Companion IDE Context (`@tiny-devkit/devtool-desktop`)

macOS-first Electron Companion IDE combining `@tiny-devkit/host-native` WebView + Skyline hybrid simulation, real V8 Chromium DevTools, and mini-program semantic debugging ([ADR-0039](https://github.com/tiny-devkit/tiny/blob/main/docs/adr/0039-desktop-companion-ide-and-hybrid-host.md)).

## Architecture & Process Boundaries

- **Main Process (`src/main/`)**:
  - Zero native `.node` addons loaded in Main; runs Rust `HostCore` via `@tiny-devkit/host-core-wasm` (`host-core-loader.ts`) for crash isolation.
  - `LauncherWindow` (`760×520`) -> per-project isolated `WorkbenchWindow` (`1440×920`) + `DesktopProjectSession` (`project-session.ts`).
  - Per-project Chromium partition `persist:tiny-project-<hash>` serving `tinyapp://app/...` (`tinyapp-protocol.ts`) with zero local HTTP port collisions.
  - Incremental compiler (`createIncrementalCompiler`) with three-tier state-preserving HMR.
  - `DesktopHostAdapters` (`platform-adapters.ts`): CORS-free `NetworkProxy` (`urlCheck`, throttling, mocks), persistent `ProjectStorageStore`, and sandboxed `ProjectVirtualFs` (`wxfile://usr`, `wxfile://tmp`).
  - `DesktopDevToolsDock` (`devtools-dock.ts`): embeds Chromium DevTools (`WebContentsView` via `setDevToolsWebContents`) for `Console`, `Sources`, and `Memory` alongside React semantic panels.
  - `DesktopAutomationServer` (`automation-server.ts`): local HTTP/JSON control port (`~/.tiny-devtool/desktop.json`) backing `tiny open` and `tiny ide`.
- **Hidden Service `WebContents` (`host-runtime/src/service/`, `src/preload/service.ts`)**:
  - Runs `@tiny-devkit/host-native/service` with SourceMap-linked `service.js`, 0 ms cached `system.info` / `menuButton` snapshots, and a direct Mojo `MessagePort` to the Skyline `utilityProcess`.
- **Guest `<webview>` Page Pool (`host-runtime/src/web/`, `src/preload/webview-render.ts`)**:
  - DOM-composited Guest `<webview>` surfaces inside `SimulatorStage` (`mountNativeWebViewPage`) so device CSS scaling, rounded masks, capsule menus, WeUI wheel picker sheets, GPU Cupertino push/pop page transitions (`DesktopSimulatorPane.tsx`), and the unified WXML box-model highlight overlay stack cleanly without native view occlusion.
  - `host-runtime/src/web/render.ts` disables accidental browser text selection (preserving inputs and explicit selectable text) and adds touch-like mouse-hold drag scrolling with exponential-decay inertial fling across Shadow DOM `<tiny-scroll-view>` and page roots, yielding downward pulls at `scrollTop === 0` to pull-down refresh.
- **Skyline `utilityProcess` (`src/utility/`, `embedder/`, `src/renderer/`)**:
  - Isolates release-built `tiny_desktop_skyline_embedder.node`, `FlutterEmbedder.framework`, and macOS `JavaScriptCore.framework` (synchronous UI-thread Worklets on `io.flutter.ui`).
  - Zero-syscall POSIX `mmap(MAP_SHARED)` `"TSFM"` shared memory writer (`embedder/src/shared_frame.rs`) + event-driven `setFrameCallback` / `setEventCallback` (`napi_threadsafe_function`) -> exact-frame-sized `PersistentShmFrameReader` (`src/preload/persistent-shm-reader.ts`) -> rAF-coalesced `SkylineWebGLSurface` (`texSubImage2D`, idle hover IPC dropped).
  - `SkylineCanvasOverlay` (`src/renderer/skyline-canvas-overlay.ts`) overlays Skyline Canvas 2D / WebGL 1.0 replay surfaces synced to the 300 ms route push transition; local project images resolve via `TINY_SKYLINE_APP_ROOT`.
- **Workbench UI (`src/ui/`)**:
  - `SemanticPanels.tsx` keeps the `WXML` tree unselected on initial load and page switches, driving box-model highlight overlays only on hover or `⌖` pick mode.
  - Brand assets (`assets/icon.png` 1024×1024 Apple HIG squircle, `assets/favicon.svg`, `assets/logo.svg`) derive from canonical `tiny/assets/logo.png`.
