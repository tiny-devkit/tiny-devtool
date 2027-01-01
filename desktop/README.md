# @tiny-devkit/devtool-desktop

Tiny 桌面端 Companion IDE（[ADR-0039](https://github.com/tiny-devkit/tiny/blob/main/docs/adr/0039-desktop-companion-ide-and-hybrid-host.md)），首期聚焦 macOS，支持 **WebView 渲染** 与 **Skyline 原生渲染** 同栈混合调试、内嵌真 Chromium V8 DevTools 以及完整的小程序专属调试面板。

## 核心特性

- **多窗口工作台**：启动器小窗口（`760×520`，最近项目、导入 `project.config.json` / `miniprogramRoot`、新建 WebView/Skyline/Hybrid 模板）→ 独立项目工作台窗口（`persist:tiny-project-<hash>` + `tinyapp://app/...` 分区隔离，多开零端口冲突）；macOS Dock 图标遵循 Apple HIG `1024×1024`（`824×824` squircle 居中留白）并以 `tiny/assets/logo.png` 为唯一视觉标准。
- **与真机同构的混合运行时**：
  - 主进程运行 `@tiny-devkit/host-core-wasm`（主进程零 `.node` 原生插件，彻底防原生崩溃波及主进程）；
  - 隐藏独立 Service `WebContents` 运行 `@tiny-devkit/host-native/service`，原生保留 `.ts`/`.js` SourceMap；
  - WebView 页面采用 DOM 内嵌 Guest `<webview>`（`@tiny-devkit/host-native/webview`），默认禁用非输入区浏览器误选文本，支持鼠标按住拖拽滚动 + 惯性衰减（覆盖 Shadow DOM `<tiny-scroll-view>` 与页面根）、到顶下拉刷新无缝交接、WeUI 滚轮选择器、GPU Cupertino 推入/返回转场，并与设备圆角缩放、胶囊浮层及顶层 WXML 盒模型高亮框自然叠层；
  - Skyline 页面在独立 `utilityProcess` 中运行 `FlutterEmbedder.framework` + Rust `skyline-core` + macOS 系统 `JavaScriptCore.framework`（UI 线程同步 Worklet），通过默认 `--release` 编译的 N-API 插件、`mmap(MAP_SHARED)` 零系统调用 `"TSFM"` 双缓冲共享内存、rAF 合并上传的 `SkylineWebGLSurface` 上屏，并由 `SkylineCanvasOverlay` 同步回放 Canvas 2D / WebGL 1.0（与 300ms 页面推入转场对齐）。
- **双轨融合调试器**：
  - 内嵌 Chromium DevTools（`Console` / `Sources` 源码断点单步 / `Memory`，支持切换 AppService 与 WebView 上下文及弹出独立窗口）；
  - 小程序专属面板：双渲染器统一 `WXML + WXSS`（打开项目不默认选中 `<page>`，仅在悬停或 `⌖` 画布点选拾取时显示盒模型高亮，支持实时改内联样式与 `$0` 联动）、`AppData`（实时查看与 `setData` 改写）、`Network`（免 CORS 代理、域名校验开关、弱网与 Mock）、`Storage`（持久化缓存与 `wxfile://` 沙箱浏览）、`Trace`（五泳道 Perfetto 录制）与 `Sensor` 模拟面板。
- **Companion IDE 协同与 CLI 自动化**：一键定位外部编辑器（Cursor / VS Code / Antigravity / Zed / WebStorm）、一键生成 `Tiny Explorer` 真机扫码预览，以及内置本地自动化控制端口（支持 `tiny open <dir>` 与 `tiny ide <status|open|reload|compile|navigate|back|screenshot|wxml|appdata|console|network|storage|tap|input>`）。

## 进程与数据流架构

```mermaid
flowchart LR
  CLI["tiny open / tiny ide<br/>& External Editors"]

  subgraph MainProc["Electron Main Process (纯 JS + WASM，零 .node)"]
    Session["DesktopProjectSession<br/>WasmHostCore · createIncrementalCompiler"]
    Proto["Partitioned tinyapp://app/...<br/>(persist:tiny-project-&lt;hash&gt;)"]
    Adapters["DesktopHostAdapters<br/>CORS-Free Network · Storage · wxfile:// · LAN QR"]
    DockCtl["DesktopDevToolsDock<br/>WebContentsView (Console/Sources/Memory)"]
    AutoSrv["DesktopAutomationServer<br/>127.0.0.1 HTTP/JSON"]
  end

  subgraph ServiceProc["Hidden Service WebContents (V8)"]
    SvcRT["@tiny-devkit/host-native/service<br/>glass-easel Authoritative Tree · SourceMaps<br/>0ms System Snapshot · Sync Storage/FS IPC"]
  end

  subgraph WorkbenchProc["Workbench BrowserWindow (React)"]
    SimPane["DesktopSimulatorPane<br/>SimulatorStage · iOS/Android Capsule Sheet<br/>WeUI Picker · Cupertino Push/Pop"]
    GuestWV["DOM Guest &lt;webview&gt; Pool<br/>@tiny-devkit/host-native/webview<br/>Drag+Fling Scroll · Pull-Down Refresh"]
    SkyCanvas["SkylineWebGLSurface + SkylineCanvasOverlay<br/>PersistentShmFrameReader · rAF Coalescing"]
    Panels["Semantic Panels<br/>WXML/WXSS · AppData · Network · Storage · Trace · Sensor"]
  end

  subgraph UtilityProc["Isolated Skyline utilityProcess (崩溃隔离)"]
    SkyWorker["SkylineWorker + Touch/IME Controller"]
    NativeAddon["tiny_desktop_skyline_embedder.node (--release)<br/>FlutterEmbedder.framework · skyline-core<br/>JavaScriptCore Worklets (io.flutter.ui)"]
  end

  SHM[("POSIX mmap(MAP_SHARED)<br/>Double-Buffered TSFM RGBA")]

  CLI <--> AutoSrv
  AutoSrv --> Session
  Session <--> Proto
  Session <--> Adapters
  Session <--> DockCtl
  Session <--> SvcRT
  Session <--> SimPane
  Session <--> Panels
  Session <--> SkyWorker
  DockCtl -. "CDP / Debugger.paused" .-> SvcRT
  DockCtl -. "Target Switch" .-> GuestWV

  SvcRT -- "Direct MessagePort (binary TSNO)" --> SkyWorker
  SkyWorker --> NativeAddon
  NativeAddon -- "Single-Copy Write + Release Fence" --> SHM
  NativeAddon -- "napi_threadsafe_function notify" --> SkyWorker
  SHM -- "Persistent fd Zero-Copy Slice" --> SkyCanvas
  SkyCanvas -- "Pointer / Wheel / IME (rAF coalesced)" --> SkyWorker
  SimPane --- GuestWV
  SimPane --- SkyCanvas
```

## 构建与运行

```bash
# 1. 编译桌面端 Skyline 原生嵌入器 N-API addon（默认 --release；按需加 --debug）
TINY_CORE_DIR=../tiny pnpm build:embedder

# 2. 构建桌面端主进程、Preload、host-native 运行时包与 React 工作台 UI
pnpm --filter @tiny-devkit/devtool-desktop build

# 3. 直接启动桌面端 IDE（自动探测本机 FlutterEmbedder 与 skyline-flutter 产物，无需手配环境变量）
pnpm --filter @tiny-devkit/devtool-desktop start

# 4. 或通过 CLI 直接在桌面 IDE 打开指定小程序目录
tiny open /path/to/miniprogram

# 5. 打包 macOS 独立 .app 前先收集 FlutterEmbedder / icudtl.dat / flutter_assets / .node 产物
TINY_CORE_DIR=../tiny pnpm prepare:macos-skyline

# 6. 运行单元/集成测试与真实 Electron + Flutter Hybrid (WebView <-> Skyline) 端到端冒烟测试
pnpm --filter @tiny-devkit/devtool-desktop test
TINY_CORE_DIR=../tiny TINY_TESTS_DIR=../tiny-tests pnpm desktop:skyline:smoke
```
