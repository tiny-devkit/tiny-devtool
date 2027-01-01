//! Headless Flutter Embedder (`flutter_embedder.h`) + double-buffered shared memory
//! transport + macOS JSCore UI-thread Worklet engine for Tiny Desktop DevTools (ADR-0036 / ADR-0039).

pub mod c_api;
pub mod flutter_abi;
pub mod jscore_worklet;
#[cfg(not(test))]
pub mod napi;
pub mod session;
pub mod shared_frame;

// Ensure `tiny_skyline_*` symbols are linked into the same desktop cdylib so Dart AOT
// loaded inside the Flutter embedder resolves them via `DynamicLibrary.process()`.
pub extern crate tiny_skyline_ffi;

pub const TINY_DESKTOP_EMBEDDER_OK: i32 = 0;
pub const TINY_DESKTOP_EMBEDDER_ERR_INVALID: i32 = -1;
pub const TINY_DESKTOP_EMBEDDER_ERR_NOT_FOUND: i32 = -2;
pub const TINY_DESKTOP_EMBEDDER_ERR_LOAD: i32 = -3;
pub const TINY_DESKTOP_EMBEDDER_ERR_ENGINE: i32 = -4;

pub use c_api::*;
pub use session::DesktopEmbedderSession;
