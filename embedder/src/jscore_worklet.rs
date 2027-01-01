//! macOS `JavaScriptCore.framework` synchronous UI-thread Worklet engine (ADR-0039).
//!
//! Runs compiled `'worklet'` functions directly on Flutter's `io.flutter.ui` thread
//! inside `tiny_skyline_begin_frame` and `tiny_skyline_dispatch_event` with zero
//! cross-thread IPC or Node V8 isolate contention, matching `tiny-ios`'s
//! `SkylineWorkletJSCoreEngine` 1:1.

use std::ffi::{c_char, c_void, CString};
use std::ptr;
use std::slice;
use std::sync::Mutex;

use tiny_skyline_ffi::{
    tiny_skyline_alloc_zeroed, TINY_SKYLINE_ERR_DECODE, TINY_SKYLINE_ERR_INVALID_ARG,
    TINY_SKYLINE_ERR_LOCK, TINY_SKYLINE_OK,
};

#[cfg(target_os = "macos")]
mod ffi {
    use std::ffi::{c_char, c_void};

    pub type JSGlobalContextRef = *mut c_void;
    pub type JSContextRef = *mut c_void;
    pub type JSObjectRef = *mut c_void;
    pub type JSValueRef = *const c_void;
    pub type JSStringRef = *mut c_void;
    pub type JSClassRef = *const c_void;

    extern "C" {
        pub fn JSGlobalContextCreate(global_object_class: JSClassRef) -> JSGlobalContextRef;
        pub fn JSGlobalContextRelease(ctx: JSGlobalContextRef);
        pub fn JSContextGetGlobalObject(ctx: JSContextRef) -> JSObjectRef;
        pub fn JSStringCreateWithUTF8CString(string: *const c_char) -> JSStringRef;
        pub fn JSStringRelease(string: JSStringRef);
        pub fn JSStringGetMaximumUTF8CStringSize(string: JSStringRef) -> usize;
        pub fn JSStringGetUTF8CString(
            string: JSStringRef,
            buffer: *mut c_char,
            buffer_size: usize,
        ) -> usize;
        pub fn JSEvaluateScript(
            ctx: JSContextRef,
            script: JSStringRef,
            this_object: JSObjectRef,
            source_url: JSStringRef,
            starting_line_number: i32,
            exception: *mut JSValueRef,
        ) -> JSValueRef;
        pub fn JSObjectGetProperty(
            ctx: JSContextRef,
            object: JSObjectRef,
            property_name: JSStringRef,
            exception: *mut JSValueRef,
        ) -> JSValueRef;
        pub fn JSValueIsObject(ctx: JSContextRef, value: JSValueRef) -> bool;
        pub fn JSValueToObject(
            ctx: JSContextRef,
            value: JSValueRef,
            exception: *mut JSValueRef,
        ) -> JSObjectRef;
        pub fn JSObjectIsFunction(ctx: JSContextRef, object: JSObjectRef) -> bool;
        pub fn JSValueMakeString(ctx: JSContextRef, string: JSStringRef) -> JSValueRef;
        pub fn JSObjectCallAsFunction(
            ctx: JSContextRef,
            object: JSObjectRef,
            this_object: JSObjectRef,
            argument_count: usize,
            arguments: *const JSValueRef,
            exception: *mut JSValueRef,
        ) -> JSValueRef;
        pub fn JSValueIsString(ctx: JSContextRef, value: JSValueRef) -> bool;
        pub fn JSValueToStringCopy(
            ctx: JSContextRef,
            value: JSValueRef,
            exception: *mut JSValueRef,
        ) -> JSStringRef;
    }
}

