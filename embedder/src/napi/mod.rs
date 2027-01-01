//! Zero-dependency Node-API (N-API v8) `.node` addon entrypoint for Node.js & Electron.
//!
//! Exposes `tiny_desktop_embedder_*`, `tiny_skyline_page_*`, `tiny_skyline_worklet_*`,
//! and `compileCssBincode` directly to `desktop/` (`utilityProcess`) and
//! `cli/` without any external N-API crate or Node/Electron V8 ABI coupling.

mod embedder;
mod page;
mod sys;
mod worklet;

use std::ptr;

use sys::{napi_env, napi_get_undefined, napi_value};

#[cfg(unix)]
unsafe fn promote_self_to_rtld_global() {
    #[repr(C)]
    struct DlInfo {
        dli_fname: *const std::ffi::c_char,
        dli_fbase: *mut std::ffi::c_void,
        dli_sname: *const std::ffi::c_char,
        dli_saddr: *mut std::ffi::c_void,
    }
    extern "C" {
        fn dladdr(addr: *const std::ffi::c_void, info: *mut DlInfo) -> i32;
        fn dlopen(filename: *const std::ffi::c_char, flags: i32) -> *mut std::ffi::c_void;
    }
    const RTLD_NOW: i32 = 0x2;
    const RTLD_GLOBAL: i32 = 0x8;
    let mut info = std::mem::zeroed::<DlInfo>();
    if dladdr(napi_register_module_v1 as *const std::ffi::c_void, &mut info) != 0
        && !info.dli_fname.is_null()
    {
        let _ = dlopen(info.dli_fname, RTLD_NOW | RTLD_GLOBAL);
    }
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(
    env: napi_env,
    exports: napi_value,
) -> napi_value {
    #[cfg(unix)]
    promote_self_to_rtld_global();

    if exports.is_null() {
        let mut undef = ptr::null_mut();
        let _ = napi_get_undefined(env, &mut undef);
        return undef;
    }
    embedder::register(env, exports);
    page::register(env, exports);
    worklet::register(env, exports);
    exports
}
