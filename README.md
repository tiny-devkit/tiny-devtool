# tiny-devtool

Developer tooling host for the [Tiny](https://github.com/tiny-devkit/tiny) mini-program engine:

- `tools/cli` (`@tiny-devkit/cli`): `tiny build` & `tiny dev` local debugger CLI
- `apps/devtool-simulator` (`@tiny-devkit/devtool-simulator`): host-independent device frame & simulator geometry
- `apps/devtool` (`devtool`): browser-based Tiny runtime debugger UI
- `apps/devtool-desktop` (`@tiny-devkit/devtool-desktop`): Electron hybrid WebView + Skyline desktop DevTools
- `native/desktop-skyline-embedder` (`@tiny-devkit/desktop-skyline-embedder`): headless Flutter Embedder + double-buffered TSFM shared memory N-API addon

## Commands

```bash
pnpm build            # build simulator, CLI, desktop DevTools, and bundled devtool UI
pnpm build:embedder   # build native/desktop-skyline-embedder N-API addon
pnpm test             # run Vitest suites for cli, devtool, simulator, and devtool-desktop
pnpm tiny:dev:check   # browser smoke for `tiny dev` rebuild and live session refresh
```
