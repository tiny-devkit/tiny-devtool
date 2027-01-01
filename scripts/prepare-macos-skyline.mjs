#!/usr/bin/env node
/**
 * Discovers and stages macOS Skyline native runtime artifacts (`FlutterEmbedder.framework`
 * / `libflutter_engine.dylib`, `icudtl.dat`, and `skyline-flutter` `flutter_assets`)
 * into `desktop/.cache/skyline-runtime/` for zero-env-var dev runs and `electron-builder`
 * `.app` / `.dmg` packaging (ADR-0039).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const outDir = path.join(repoRoot, 'desktop/.cache/skyline-runtime')

function resolveCoreDir() {
  if (process.env.TINY_CORE_DIR) {
    return path.resolve(repoRoot, process.env.TINY_CORE_DIR)
  }
  try {
    const req = createRequire(path.join(repoRoot, 'desktop/package.json'))
    const runtimeEntry = req.resolve('@tiny-devkit/runtime')
    return path.resolve(path.dirname(runtimeEntry), '../../..')
  } catch {
    return ''
  }
}

const coreDir = resolveCoreDir()

function ensureFreshSkylineFlutterBundle(roots) {
  if (!coreDir) return
  const skylineFlutterDir = path.join(coreDir, 'renderers/skyline-flutter')
  if (!fs.existsSync(path.join(skylineFlutterDir, 'pubspec.yaml'))) return
  const kernelPath = path.join(skylineFlutterDir, 'build/flutter_assets/kernel_blob.bin')
  const ffiDartPath = path.join(skylineFlutterDir, 'lib/ffi/tiny_skyline_ffi.dart')
  const forceRebuild = process.argv.includes('--rebuild')
  const needsRebuild =
    forceRebuild
    || !fs.existsSync(kernelPath)
    || (fs.existsSync(ffiDartPath) && fs.statSync(ffiDartPath).mtimeMs > fs.statSync(kernelPath).mtimeMs)
  if (!needsRebuild) return

  const flutterBins = [
    ...roots.map((r) => path.join(r, 'bin/flutter')),
    'flutter',
  ]
  const flutterBin = flutterBins.find((b) => b === 'flutter' || fs.existsSync(b))
  if (!flutterBin) return
  console.log(`[prepare-macos-skyline] rebuilding skyline-flutter bundle via ${flutterBin}...`)
  execFileSync(flutterBin, ['build', 'bundle'], {
    cwd: skylineFlutterDir,
    stdio: 'inherit',
  })
}

function findFlutterArtifacts() {
  let engineFrameworkDir = ''
  let engineLibFile = process.env.TINY_FLUTTER_ENGINE_LIB || ''
  let icuData = process.env.TINY_FLUTTER_ICU_DATA || ''

  const roots = [
    process.env.FLUTTER_ROOT,
    path.join(os.homedir(), 'development/flutter'),
    path.join(os.homedir(), 'flutter'),
    '/opt/homebrew/share/flutter',
  ].filter(Boolean)

  ensureFreshSkylineFlutterBundle(roots)

  const assetsDir =
    process.env.TINY_FLUTTER_ASSETS
    || (coreDir ? path.join(coreDir, 'renderers/skyline-flutter/build/flutter_assets') : '')

  for (const root of roots) {
    const cache = path.join(root, 'bin/cache/artifacts/engine')
    if (!fs.existsSync(cache)) continue
    if (!engineLibFile && !engineFrameworkDir) {
      const fwCandidates = [
        path.join(cache, 'darwin-arm64/FlutterEmbedder.framework'),
        path.join(cache, 'darwin-x64/FlutterEmbedder.framework'),
      ]
      engineFrameworkDir = fwCandidates.find((p) => fs.existsSync(p)) || ''
      if (!engineFrameworkDir) {
        const dylibCandidates = [
          path.join(cache, 'darwin-arm64/libflutter_engine.dylib'),
          path.join(cache, 'darwin-x64/libflutter_engine.dylib'),
        ]
        engineLibFile = dylibCandidates.find((p) => fs.existsSync(p)) || ''
      }
    }
    if (!icuData) {
      const icuCandidates = [
        path.join(cache, 'darwin-x64/FlutterMacOS.xcframework/macos-arm64_x86_64/FlutterMacOS.framework/Versions/A/Resources/icudtl.dat'),
        path.join(cache, 'darwin-arm64/FlutterMacOS.xcframework/macos-arm64_x86_64/FlutterMacOS.framework/Versions/A/Resources/icudtl.dat'),
        path.join(cache, 'darwin-arm64/icudtl.dat'),
        path.join(cache, 'darwin-x64/icudtl.dat'),
      ]
      icuData = icuCandidates.find((p) => fs.existsSync(p)) || ''
    }
  }

  return { engineFrameworkDir, engineLibFile, icuData, assetsDir }
}

const { engineFrameworkDir, engineLibFile, icuData, assetsDir } = findFlutterArtifacts()
fs.mkdirSync(outDir, { recursive: true })

if (engineFrameworkDir && fs.existsSync(engineFrameworkDir)) {
  const dst = path.join(outDir, 'FlutterEmbedder.framework')
  fs.rmSync(dst, { recursive: true, force: true })
  fs.cpSync(engineFrameworkDir, dst, { recursive: true, verbatimSymlinks: true })
  console.log(`[prepare-macos-skyline] staged FlutterEmbedder.framework -> ${dst}`)
} else if (engineLibFile && fs.existsSync(engineLibFile)) {
  const dst = path.join(outDir, 'libflutter_engine.dylib')
  fs.copyFileSync(engineLibFile, dst)
  console.log(`[prepare-macos-skyline] staged libflutter_engine.dylib -> ${dst}`)
} else {
  console.warn('[prepare-macos-skyline] warning: FlutterEmbedder.framework not found on host')
}

if (icuData && fs.existsSync(icuData)) {
  const dst = path.join(outDir, 'icudtl.dat')
  fs.copyFileSync(icuData, dst)
  console.log(`[prepare-macos-skyline] staged icudtl.dat -> ${dst}`)
}

if (assetsDir && fs.existsSync(path.join(assetsDir, 'kernel_blob.bin'))) {
  const dst = path.join(outDir, 'flutter_assets')
  fs.rmSync(dst, { recursive: true, force: true })
  fs.cpSync(assetsDir, dst, { recursive: true })
  console.log(`[prepare-macos-skyline] staged flutter_assets -> ${dst}`)
} else {
  console.warn(`[prepare-macos-skyline] warning: flutter_assets missing at ${assetsDir}`)
}
