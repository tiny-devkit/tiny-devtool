# @tiny-devkit/cli

Mini-program CLI and dev server backed by `@tiny-devkit/compiler`: source directory → glass-easel runtime artifacts, versioned manifest, and a bundled local debugger UI.

The package exposes the `tiny` CLI (`tiny build`, `tiny dev`) and re-exports `compileMiniProgram` and compiler types from `@tiny-devkit/compiler`.

```bash
tiny build ./miniprogram --out public/miniprogram
tiny dev ./miniprogram            # debugger on http://127.0.0.1:5189
```

`tiny dev` starts the full Tiny devtool in single-project mode: Console,
Lifecycle, Elements, simulator and native chrome, with the current project
opened automatically. It compiles into a temporary directory, watches the
project, sends successful rebuilds to the active debugger session, and shows
build failures in the terminal and in a debugger overlay. `--out <dir>` keeps
the artifacts at a fixed location, and `--port` / `--host` / `--no-typecheck`
are supported.

## Usage

```ts
import { compileMiniProgram } from '@tiny-devkit/cli'

const result = await compileMiniProgram({
  sourceDir: './miniprogram',
  outputDir: './dist/miniprogram',
  clean: true,
  // Optional; omitted fields use WeChat conventions.
  compatibility: {
    extensions: { style: ['.wxss'] },
    directiveNamespace: 'wx',
    api: { global: 'wx' },
  },
})

if (result.diagnostics.some((item) => item.severity === 'error')) {
  process.exitCode = 1
}
```

## Output

The compiler writes:

- `manifest.json` — schema-v2 app/page/component/style/template/asset index plus runtime compatibility
- `service.js` — bundled service-thread entry (the render thread no longer gets a compiler bundle)
- `templates.js` — ProcGen group list executed by the service logic tree
- `styles/` — compiled WXSS (+ source maps)
- `scripts/` — transpiled scripts (+ source maps)

Manifest and artifact types live in `@tiny-devkit/manifest`, so runtime and tooling
share one contract.

## Development

```bash
pnpm --filter @tiny-devkit/cli build
pnpm --filter @tiny-devkit/cli test
pnpm --filter @tiny-devkit/cli typecheck
```

The source repository also needs the devtool shell for `tiny dev`:
after building the workspace, run `pnpm build` or `pnpm build:devtool-ui` from
the repository root. Packed CLI tarballs include `dist/devtool-ui` and need no
separate step.

Source layout:

- `src/index.ts` — public barrel (re-exports `compileMiniProgram` and types from `@tiny-devkit/compiler`, plus CLI helpers)
- `src/cli.ts` — CLI command parsing (`tiny build`, `tiny dev`) and output
- `src/dev.ts` — watch server, runtime artifact routes, devtool shell serving and rebuild/error SSE
- `src/format.ts` — diagnostic formatting for terminal output

The core compiler pipeline itself lives in `@tiny-devkit/compiler` (`tiny-devkit/tiny`, `packages/compiler`).
