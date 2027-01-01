//! Double-buffered ping-pong RGBA8888 shared frame buffer (ADR-0036 Phase 4).
//!
//! Written by Flutter's Raster thread (`surface_present_callback`) and read by
//! Electron Renderer's preload `PersistentShmFrameReader`. On Unix, the backing
//! file is `mmap(MAP_SHARED)`-mapped so `publish_rgba` performs a single memcpy
//! directly into shared memory with zero `seek`/`write` syscalls and zero extra
//! pixel buffer copies.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{fence, AtomicU32, Ordering};

pub const SHARED_FRAME_MAGIC: [u8; 4] = *b"TSFM";
pub const SHARED_FRAME_VERSION: u32 = 1;
pub const SHARED_FRAME_HEADER_BYTES: usize = 24;

/// Decoded snapshot metadata returned by `copy_latest_frame`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameCopyResult {
    pub frame_id: u32,
    pub width: u32,
    pub height: u32,
    pub bytes_written: usize,
    pub updated: bool,
}

#[cfg(unix)]
mod unix_mmap {
    use std::ffi::c_void;
    use std::fs::File;
    use std::os::fd::AsRawFd;
    use std::ptr;

    const PROT_READ: i32 = 0x1;
    const PROT_WRITE: i32 = 0x2;
    const MAP_SHARED: i32 = 0x1;
    const MAP_FAILED: *mut c_void = !0usize as *mut c_void;

    extern "C" {
        fn mmap(
            addr: *mut c_void,
            len: usize,
            prot: i32,
            flags: i32,
            fd: i32,
            offset: i64,
        ) -> *mut c_void;
        fn munmap(addr: *mut c_void, len: usize) -> i32;
    }

    pub struct MappedFile {
        ptr: *mut u8,
        len: usize,
        _file: File,
    }

    // SAFETY: Access to the write slot and header is synchronized via ping-pong
    // slot alternation + `Release`/`Acquire` atomics and the publish mutex.
    unsafe impl Send for MappedFile {}
    unsafe impl Sync for MappedFile {}

    impl MappedFile {
        pub fn map(file: File, len: usize) -> std::io::Result<Self> {
            let raw = unsafe {
                mmap(
                    ptr::null_mut(),
                    len,
                    PROT_READ | PROT_WRITE,
                    MAP_SHARED,
                    file.as_raw_fd(),
                    0,
                )
            };
            if raw == MAP_FAILED || raw.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Self {
                ptr: raw as *mut u8,
                len,
                _file: file,
            })
        }

        pub fn as_ptr(&self) -> *const u8 {
            self.ptr
        }

        pub fn as_mut_ptr(&self) -> *mut u8 {
            self.ptr
        }

        pub fn len(&self) -> usize {
            self.len
        }
    }

    impl Drop for MappedFile {
        fn drop(&mut self) {
            if !self.ptr.is_null() && self.len > 0 {
                unsafe {
                    munmap(self.ptr as *mut c_void, self.len);
                }
                self.ptr = ptr::null_mut();
                self.len = 0;
            }
        }
    }
}

enum FrameStorage {
    #[cfg(unix)]
    Mapped(unix_mmap::MappedFile),
    Heap([std::sync::Mutex<Vec<u8>>; 2]),
}

/// Lock-free double-buffered RGBA8888 frame transport.
pub struct SharedFrameBuffer {
    capacity_bytes_per_slot: usize,
    frame_id: AtomicU32,
    active_slot: AtomicU32,
    width: AtomicU32,
    height: AtomicU32,
    storage: FrameStorage,
    backing_path: Option<PathBuf>,
}

