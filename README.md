# tiny-devtool

Developer tooling host for the [Tiny](https://github.com/tiny-devkit/tiny) mini-program engine:

> **Local development**: `@tiny-devkit/*` packages are not published to public npm. Clone and bootstrap all sibling repositories via [`tiny-devkit/workspace`](https://github.com/tiny-devkit/workspace) (`pnpm bootstrap`) so workspace packages resolve locally.

- `cli` (`@tiny-devkit/cli`): `tiny build`, `tiny dev` (WS HMR / `--lan` QR / CDP), `tiny open`, and `tiny ide` desktop automation CLI
- `simulator` (`@tiny-devkit/devtool-simulator`): host-independent device frame & simulator geometry
- `web` (`devtool`): browser-based Tiny runtime debugger UI
- `desktop` (`@tiny-devkit/devtool-desktop`): macOS-first Electron Companion IDE (Launcher + multi-window Workbench, `@tiny-devkit/host-native` WebView + Skyline hybrid host, embedded Chromium DevTools + mini-program semantic panels)
- `embedder` (`@tiny-devkit/desktop-skyline-embedder`): headless Flutter Embedder + `mmap` `"TSFM"` shared memory + macOS `JavaScriptCore` UI-thread Worklet N-API addon

## Architecture

```mermaid
flowchart TB
  subgraph CLI["@tiny-devkit/cli (cli/)"]
    Build["tiny build"]
    Dev["tiny dev (--lan QR / WS HMR / CDP)"]
    IdeCli["tiny open & tiny ide RPC"]
  end

  subgraph Web["Web DevTools (web/)"]
    WebUI["Browser Debugger UI<br/>(DevtoolRuntimeClient)"]
  end

  subgraph Desktop["Desktop Companion IDE (desktop/)"]
    Main["Electron Main Process (Zero .node)<br/>WasmHostCore · Incremental Compiler<br/>tinyapp://app/... · Host Adapters · Automation HTTP"]
    Workbench["Workbench Renderer (React)<br/>SimulatorStage · Guest &lt;webview&gt; Pool · SkylineWebGLSurface<br/>WXML/AppData/Network/Storage/Trace/Sensor · Embedded Chromium DevTools"]
    Service["Hidden Service WebContents<br/>@tiny-devkit/host-native/service (V8 + SourceMap)"]
    Utility["Isolated Skyline utilityProcess<br/>SkylineBridgeHandler · Touch/Gesture Controller"]
  end

  subgraph Embedder["Native Embedder (embedder/)"]
    Addon["tiny_desktop_skyline_embedder.node (N-API)<br/>FlutterEmbedder.framework · skyline-core<br/>JavaScriptCore.framework Worklets · mmap TSFM"]
  end

  Sim["@tiny-devkit/devtool-simulator (simulator/)<br/>Device Frames · Safe Areas · Chrome · Capsule"]

  subgraph Upstream["Upstream Core & Host Packages"]
    Core["tiny: compiler · runtime · api · host-core-wasm · skyline-flutter"]
    HostNative["tiny-host: @tiny-devkit/host-native"]
    WebSdk["tiny-web: @tiny-devkit/web-sdk"]
    Mobile["iOS / Android Tiny Explorer"]
  end

  Build --> Core
  Dev --> Core
  Dev -. "LAN QR / WS HMR / Perfetto" .-> Mobile
  Dev --> WebUI
  WebUI --> WebSdk
  WebUI --> Sim

  IdeCli -. "HTTP/JSON (~/.tiny-devtool/desktop.json)" .-> Main
  Main <--> Workbench
  Main <--> Service
  Main <--> Utility
  Service -- "Direct Mojo MessagePort (binary TSNO)" --> Utility
  Utility --> Addon
  Addon -- "mmap TSFM RGBA + N-API notify" --> Workbench
  Workbench --> Sim
  Service --> HostNative
  Workbench --> HostNative
  Main --> Core
  Addon --> Core
```

## Commands

```bash
pnpm build                 # build simulator, CLI, desktop DevTools, and bundled devtool UI
pnpm build:ui              # build simulator, CLI, and bundled devtool UI (skip desktop)
pnpm build:devtool-ui      # build fixture-free web devtool bundle into cli/dist/devtool-ui
pnpm build:embedder        # build release embedder N-API addon (@tiny-devkit/desktop-skyline-embedder; pass --debug for debug profile)
pnpm prepare:macos-skyline # stage FlutterEmbedder.framework, icudtl.dat, flutter_assets, and .node for packaging
pnpm test                  # run Vitest suites for cli, web, simulator, and desktop
pnpm tiny:dev:check        # browser smoke for `tiny dev` (optional: TINY_TESTS_DIR=../tiny-tests)
pnpm desktop:skyline:smoke # Electron + Flutter Skyline smoke (set TINY_CORE_DIR=../tiny TINY_TESTS_DIR=../tiny-tests)
```
