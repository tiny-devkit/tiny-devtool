import { describe, expect, test } from 'vitest'
import { TinyCdpAdapter } from '../src/cdp'
import { buildExplorerDeepLink, renderTerminalQr } from '../src/lan'
import type { WsConnection } from '../src/ws'

function createFakeWs(): { ws: WsConnection; sent: unknown[]; emit: (msg: unknown) => void } {
  const sent: unknown[] = []
  const listeners = new Set<(text: string) => void>()
  const closeListeners = new Set<() => void>()
  const ws: WsConnection = {
    id: 'ws-test',
    send(text) { sent.push(JSON.parse(text)) },
    sendJson(payload) { sent.push(payload) },
    close() { for (const cb of closeListeners) cb() },
    onMessage(cb) {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    onClose(cb) {
      closeListeners.add(cb)
      return () => { closeListeners.delete(cb) }
    },
  }
  return {
    ws,
    sent,
    emit(msg: unknown) {
      const text = JSON.stringify(msg)
      for (const cb of listeners) cb(text)
    },
  }
}

describe('Tiny Explorer LAN QR & CDP Adapter (ADR-0037 Phase 4B)', () => {
  test('builds tiny://explorer deep link and renders compact terminal QR art', () => {
    const deepLink = buildExplorerDeepLink('http://192.168.1.42:5189/', 'local')
    expect(deepLink).toBe(
      'tiny://explorer?manifest=http%3A%2F%2F192.168.1.42%3A5189%2Fruntime%2Fapps%2Flocal%2Fgenerated%2Fmanifest.json&ws=ws%3A%2F%2F192.168.1.42%3A5189%2F__tiny_dev%2Fws',
    )
    const qr = renderTerminalQr(deepLink)
    const lines = qr.split('\n')
    expect(lines.length).toBeGreaterThan(15)
    expect(qr).toContain('█')
    expect(qr).toContain('▀')
  })

  test('exposes CDP discovery metadata, dual-thread targets, and Tracing bridge', async () => {
    const cdp = new TinyCdpAdapter(() => ({
      httpOrigin: 'http://127.0.0.1:5189',
      wsOrigin: 'ws://127.0.0.1:5189',
      title: 'Demo App',
    }))

    expect(cdp.versionJson()).toMatchObject({
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: 'ws://127.0.0.1:5189/devtools/page/local',
    })
    const targets = cdp.listJson()
    expect(targets).toHaveLength(1)
    expect(targets[0]).toMatchObject({ id: 'local', title: 'Demo App', type: 'page' })

    cdp.setBridgeClient({
      async sendCdpCommand(method) {
        if (method === 'Tracing.end') {
          return { traceEvents: [{ name: 'setData', ph: 'X', ts: 1000, dur: 200 }] }
        }
        return { ok: true }
      },
    })

    const { ws, sent, emit } = createFakeWs()
    cdp.attachCdpSocket(ws)

    emit({ id: 1, method: 'Target.getTargets' })
    emit({ id: 2, method: 'Tracing.end' })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const targetsReply = sent.find((m) => (m as { id?: number }).id === 1) as {
      result?: { targetInfos?: Array<{ targetId: string }> }
    }
    expect(targetsReply?.result?.targetInfos?.map((t) => t.targetId)).toEqual([
      'tiny-service',
      'tiny-render',
    ])

    expect(sent.some((m) => (m as { method?: string }).method === 'Tracing.dataCollected')).toBe(true)
    expect(sent.some((m) => (m as { method?: string }).method === 'Tracing.tracingComplete')).toBe(true)
    cdp.closeAll()
  })
})
