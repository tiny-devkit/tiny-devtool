import crypto from 'node:crypto'
import type http from 'node:http'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export type WsConnection = {
  readonly id: string
  send(text: string): void
  sendJson(payload: unknown): void
  close(code?: number): void
  onMessage(listener: (text: string) => void): () => void
  onClose(listener: () => void): () => void
}

let nextWsId = 0

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

/**
 * Upgrade an HTTP request into a zero-dependency RFC 6455 WebSocket connection.
 * Used by both `/__tiny_dev/ws` (HMR/Explorer/Diagnostics) and `/devtools/page/<id>` (CDP).
 */
export function acceptWebSocket(
  request: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
): WsConnection | null {
  const key = request.headers['sec-websocket-key']
  if (typeof key !== 'string' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return null
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )

  const id = `ws-${++nextWsId}`
  const messageListeners = new Set<(text: string) => void>()
  const closeListeners = new Set<() => void>()
  let closed = false
  let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)

  const notifyClose = (): void => {
    if (closed) return
    closed = true
    for (const cb of [...closeListeners]) {
      try { cb() } catch { /* ignore */ }
    }
    closeListeners.clear()
    messageListeners.clear()
  }

  const sendRaw = (opcode: number, data: Buffer): void => {
    if (closed || socket.destroyed) return
    try {
      socket.write(encodeFrame(opcode, data))
    } catch {
      notifyClose()
    }
  }

  const drainFrames = (): void => {
    while (buffer.length >= 2) {
      const b0 = buffer[0]!
      const b1 = buffer[1]!
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        const bigLen = buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(64 * 1024 * 1024)) {
          socket.destroy()
          notifyClose()
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }
      const maskLen = masked ? 4 : 0
      if (buffer.length < offset + maskLen + payloadLen) return

      const mask = masked ? buffer.subarray(offset, offset + 4) : null
      const payloadStart = offset + maskLen
      const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen))
      buffer = buffer.subarray(payloadStart + payloadLen)

      if (mask) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ mask[i & 3]!
        }
      }

      if (opcode === 0x08) {
        // Close frame
        sendRaw(0x08, Buffer.alloc(0))
        socket.end()
        notifyClose()
        return
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        sendRaw(0x0a, payload)
        continue
      }
      if (opcode === 0x01 || opcode === 0x00) {
        const text = payload.toString('utf8')
        for (const cb of [...messageListeners]) {
          try { cb(text) } catch { /* ignore */ }
        }
      }
    }
  }

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk])
    drainFrames()
  })
  socket.on('close', notifyClose)
  socket.on('error', notifyClose)
  if (buffer.length > 0) drainFrames()

  return {
    id,
    send(text: string) {
      sendRaw(0x01, Buffer.from(text, 'utf8'))
    },
    sendJson(payload: unknown) {
      sendRaw(0x01, Buffer.from(JSON.stringify(payload), 'utf8'))
    },
    close(code = 1000) {
      if (closed) return
      const closeBuf = Buffer.alloc(2)
      closeBuf.writeUInt16BE(code, 0)
      sendRaw(0x08, closeBuf)
      socket.end()
      notifyClose()
    },
    onMessage(listener) {
      messageListeners.add(listener)
      return () => { messageListeners.delete(listener) }
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => { closeListeners.delete(listener) }
    },
  }
}