impl SharedFrameBuffer {
    pub fn new(max_width: u32, max_height: u32, backing_path: Option<PathBuf>) -> Self {
        let mut cap = (max_width.max(1) as usize)
            .saturating_mul(max_height.max(1) as usize)
            .saturating_mul(4);
        if let Some(path) = &backing_path {
            if let Ok(meta) = std::fs::metadata(path) {
                let len = meta.len() as usize;
                if len > SHARED_FRAME_HEADER_BYTES {
                    let existing_slot = (len - SHARED_FRAME_HEADER_BYTES) / 2;
                    if existing_slot > cap {
                        cap = existing_slot;
                    }
                }
            }
        }

        #[cfg(unix)]
        let storage = if let Some(path) = &backing_path {
            match init_backing_file(path, cap).and_then(|file| {
                let total = SHARED_FRAME_HEADER_BYTES + cap * 2;
                unix_mmap::MappedFile::map(file, total)
            }) {
                Ok(mapped) => FrameStorage::Mapped(mapped),
                Err(_) => FrameStorage::Heap([
                    std::sync::Mutex::new(vec![0u8; cap]),
                    std::sync::Mutex::new(vec![0u8; cap]),
                ]),
            }
        } else {
            FrameStorage::Heap([
                std::sync::Mutex::new(vec![0u8; cap]),
                std::sync::Mutex::new(vec![0u8; cap]),
            ])
        };

        #[cfg(not(unix))]
        let storage = FrameStorage::Heap([
            std::sync::Mutex::new(vec![0u8; cap]),
            std::sync::Mutex::new(vec![0u8; cap]),
        ]);

        Self {
            capacity_bytes_per_slot: cap,
            frame_id: AtomicU32::new(0),
            active_slot: AtomicU32::new(0),
            width: AtomicU32::new(0),
            height: AtomicU32::new(0),
            storage,
            backing_path,
        }
    }

    pub fn backing_path(&self) -> Option<&Path> {
        self.backing_path.as_deref()
    }

    pub fn current_frame_id(&self) -> u32 {
        self.frame_id.load(Ordering::Acquire)
    }

    /// Write one rasterized frame (handles arbitrary `row_bytes >= width * 4` stride).
    pub fn publish_rgba(&self, src: &[u8], width: u32, height: u32, row_bytes: usize) -> u32 {
        let w = width as usize;
        let h = height as usize;
        let tight_row = w.saturating_mul(4);
        let needed = tight_row.saturating_mul(h);
        if needed == 0 || row_bytes < tight_row || src.len() < row_bytes.saturating_mul(h) {
            return self.current_frame_id();
        }

        let current_slot = self.active_slot.load(Ordering::Acquire) as usize & 1;
        let write_slot = 1 - current_slot;
        let next_id = self.frame_id.load(Ordering::Acquire).saturating_add(1);

        match &self.storage {
            #[cfg(unix)]
            FrameStorage::Mapped(mapped) => {
                if needed > self.capacity_bytes_per_slot {
                    return self.current_frame_id();
                }
                let pixel_off =
                    SHARED_FRAME_HEADER_BYTES + write_slot * self.capacity_bytes_per_slot;
                if pixel_off + needed > mapped.len() {
                    return self.current_frame_id();
                }
                unsafe {
                    let dst_base = mapped.as_mut_ptr().add(pixel_off);
                    if row_bytes == tight_row {
                        ptr::copy_nonoverlapping(src.as_ptr(), dst_base, needed);
                    } else {
                        for y in 0..h {
                            ptr::copy_nonoverlapping(
                                src.as_ptr().add(y * row_bytes),
                                dst_base.add(y * tight_row),
                                tight_row,
                            );
                        }
                    }
                    // Ensure pixel writes are globally visible before publishing header.
                    fence(Ordering::Release);
                    let header = encode_shared_header(next_id, write_slot as u32, width, height);
                    ptr::copy_nonoverlapping(header.as_ptr(), mapped.as_mut_ptr(), header.len());
                }
            }
            FrameStorage::Heap(slots) => {
                if let Ok(mut dst) = slots[write_slot].lock() {
                    if dst.len() < needed {
                        dst.resize(needed, 0);
                    }
                    if row_bytes == tight_row {
                        dst[..needed].copy_from_slice(&src[..needed]);
                    } else {
                        for y in 0..h {
                            let src_off = y * row_bytes;
                            let dst_off = y * tight_row;
                            dst[dst_off..dst_off + tight_row]
                                .copy_from_slice(&src[src_off..src_off + tight_row]);
                        }
                    }
                }
            }
        }

        self.width.store(width, Ordering::Release);
        self.height.store(height, Ordering::Release);
        self.active_slot.store(write_slot as u32, Ordering::Release);
        self.frame_id.store(next_id, Ordering::Release);
        next_id
    }

