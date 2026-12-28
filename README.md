# tiny-devtool

Developer tooling host for the [Tiny](https://github.com/tiny-devkit/tiny) mini-program engine:

> **Local development**: `@tiny-devkit/*` packages are not published to public npm. Clone and bootstrap all sibling repositories via [`tiny-devkit/workspace`](https://github.com/tiny-devkit/workspace) (`pnpm bootstrap`) so workspace packages resolve locally.

- `cli` (`@tiny-devkit/cli`): `tiny build` & `tiny dev` local debugger CLI
- `simulator` (`@tiny-devkit/devtool-simulator`): host-independent device frame & simulator geometry
- `web` (`devtool`): browser-based Tiny runtime debugger UI
- `desktop` (`@tiny-devkit/devtool-desktop`): Electron hybrid WebView + Skyline desktop DevTools
- `embedder` (`@tiny-devkit/desktop-skyline-embedder`): headless Flutter Embedder + double-buffered TSFM shared memory N-API addon

## Commands

```bash
pnpm build                 # build simulator, CLI, desktop DevTools, and bundled devtool UI
pnpm build:ui              # build simulator, CLI, and bundled devtool UI (skip desktop)
pnpm build:devtool-ui      # build fixture-free web devtool bundle into cli/dist/devtool-ui
pnpm build:embedder        # build embedder N-API addon (@tiny-devkit/desktop-skyline-embedder)
pnpm test                  # run Vitest suites for cli, web, simulator, and desktop
pnpm tiny:dev:check        # browser smoke for `tiny dev` (optional: TINY_TESTS_DIR=../tiny-tests)
pnpm desktop:skyline:smoke # Electron + Flutter Skyline smoke (set TINY_CORE_DIR=../tiny TINY_TESTS_DIR=../tiny-tests)
```
