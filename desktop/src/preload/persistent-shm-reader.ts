import fs from 'node:fs'
import {
  SHARED_FRAME_HEADER_BYTES,
  decodeSharedFrameHeader,
  type DesktopCopiedFrame,
} from '../shared/protocol.js'

/**
 * Persistent file-descriptor reader for `"TSFM"` double-buffered shared memory files.
 *
 * Keeps a single read-only `fd` and an exact-frame-sized `Uint8Array` open per active
 * `shmPath` so 60/120fps WebGL texture uploads avoid per-frame `fs.openSync`/`fs.closeSync`
 * syscalls and never clone oversized slot-capacity staging buffers across `contextBridge`
 * (ADR-0039).
 */
export class PersistentShmFrameReader {
  private currentPath = ''
  private fd: number | null = null
  private readonly headerBuf = new Uint8Array(SHARED_FRAME_HEADER_BYTES)
  private pixelBuf = new Uint8Array(0)

  readLatest(
    shmPath: string,
    slotCapacityBytes: number,
    lastFrameId: number,
  ): DesktopCopiedFrame {
    const fd = this.ensureOpen(shmPath)
    if (fd === null) {
      return { updated: false, frameId: lastFrameId, width: 0, height: 0, bytesWritten: 0 }
    }
    try {
      const hdrRead = fs.readSync(fd, this.headerBuf, 0, SHARED_FRAME_HEADER_BYTES, 0)
      if (hdrRead < SHARED_FRAME_HEADER_BYTES) {
        return { updated: false, frameId: lastFrameId, width: 0, height: 0, bytesWritten: 0 }
      }
      const header = decodeSharedFrameHeader(this.headerBuf)
      if (!header || header.frameId === 0 || header.frameId === lastFrameId) {
        return {
          updated: false,
          frameId: header?.frameId ?? lastFrameId,
          width: header?.width ?? 0,
          height: header?.height ?? 0,
          bytesWritten: 0,
        }
      }
      const needed = header.width * header.height * 4
      if (needed <= 0) {
        return {
          updated: false,
          frameId: header.frameId,
          width: header.width,
          height: header.height,
          bytesWritten: 0,
        }
      }
      // Allocate an exact-sized backing ArrayBuffer so Electron's contextBridge
      // only copies the active frame bytes (e.g. 4.65 MB) instead of the full
      // preallocated slot capacity (11.5 MB).
      if (this.pixelBuf.byteLength !== needed) {
        this.pixelBuf = new Uint8Array(needed)
      }
      const effectiveStride = Math.max(slotCapacityBytes, needed)
      const pixelOffset = SHARED_FRAME_HEADER_BYTES + header.activeSlot * effectiveStride
      const bytesWritten = fs.readSync(fd, this.pixelBuf, 0, needed, pixelOffset)
      return {
        updated: true,
        frameId: header.frameId,
        width: header.width,
        height: header.height,
        bytesWritten,
        pixels: bytesWritten === needed ? this.pixelBuf : this.pixelBuf.subarray(0, bytesWritten),
      }
    } catch {
      this.close()
      return { updated: false, frameId: lastFrameId, width: 0, height: 0, bytesWritten: 0 }
    }
  }

  close(): void {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd)
      } catch {
        // Ignore teardown race.
      }
      this.fd = null
    }
    this.currentPath = ''
    this.pixelBuf = new Uint8Array(0)
  }

  private ensureOpen(shmPath: string): number | null {
    if (!shmPath) return null
    if (this.fd !== null && this.currentPath === shmPath) {
      return this.fd
    }
    this.close()
    try {
      this.fd = fs.openSync(shmPath, 'r')
      this.currentPath = shmPath
      return this.fd
    } catch {
      return null
    }
  }
}

const defaultReader = new PersistentShmFrameReader()

export function copyLatestFrameFromShmFile(
  shmPath: string,
  slotCapacityBytes: number,
  lastFrameId: number,
): DesktopCopiedFrame {
  return defaultReader.readLatest(shmPath, slotCapacityBytes, lastFrameId)
}

export function closeDefaultShmReader(): void {
  defaultReader.close()
}
