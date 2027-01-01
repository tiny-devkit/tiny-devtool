#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tscBin = path.join(desktopRoot, 'node_modules/.bin/tsc')

// 1. Compile Main, Shared, Preload, Renderer helpers, and UtilityProcess TypeScript.
execFileSync(tscBin, ['-p', path.join(desktopRoot, 'tsconfig.json')], {
  cwd: desktopRoot,
  stdio: 'inherit',
})

// 2. Bundle the 3 Electron preload scripts as self-contained CommonJS (.cjs) files.
const preloadEntries = [
  ['workbench', path.join(desktopRoot, 'src/preload/workbench.ts')],
  ['service', path.join(desktopRoot, 'src/preload/service.ts')],
  ['webview-render', path.join(desktopRoot, 'src/preload/webview-render.ts')],
]
const preloadOutDir = path.join(desktopRoot, 'dist/preload-cjs')
fs.rmSync(preloadOutDir, { recursive: true, force: true })
fs.mkdirSync(preloadOutDir, { recursive: true })

for (const [name, entry] of preloadEntries) {
  await viteBuild({
    configFile: false,
    logLevel: 'warn',
    publicDir: false,
    build: {
      lib: {
        entry,
        formats: ['cjs'],
        fileName: () => `${name}.cjs`,
      },
      outDir: preloadOutDir,
      emptyOutDir: false,
      target: 'node22',
      minify: false,
      sourcemap: false,
      rollupOptions: {
        external: ['electron', /^node:/, 'fs', 'path', 'os'],
      },
    },
  })
}

// 3. Build @tiny-devkit/host-native service & webview runtime bundles.
await viteBuild({
  configFile: path.join(desktopRoot, 'vite.host.config.ts'),
  mode: 'service',
  logLevel: 'warn',
})
await viteBuild({
  configFile: path.join(desktopRoot, 'vite.host.config.ts'),
  mode: 'web',
  logLevel: 'warn',
})

// 4. Build the Desktop Companion IDE React UI (Launcher & Workbench).
await viteBuild({
  configFile: path.join(desktopRoot, 'vite.ui.config.ts'),
  logLevel: 'warn',
})

console.log('[devtool-desktop] built main, preloads, host-runtime, and workbench UI')
