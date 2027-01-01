#!/usr/bin/env node
/**
 * Real Electron + FlutterEmbedder Hybrid Desktop Companion IDE smoke test (ADR-0039).
 *
 * Boots the actual Tiny Desktop Companion IDE (`desktop/dist/main/index.js --project <dir>`)
 * without any manual harness override and drives it end-to-end via the real
 * `DesktopAutomationServer` (`tiny ide` HTTP RPC):
 *   1. Auto-discovers `FlutterEmbedder.framework`, `icudtl.dat`, and `skyline-flutter` `flutter_assets`
 *   2. Launches a Hybrid (`WebView` + `Skyline`) mini-program through `WasmHostCore` +
 *      Hidden Service `WebContents` (`@tiny-devkit/host-native/service`) + Guest `<webview>`
 *   3. Verifies initial WebView page boot, `WXML` tree inspection, live `AppData` `setData`,
 *      and persistent `Storage`
 *   4. Navigates within the same `HostCore` page stack to a Skyline page (`wx.navigateTo`)
 *   5. Verifies Headless Flutter Skia RGBA rendering (`SkylineWebGLSurface`), Skyline `WXML`
 *      tree + computed style inspection, and captures a PNG screenshot
 *   6. Navigates back (`wx.navigateBack`) to the WebView page with preserved `AppData` state!
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const desktopDir = path.join(rootDir, 'desktop')
const testsDir = process.env.TINY_TESTS_DIR ? path.resolve(rootDir, process.env.TINY_TESTS_DIR) : ''

async function waitForEndpointFile(filePath, proc, timeoutMs = 45000) {
  let exitedCode = null
  proc.once('exit', (code, signal) => {
    exitedCode = code ?? signal ?? 'unknown'
  })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (exitedCode !== null) {
      throw new Error(`Electron process exited prematurely (${exitedCode}) before starting automation server`)
    }
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        if (parsed && parsed.port > 0 && parsed.token) return parsed
      } catch {
        // Retry while file is being written.
      }
    }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`Timed out waiting for Desktop IDE automation endpoint at ${filePath}`)
}

async function callIde(endpoint, route, method = 'GET', body) {
  const resp = await fetch(`http://127.0.0.1:${endpoint.port}${route}`, {
    method,
    headers: {
      'x-tiny-ide-token': endpoint.token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const json = await resp.json()
  if (!resp.ok || json.ok === false) {
    throw new Error(`IDE RPC ${route} failed: ${json.error || resp.status}`)
  }
  return json
}

async function main() {
  const electronBin = path.join(desktopDir, 'node_modules/.bin/electron')
  const desktopMain = path.join(desktopDir, 'dist/main/index.js')
  const addonPath = path.join(rootDir, 'embedder/pkg/tiny_desktop_skyline_embedder.node')
  assert.ok(fs.existsSync(electronBin), `Electron binary missing at ${electronBin}`)
  assert.ok(fs.existsSync(desktopMain), `Desktop main build missing at ${desktopMain}; run pnpm build`)
  assert.ok(fs.existsSync(addonPath), `Desktop N-API addon missing at ${addonPath}`)

  // Optional parity-demo compile verification when TINY_TESTS_DIR is set.
  if (testsDir && fs.existsSync(path.join(testsDir, 'parity-demo/app.json'))) {
    const tmpParity = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-parity-compile-'))
    try {
      const { compileMiniProgram } = await import('@tiny-devkit/compiler')
      const res = await compileMiniProgram({
        sourceDir: path.join(testsDir, 'parity-demo'),
        outputDir: tmpParity,
      })
      assert.ok(res.manifest.pages.length > 0, 'Expected parity-demo to compile pages')
      assert.ok(res.manifest.styles.some((s) => Boolean(s.bincodeOutputPath)), 'Expected .fpcssb bincode artifacts')
    } finally {
      fs.rmSync(tmpParity, { recursive: true, force: true })
    }
  }

  // Scaffold a real Hybrid (WebView + Skyline) mini-program using Desktop's own template generator.
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-desktop-ide-smoke-'))
  const userDataDir = path.join(tmpWorkspace, 'user-data')
  const endpointFile = path.join(tmpWorkspace, 'desktop.json')
  const screenshotPath = path.join(rootDir, '.cache/desktop-skyline-smoke.png')
  fs.mkdirSync(path.dirname(screenshotPath), { recursive: true })

  const { scaffoldMiniProgramTemplate } = await import('../desktop/dist/main/project-config.js')
  const projectDir = scaffoldMiniProgramTemplate(tmpWorkspace, 'hybrid-smoke-app', 'hybrid', 'wxsmoke001')

  // Enhance index.js to also write wx.setStorageSync on load so we verify persistent Storage end-to-end.
  fs.writeFileSync(
    path.join(projectDir, 'pages/index/index.js'),
    `Page({
  data: { count: 1, renderer: 'WebView' },
  onLoad() {
    wx.setStorageSync('bootedBy', 'TinyDesktopIDE')
  },
  onIncrement() {
    this.setData({ count: this.data.count + 1 })
  },
  onOpenSkyline() {
    wx.navigateTo({ url: '/pages/skyline/index' })
  }
})\n`,
  )

  console.log('[desktop-skyline-smoke] launching real Tiny Desktop Companion IDE for:', projectDir)
  const proc = spawn(electronBin, [desktopMain, '--project', projectDir], {
    cwd: desktopDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      TINY_DESKTOP_HEADLESS: '1',
      TINY_DESKTOP_USER_DATA: userDataDir,
      TINY_DESKTOP_AUTOMATION_FILE: endpointFile,
    },
  })

  try {
    const endpoint = await waitForEndpointFile(endpointFile, proc, 45000)

    // 1. Wait for initial WebView page (`pages/index/index`) to reach running state & mount tree.
    let snap = null
    const bootDeadline = Date.now() + 20000
    while (Date.now() < bootDeadline) {
      const res = await callIde(endpoint, '/api/snapshot')
      snap = res.snapshot
      if (snap?.status === 'running' && snap?.currentPage === 'pages/index/index' && snap?.pageStack?.length === 1) {
        const wxmlRes = await callIde(endpoint, '/api/wxml')
        if (wxmlRes.tree && wxmlRes.tree.children?.length > 0) {
          break
        }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    assert.equal(snap?.status, 'running', `Expected running status, got ${snap?.status} (${snap?.error || ''})`)
    assert.equal(snap?.activeRenderer, 'webview', 'Expected initial page renderer === webview')

    // 2. Verify persistent Storage written by Page.onLoad (`wx.setStorageSync`)
    const storageRes = await callIde(endpoint, '/api/storage')
    const bootedEntry = storageRes.storage.entries.find((e) => e.key === 'bootedBy')
    assert.equal(bootedEntry?.data, 'TinyDesktopIDE', 'Expected wx.setStorageSync persisted in Storage panel')

    // 3. Mutate live AppData via Page.setData({ count: 99 }) and verify state!
    const updatedAppData = await callIde(endpoint, '/api/appdata', 'POST', {
      patch: { count: 99 },
    })
    assert.equal(updatedAppData.appData?.data?.count, 99, 'Expected live AppData setData({ count: 99 })')

    // 4. Navigate within the same HostCore page stack to the Skyline page (`/pages/skyline/index`)!
    await callIde(endpoint, '/api/navigate', 'POST', { url: '/pages/skyline/index' })

    let skyTree = null
    const skyDeadline = Date.now() + 15000
    while (Date.now() < skyDeadline) {
      const res = await callIde(endpoint, '/api/snapshot')
      snap = res.snapshot
      if (snap?.currentPage === 'pages/skyline/index' && snap?.activeRenderer === 'skyline' && snap?.pageStack?.length === 2) {
        const wxmlRes = await callIde(endpoint, '/api/wxml')
        if (wxmlRes.tree && wxmlRes.tree.children?.length > 0) {
          skyTree = wxmlRes.tree
          break
        }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    assert.equal(snap?.currentPage, 'pages/skyline/index', 'Expected navigation to Skyline page')
    assert.equal(snap?.activeRenderer, 'skyline', 'Expected activeRenderer === skyline')
    assert.equal(snap?.pageStack?.length, 2, 'Expected mixed WebView + Skyline pageStack depth === 2')
    assert.ok(skyTree, 'Expected projected WXML tree for Skyline page')

    // Give Flutter Raster thread a beat to flush frame to SkylineWebGLSurface, then capture IDE screenshot!
    await new Promise((r) => setTimeout(r, 450))
    const shotRes = await callIde(endpoint, '/api/screenshot', 'POST')
    const pngBytes = Buffer.from(shotRes.pngBase64, 'base64')
    assert.ok(pngBytes.byteLength > 5000, `Expected non-empty Workbench PNG screenshot, got ${pngBytes.byteLength}B`)
    fs.writeFileSync(screenshotPath, pngBytes)

    // 5. Navigate back (`navigateBack`) to the WebView page and verify preserved AppData (`count === 99`)!
    await callIde(endpoint, '/api/back', 'POST', { delta: 1 })
    const backDeadline = Date.now() + 10000
    while (Date.now() < backDeadline) {
      const res = await callIde(endpoint, '/api/snapshot')
      snap = res.snapshot
      if (snap?.currentPage === 'pages/index/index' && snap?.activeRenderer === 'webview' && snap?.pageStack?.length === 1) {
        break
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.equal(snap?.currentPage, 'pages/index/index', 'Expected navigateBack to return to WebView page')
    assert.equal(snap?.activeRenderer, 'webview', 'Expected activeRenderer restored to webview')
    const restoredData = await callIde(endpoint, '/api/appdata')
    assert.equal(restoredData.appData?.data?.count, 99, 'Expected WebView page AppData preserved across Skyline navigation!')

    console.log(`[desktop-skyline-smoke] PASS! Hybrid WebView <-> Skyline IDE verified. Screenshot: ${screenshotPath}`)
  } finally {
    proc.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 400))
    if (!proc.killed) proc.kill('SIGKILL')
    fs.rmSync(tmpWorkspace, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[desktop-skyline-smoke] FAILED:', err)
  process.exit(1)
})
