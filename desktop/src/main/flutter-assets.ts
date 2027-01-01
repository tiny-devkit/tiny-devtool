import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type ResolvedFlutterArtifacts = {
  engineLibPath: string
  icuDataPath: string
  flutterAssetsPath: string
  ready: boolean
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '../..')

function resolveSkylineFlutterAssetsFromWorkspace(): string {
  // Resolve via `@tiny-devkit/runtime` package entry rather than hardcoded cross-repo relative paths.
  try {
    const req = createRequire(import.meta.url)
    const runtimeEntry = req.resolve('@tiny-devkit/runtime')
    const coreRoot = path.resolve(path.dirname(runtimeEntry), '../../..')
    const candidate = path.join(coreRoot, 'renderers/skyline-flutter/build/flutter_assets')
    if (fs.existsSync(path.join(candidate, 'kernel_blob.bin'))) {
      return candidate
    }
  } catch {
    // Ignore when running outside workspace.
  }
  return ''
}

function collectFlutterSdkRoots(): string[] {
  const home = os.homedir()
  const roots = [
    process.env.FLUTTER_ROOT ?? '',
    path.join(home, 'development/flutter'),
    path.join(home, 'flutter'),
    '/opt/homebrew/share/flutter',
    '/usr/local/share/flutter',
  ].filter(Boolean)

  const caskRoot = '/opt/homebrew/Caskroom/flutter'
  try {
    if (fs.existsSync(caskRoot)) {
      for (const ver of fs.readdirSync(caskRoot)) {
        roots.push(path.join(caskRoot, ver, 'flutter'))
      }
    }
  } catch {
    // Ignore unreadable directories.
  }
  return roots
}

/**
 * Auto-discovers macOS `FlutterEmbedder.framework` (`libflutter_engine`), `icudtl.dat`,
 * and compiled `skyline-flutter` `flutter_assets` without requiring manual env vars (ADR-0039).
 */
export function resolveMacOsFlutterArtifacts(): ResolvedFlutterArtifacts {
  let engineLibPath = process.env.TINY_FLUTTER_ENGINE_LIB ?? ''
  let icuDataPath = process.env.TINY_FLUTTER_ICU_DATA ?? ''
  let flutterAssetsPath = process.env.TINY_FLUTTER_ASSETS ?? ''

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? ''
  const bundledDirs = [
    resourcesPath ? path.join(resourcesPath, 'skyline') : '',
    path.join(desktopRoot, '.cache/skyline-runtime'),
  ].filter(Boolean)

  for (const dir of bundledDirs) {
    if (!engineLibPath) {
      const candidates = [
        path.join(dir, 'FlutterEmbedder.framework/Versions/A/FlutterEmbedder'),
        path.join(dir, 'FlutterEmbedder.framework/FlutterEmbedder'),
        path.join(dir, 'libflutter_engine.dylib'),
      ]
      engineLibPath = candidates.find((p) => fs.existsSync(p)) ?? ''
    }
    if (!icuDataPath && fs.existsSync(path.join(dir, 'icudtl.dat'))) {
      icuDataPath = path.join(dir, 'icudtl.dat')
    }
    if (!flutterAssetsPath && fs.existsSync(path.join(dir, 'flutter_assets/kernel_blob.bin'))) {
      flutterAssetsPath = path.join(dir, 'flutter_assets')
    }
  }

  if (!flutterAssetsPath) {
    flutterAssetsPath = resolveSkylineFlutterAssetsFromWorkspace()
  }

  if (!engineLibPath || !icuDataPath) {
    for (const root of collectFlutterSdkRoots()) {
      const cache = path.join(root, 'bin/cache/artifacts/engine')
      if (!fs.existsSync(cache)) continue
      if (!engineLibPath) {
        const libCandidates = [
          path.join(cache, 'darwin-arm64/FlutterEmbedder.framework/Versions/A/FlutterEmbedder'),
          path.join(cache, 'darwin-arm64/FlutterEmbedder.framework/FlutterEmbedder'),
          path.join(cache, 'darwin-x64/FlutterEmbedder.framework/Versions/A/FlutterEmbedder'),
          path.join(cache, 'darwin-x64/FlutterEmbedder.framework/FlutterEmbedder'),
          path.join(cache, 'darwin-arm64/libflutter_engine.dylib'),
          path.join(cache, 'darwin-x64/libflutter_engine.dylib'),
        ]
        engineLibPath = libCandidates.find((p) => fs.existsSync(p)) ?? ''
      }
      if (!icuDataPath) {
        const icuCandidates = [
          path.join(cache, 'darwin-x64/FlutterMacOS.xcframework/macos-arm64_x86_64/FlutterMacOS.framework/Versions/A/Resources/icudtl.dat'),
          path.join(cache, 'darwin-arm64/FlutterMacOS.xcframework/macos-arm64_x86_64/FlutterMacOS.framework/Versions/A/Resources/icudtl.dat'),
          path.join(cache, 'darwin-arm64/icudtl.dat'),
          path.join(cache, 'darwin-x64/icudtl.dat'),
        ]
        icuDataPath = icuCandidates.find((p) => fs.existsSync(p)) ?? ''
      }
      if (engineLibPath && icuDataPath) break
    }
  }

  const ready = Boolean(
    engineLibPath
    && fs.existsSync(engineLibPath)
    && icuDataPath
    && fs.existsSync(icuDataPath)
    && flutterAssetsPath
    && fs.existsSync(path.join(flutterAssetsPath, 'kernel_blob.bin')),
  )

  return {
    engineLibPath,
    icuDataPath,
    flutterAssetsPath,
    ready,
  }
}
