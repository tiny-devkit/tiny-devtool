#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const debug = process.argv.includes('--debug')
const release = !debug
const testOnly = process.argv.includes('--test')
const offline = process.argv.includes('--offline')
const profile = release ? 'release' : 'debug'

const cargoPatchArgs = []
if (process.env.TINY_CORE_DIR) {
  const coreDir = path.resolve(process.cwd(), process.env.TINY_CORE_DIR)
  const ffiDir = path.join(coreDir, 'native/skyline-ffi')
  if (fs.existsSync(path.join(ffiDir, 'Cargo.toml'))) {
    const escaped = ffiDir.replace(/\\/g, '/')
    cargoPatchArgs.push(
      '--config',
      `patch."https://github.com/tiny-devkit/tiny.git".tiny-skyline-ffi.path="${escaped}"`,
    )
  }
}

const subcommand = testOnly ? 'test' : 'build'
const cargoArgs = [
  subcommand,
  '--manifest-path',
  path.join(packageDir, 'Cargo.toml'),
  ...cargoPatchArgs,
]
if (offline) cargoArgs.push('--offline')
if (release && !testOnly) cargoArgs.push('--release')

execFileSync('cargo', cargoArgs, { stdio: 'inherit', cwd: packageDir })

if (!testOnly) {
  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so'
  const prefix = process.platform === 'win32' ? '' : 'lib'
  const builtLib = path.join(packageDir, 'target', profile, `${prefix}tiny_desktop_skyline_embedder.${ext}`)
  const pkgDir = path.join(packageDir, 'pkg')
  fs.mkdirSync(pkgDir, { recursive: true })
  const addonOut = path.join(pkgDir, 'tiny_desktop_skyline_embedder.node')

  // On macOS Apple Silicon, overwriting a mapped dylib/.node in place invalidates
  // the kernel's cached vnode code signature (SIGKILL 137). Always unlink first
  // and refresh the ad-hoc signature.
  if (fs.existsSync(addonOut)) fs.unlinkSync(addonOut)
  fs.copyFileSync(builtLib, addonOut)
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--force', '--sign', '-', addonOut], { stdio: 'inherit' })
  }
  console.log(`Built @tiny-devkit/desktop-skyline-embedder addon -> ${addonOut}`)
}