    /// Copy the latest published RGBA frame into `dst` if `frame_id != last_frame_id`.
    pub fn copy_latest_frame(&self, last_frame_id: u32, dst: &mut [u8]) -> FrameCopyResult {
        let fid = self.frame_id.load(Ordering::Acquire);
        let w = self.width.load(Ordering::Acquire);
        let h = self.height.load(Ordering::Acquire);
        if fid == 0 || fid == last_frame_id {
            return FrameCopyResult {
                frame_id: fid,
                width: w,
                height: h,
                bytes_written: 0,
                updated: false,
            };
        }
        let slot_idx = self.active_slot.load(Ordering::Acquire) as usize & 1;
        let needed = (w as usize).saturating_mul(h as usize).saturating_mul(4);
        match &self.storage {
            #[cfg(unix)]
            FrameStorage::Mapped(mapped) => {
                let pixel_off =
                    SHARED_FRAME_HEADER_BYTES + slot_idx * self.capacity_bytes_per_slot;
                let avail = mapped.len().saturating_sub(pixel_off);
                let to_copy = needed.min(avail).min(dst.len());
                unsafe {
                    ptr::copy_nonoverlapping(
                        mapped.as_ptr().add(pixel_off),
                        dst.as_mut_ptr(),
                        to_copy,
                    );
                }
                FrameCopyResult {
                    frame_id: fid,
                    width: w,
                    height: h,
                    bytes_written: to_copy,
                    updated: true,
                }
            }
            FrameStorage::Heap(slots) => {
                if let Ok(src) = slots[slot_idx].lock() {
                    let to_copy = needed.min(src.len()).min(dst.len());
                    dst[..to_copy].copy_from_slice(&src[..to_copy]);
                    FrameCopyResult {
                        frame_id: fid,
                        width: w,
                        height: h,
                        bytes_written: to_copy,
                        updated: true,
                    }
                } else {
                    FrameCopyResult {
                        frame_id: fid,
                        width: w,
                        height: h,
                        bytes_written: 0,
                        updated: false,
                    }
                }
            }
        }
    }
}

fn init_backing_file(path: &Path, capacity_bytes_per_slot: usize) -> std::io::Result<File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let total = SHARED_FRAME_HEADER_BYTES + capacity_bytes_per_slot * 2;
    let mut f = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(true)
        .open(path)?;
    let header = encode_shared_header(0, 0, 0, 0);
    f.write_all(&header)?;
    f.set_len(total as u64)?;
    Ok(f)
}

pub fn encode_shared_header(
    frame_id: u32,
    active_slot: u32,
    width: u32,
    height: u32,
) -> [u8; SHARED_FRAME_HEADER_BYTES] {
    let mut out = [0u8; SHARED_FRAME_HEADER_BYTES];
    out[0..4].copy_from_slice(&SHARED_FRAME_MAGIC);
    out[4..8].copy_from_slice(&SHARED_FRAME_VERSION.to_le_bytes());
    out[8..12].copy_from_slice(&frame_id.to_le_bytes());
    out[12..16].copy_from_slice(&active_slot.to_le_bytes());
    out[16..20].copy_from_slice(&width.to_le_bytes());
    out[20..24].copy_from_slice(&height.to_le_bytes());
    out
}

/// Reader utility matching Electron preload's cross-process frame reader.
pub fn read_backing_file_frame(
    path: &Path,
    slot_capacity: usize,
) -> std::io::Result<(u32, u32, u32, Vec<u8>)> {
    let mut f = File::open(path)?;
    let mut hdr = [0u8; SHARED_FRAME_HEADER_BYTES];
    f.read_exact(&mut hdr)?;
    if hdr[0..4] != SHARED_FRAME_MAGIC {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "invalid TSFM header",
        ));
    }
    let frame_id = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
    let active_slot = u32::from_le_bytes([hdr[12], hdr[13], hdr[14], hdr[15]]);
    let width = u32::from_le_bytes([hdr[16], hdr[17], hdr[18], hdr[19]]);
    let height = u32::from_le_bytes([hdr[20], hdr[21], hdr[22], hdr[23]]);
    let pixel_len = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    let slot_stride = slot_capacity.max(pixel_len);
    let off = SHARED_FRAME_HEADER_BYTES + (active_slot as usize & 1) * slot_stride;
    f.seek(SeekFrom::Start(off as u64))?;
    let mut pixels = vec![0u8; pixel_len];
    f.read_exact(&mut pixels)?;
    Ok((frame_id, width, height, pixels))
}