const WORKLET_BOOTSTRAP_JS: &str = r#"
globalThis._WORKLET = true;
globalThis.__tinyWorkletCache = Object.create(null);
globalThis.__tinyWrapClosure = function(obj, updates) {
  if (!obj || typeof obj !== 'object') return obj;
  if (typeof obj.__tinySharedId === 'number') {
    var sid = obj.__tinySharedId;
    var current = obj.value;
    var proxy = { __tinySharedId: sid };
    Object.defineProperty(proxy, 'value', {
      enumerable: true,
      get: function() { return current; },
      set: function(next) { current = next; updates[String(sid)] = next; }
    });
    return proxy;
  }
  if (Array.isArray(obj)) {
    return obj.map(function(item) { return globalThis.__tinyWrapClosure(item, updates); });
  }
  var out = {};
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    out[keys[i]] = globalThis.__tinyWrapClosure(obj[keys[i]], updates);
  }
  return out;
};
globalThis.__tinyEvalWorklet = function(hash, code, closureJson) {
  var cacheKey = (hash && hash !== '0') ? hash : code;
  var entry = globalThis.__tinyWorkletCache[cacheKey];
  if (!entry || entry.code !== code) {
    var fn = new Function('jsThis', 'evt', 'return (' + code + ').call(jsThis, evt);');
    entry = { code: code, fn: fn };
    globalThis.__tinyWorkletCache[cacheKey] = entry;
  }
  var parsed = closureJson ? JSON.parse(closureJson) : {};
  var updates = {};
  if (parsed && typeof parsed === 'object' && 'event' in parsed && 'closure' in parsed) {
    var wrapped = globalThis.__tinyWrapClosure(parsed.closure, updates);
    var rawEvt = (parsed.event && typeof parsed.event === 'object') ? parsed.event : {};
    var evtArg = Object.assign({ detail: rawEvt }, rawEvt);
    var res = entry.fn({ _closure: wrapped }, evtArg);
    if (Object.keys(updates).length > 0) {
      return JSON.stringify({ sharedUpdates: updates });
    }
    return (res && typeof res === 'object') ? JSON.stringify(res) : '';
  }
  var result = entry.fn({ _closure: globalThis.__tinyWrapClosure(parsed, updates) }, undefined);
  return (result && typeof result === 'object') ? JSON.stringify(result) : '';
};
"#;

#[cfg(target_os = "macos")]
struct JsCoreInner {
    ctx: ffi::JSGlobalContextRef,
    eval_fn_name: ffi::JSStringRef,
}

#[cfg(target_os = "macos")]
unsafe impl Send for JsCoreInner {}

pub struct MacJSCoreWorkletEngine {
    #[cfg(target_os = "macos")]
    inner: Mutex<Option<JsCoreInner>>,
}

impl Default for MacJSCoreWorkletEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl MacJSCoreWorkletEngine {
    pub fn new() -> Self {
        #[cfg(target_os = "macos")]
        unsafe {
            let ctx = ffi::JSGlobalContextCreate(ptr::null());
            if ctx.is_null() {
                return Self {
                    inner: Mutex::new(None),
                };
            }
            let c_boot = CString::new(WORKLET_BOOTSTRAP_JS).unwrap();
            let js_boot = ffi::JSStringCreateWithUTF8CString(c_boot.as_ptr());
            let mut exc: ffi::JSValueRef = ptr::null();
            let _ = ffi::JSEvaluateScript(ctx, js_boot, ptr::null_mut(), ptr::null_mut(), 1, &mut exc);
            ffi::JSStringRelease(js_boot);

            let c_fn = CString::new("__tinyEvalWorklet").unwrap();
            let eval_fn_name = ffi::JSStringCreateWithUTF8CString(c_fn.as_ptr());
            Self {
                inner: Mutex::new(Some(JsCoreInner { ctx, eval_fn_name })),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = WORKLET_BOOTSTRAP_JS;
            Self {}
        }
    }

    pub fn evaluate(&self, hash: u64, code: &str, closure_json: &str) -> Option<String> {
        #[cfg(target_os = "macos")]
        unsafe {
            let guard = self.inner.lock().ok()?;
            let state = guard.as_ref()?;
            let ctx = state.ctx;
            let global = ffi::JSContextGetGlobalObject(ctx);
            let mut exc: ffi::JSValueRef = ptr::null();
            let fn_val = ffi::JSObjectGetProperty(ctx, global, state.eval_fn_name, &mut exc);
            if !exc.is_null() || fn_val.is_null() || !ffi::JSValueIsObject(ctx, fn_val) {
                return None;
            }
            let fn_obj = ffi::JSValueToObject(ctx, fn_val, &mut exc);
            if !exc.is_null() || fn_obj.is_null() || !ffi::JSObjectIsFunction(ctx, fn_obj) {
                return None;
            }

            let js_hash = make_js_string(&hash.to_string());
            let js_code = make_js_string(code);
            let js_closure = make_js_string(closure_json);
            let args = [
                ffi::JSValueMakeString(ctx, js_hash),
                ffi::JSValueMakeString(ctx, js_code),
                ffi::JSValueMakeString(ctx, js_closure),
            ];
            let res = ffi::JSObjectCallAsFunction(ctx, fn_obj, global, 3, args.as_ptr(), &mut exc);
            ffi::JSStringRelease(js_hash);
            ffi::JSStringRelease(js_code);
            ffi::JSStringRelease(js_closure);

            if !exc.is_null() || res.is_null() || !ffi::JSValueIsString(ctx, res) {
                return None;
            }
            let out = js_value_to_rust_string(ctx, res);
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (hash, code, closure_json);
            None
        }
    }
}

#[cfg(target_os = "macos")]
unsafe fn make_js_string(s: &str) -> ffi::JSStringRef {
    let clean = if s.as_bytes().contains(&0) {
        CString::new(s.replace('\0', "")).unwrap_or_else(|_| CString::new("").unwrap())
    } else {
        CString::new(s).unwrap_or_else(|_| CString::new("").unwrap())
    };
    ffi::JSStringCreateWithUTF8CString(clean.as_ptr())
}

#[cfg(target_os = "macos")]
unsafe fn js_value_to_rust_string(ctx: ffi::JSContextRef, val: ffi::JSValueRef) -> String {
    let mut exc: ffi::JSValueRef = ptr::null();
    let js_str = ffi::JSValueToStringCopy(ctx, val, &mut exc);
    if !exc.is_null() || js_str.is_null() {
        return String::new();
    }
    let max_size = ffi::JSStringGetMaximumUTF8CStringSize(js_str);
    if max_size <= 1 {
        ffi::JSStringRelease(js_str);
        return String::new();
    }
    let mut buf = vec![0u8; max_size];
    let written = ffi::JSStringGetUTF8CString(js_str, buf.as_mut_ptr() as *mut c_char, max_size);
    ffi::JSStringRelease(js_str);
    if written <= 1 {
        return String::new();
    }
    // `written` includes the trailing NUL terminator.
    let nul_pos = buf[..written]
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(written - 1);
    String::from_utf8_lossy(&buf[..nul_pos]).into_owned()
}

impl Drop for MacJSCoreWorkletEngine {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        unsafe {
            if let Ok(mut guard) = self.inner.lock() {
                if let Some(state) = guard.take() {
                    ffi::JSStringRelease(state.eval_fn_name);
                    ffi::JSGlobalContextRelease(state.ctx);
                }
            }
        }
    }
}

