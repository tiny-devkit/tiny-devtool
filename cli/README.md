# @tiny-devkit/cli

Mini-program CLI and dev server backed by `@tiny-devkit/compiler`: source directory → glass-easel runtime artifacts, versioned manifest, and a bundled local debugger UI.

The package exposes the `tiny` CLI (`tiny build`, `tiny dev`, `tiny open`, `tiny ide`) and re-exports `compileMiniProgram` and compiler types from `@tiny-devkit/compiler`.

```bash
tiny build ./miniprogram --out public/miniprogram
tiny dev ./miniprogram            # debugger on http://127.0.0.1:5189 (WS HMR + CDP)
tiny dev ./miniprogram --lan      # bind 0.0.0.0 + print Tiny Explorer QR code
tiny open ./miniprogram           # open/focus project in Tiny Desktop DevTools
tiny ide status                   # query running Tiny Desktop DevTools session
```

`tiny dev` starts the Tiny Web devtool in single-project mode with incremental
three-tier HMR (`/__tiny_dev/ws`), optional `--lan` QR code preview for iOS /
Android `Tiny Explorer`, and standard CDP endpoints (`/json/list`,
`/devtools/page/<id>`). `--out <dir>` keeps artifacts at a fixed location, and
`--port` / `--host` / `--lan` / `--no-typecheck` are supported.

`tiny open [project]` launches or focuses a project window in
`@tiny-devkit/devtool-desktop`, and `tiny ide <subcommand>` drives its local
automation endpoint (`~/.tiny-devtool/desktop.json`) for `status`, `open`,
`reload`, `compile`, `navigate`, `back`, `screenshot`, `wxml`, `appdata`,
`console`, `network`, `storage`, `tap`, and `input`.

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

- `src/index.ts` — public barrel (re-exports `compileMiniProgram` and types from `@tiny-devkit/compiler`, plus CLI & desktop IDE helpers)
- `src/cli.ts` — CLI command parsing (`tiny build`, `tiny dev`, `tiny open`, `tiny ide`) and output
- `src/dev.ts` — incremental watch server (`/__tiny_dev/ws`), `--lan` QR preview, Perfetto receiver, CDP discovery, and bundled devtool shell serving
- `src/ide.ts` — client for `@tiny-devkit/devtool-desktop`'s local automation RPC (`~/.tiny-devtool/desktop.json`)
- `src/format.ts` — diagnostic formatting for terminal output

The core compiler pipeline itself lives in `@tiny-devkit/compiler` (`tiny-devkit/tiny`, `packages/compiler`).