/// C ABI trampoline passed directly to `tiny_skyline_worklet_register_eval_callback`.
pub unsafe extern "C" fn mac_jscore_worklet_eval_trampoline(
    worklet_hash: u64,
    code_ptr: *const u8,
    code_len: usize,
    closure_ptr: *const u8,
    closure_len: usize,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
    user_data: *mut c_void,
) -> i32 {
    let _ = c_char::default();
    if user_data.is_null() || out_ptr.is_null() || out_len.is_null() {
        return TINY_SKYLINE_ERR_INVALID_ARG;
    }
    let engine = &*(user_data as *const MacJSCoreWorkletEngine);
    let code = if !code_ptr.is_null() && code_len > 0 {
        std::str::from_utf8(slice::from_raw_parts(code_ptr, code_len)).unwrap_or("")
    } else {
        ""
    };
    let closure = if !closure_ptr.is_null() && closure_len > 0 {
        std::str::from_utf8(slice::from_raw_parts(closure_ptr, closure_len)).unwrap_or("{}")
    } else {
        "{}"
    };
    let Some(result_json) = engine.evaluate(worklet_hash, code, closure) else {
        *out_ptr = ptr::null_mut();
        *out_len = 0;
        return TINY_SKYLINE_ERR_DECODE;
    };
    let bytes = result_json.as_bytes();
    let native_buf = tiny_skyline_alloc_zeroed(bytes.len());
    if native_buf.is_null() {
        *out_ptr = ptr::null_mut();
        *out_len = 0;
        return TINY_SKYLINE_ERR_LOCK;
    }
    ptr::copy_nonoverlapping(bytes.as_ptr(), native_buf, bytes.len());
    *out_ptr = native_buf;
    *out_len = bytes.len();
    TINY_SKYLINE_OK
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn mac_jscore_evaluates_style_mappers_and_reactive_shared_value_events() {
        let engine = MacJSCoreWorkletEngine::new();
        let style_json = engine
            .evaluate(
                1001,
                "function _f(){ const { x } = this._closure; return { opacity: x.value * 0.5, transform: 'translateX(' + (x.value * 100) + 'px)' }; }",
                r#"{"x":{"value":0.8}}"#,
            )
            .expect("style mapper result");
        assert!(style_json.contains(r#""opacity":0.4"#), "got {style_json}");
        assert!(
            style_json.contains(r#""transform":"translateX(80px)""#),
            "got {style_json}"
        );

        let evt_json = engine
            .evaluate(
                777,
                "function(evt){ this._closure.sv.value = evt.detail.scrollTop * 2; }",
                r#"{"closure":{"sv":{"__tinySharedId":9,"value":0}},"event":{"scrollTop":42}}"#,
            )
            .expect("reactive event worklet result");
        assert_eq!(evt_json, r#"{"sharedUpdates":{"9":84}}"#);
    }
}
