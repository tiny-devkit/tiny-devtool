//! N-API exports for embedder sessions, event-driven frame/host callbacks,
//! shared frame copying, CSS bincode compilation, routing, tracing, and event drains.

use std::collections::HashMap;
use std::ffi::{c_void, CString};
use std::ptr;
use std::slice;
use std::sync::{Arc, Mutex, OnceLock};

use tiny_skyline_ffi::{
    tiny_skyline_abi_version, tiny_skyline_compile_css_bincode, tiny_skyline_free_buffer,
    tiny_skyline_trace_drain_json, tiny_skyline_trace_set_enabled,
    tiny_skyline_window_drain_events_json, tiny_skyline_window_drain_sliver_requests_json,
    tiny_skyline_window_pop_page_route, tiny_skyline_window_push_page_route, TINY_SKYLINE_OK,
};

use crate::jscore_worklet::MacJSCoreWorkletEngine;
use crate::{
    set_session_frame_callback, set_session_host_event_callback,
    tiny_desktop_embedder_copy_latest_frame, tiny_desktop_embedder_create,
    tiny_desktop_embedder_destroy, tiny_desktop_embedder_resize,
    tiny_desktop_embedder_send_pointer, tiny_desktop_embedder_send_text_input,
    tiny_desktop_embedder_window_id, TINY_DESKTOP_EMBEDDER_ERR_INVALID,
};

use super::sys::{
    arg_bool, arg_bytes, arg_f64, arg_is_function, arg_string, arg_u32, export_fn, get_args,
    is_byte_typedarray, make_bool, make_buffer, make_i32, make_owned_rust_string, make_string,
    make_u32, napi_call_function, napi_call_threadsafe_function, napi_callback_info,
    napi_create_object, napi_create_threadsafe_function, napi_env, napi_get_typedarray_info,
    napi_get_undefined, napi_release_threadsafe_function, napi_set_named_property,
    napi_threadsafe_function, napi_unref_threadsafe_function, napi_value, NAPI_OK,
    NAPI_TSFN_NONBLOCKING, NAPI_TSFN_RELEASE,
};

struct FrameTsfnPayload {
    session_id: u32,
    frame_id: u32,
    width: u32,
    height: u32,
}

struct EventTsfnPayload {
    window_id: u32,
    page_id: u32,
    node_id: u32,
    event_kind: u32,
    payload: Vec<u8>,
}

static FRAME_TSFNS: OnceLock<Mutex<HashMap<u32, usize>>> = OnceLock::new();
static EVENT_TSFNS: OnceLock<Mutex<HashMap<u32, usize>>> = OnceLock::new();
static STANDALONE_WORKLET: OnceLock<MacJSCoreWorkletEngine> = OnceLock::new();

fn frame_tsfns() -> &'static Mutex<HashMap<u32, usize>> {
    FRAME_TSFNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn event_tsfns() -> &'static Mutex<HashMap<u32, usize>> {
    EVENT_TSFNS.get_or_init(|| Mutex::new(HashMap::new()))
}

unsafe fn release_session_tsfns(session_id: u32) {
    let _ = set_session_frame_callback(session_id, None);
    let _ = set_session_host_event_callback(session_id, None);
    if let Ok(mut map) = frame_tsfns().lock() {
        if let Some(addr) = map.remove(&session_id) {
            let _ = napi_release_threadsafe_function(
                addr as napi_threadsafe_function,
                NAPI_TSFN_RELEASE,
            );
        }
    }
    if let Ok(mut map) = event_tsfns().lock() {
        if let Some(addr) = map.remove(&session_id) {
            let _ = napi_release_threadsafe_function(
                addr as napi_threadsafe_function,
                NAPI_TSFN_RELEASE,
            );
        }
    }
}

unsafe extern "C" fn frame_tsfn_call_js(
    env: napi_env,
    js_cb: napi_value,
    _context: *mut c_void,
    data: *mut c_void,
) {
    if data.is_null() {
        return;
    }
    let item = Box::from_raw(data as *mut FrameTsfnPayload);
    if env.is_null() || js_cb.is_null() {
        return;
    }
    let mut undef = ptr::null_mut();
    let _ = napi_get_undefined(env, &mut undef);
    let argv = [
        make_u32(env, item.session_id),
        make_u32(env, item.frame_id),
        make_u32(env, item.width),
        make_u32(env, item.height),
    ];
    let mut ignored = ptr::null_mut();
    let _ = napi_call_function(env, undef, js_cb, argv.len(), argv.as_ptr(), &mut ignored);
}

unsafe extern "C" fn event_tsfn_call_js(
    env: napi_env,
    js_cb: napi_value,
    _context: *mut c_void,
    data: *mut c_void,
) {
    if data.is_null() {
        return;
    }
    let item = Box::from_raw(data as *mut EventTsfnPayload);
    if env.is_null() || js_cb.is_null() {
        return;
    }
    let mut undef = ptr::null_mut();
    let _ = napi_get_undefined(env, &mut undef);
    let argv = [
        make_u32(env, item.window_id),
        make_u32(env, item.page_id),
        make_u32(env, item.node_id),
        make_u32(env, item.event_kind),
        make_buffer(env, &item.payload),
    ];
    let mut ignored = ptr::null_mut();
    let _ = napi_call_function(env, undef, js_cb, argv.len(), argv.as_ptr(), &mut ignored);
}

pub unsafe fn register(env: napi_env, exports: napi_value) {
    export_fn(env, exports, "abiVersion", js_abi_version);
    export_fn(env, exports, "compileCssBincode", js_compile_css_bincode);
    export_fn(env, exports, "createSession", js_create_session);
    export_fn(env, exports, "destroySession", js_destroy_session);
    export_fn(env, exports, "windowIdOf", js_window_id_of);
    export_fn(env, exports, "resizeSession", js_resize_session);
    export_fn(env, exports, "sendPointer", js_send_pointer);
    export_fn(env, exports, "sendTextInput", js_send_text_input);
    export_fn(env, exports, "copyLatestFrame", js_copy_latest_frame);
    export_fn(env, exports, "setFrameCallback", js_set_frame_callback);
    export_fn(env, exports, "setEventCallback", js_set_event_callback);
    export_fn(env, exports, "pushPageRoute", js_push_page_route);
    export_fn(env, exports, "popPageRoute", js_pop_page_route);
    export_fn(env, exports, "traceSetEnabled", js_trace_set_enabled);
    export_fn(env, exports, "traceDrainJson", js_trace_drain_json);
    export_fn(env, exports, "evalWorkletJson", js_eval_worklet_json);
    export_fn(env, exports, "drainEventsJson", js_drain_events_json);
    export_fn(
        env,
        exports,
        "drainSliverRequestsJson",
        js_drain_sliver_requests_json,
    );
}

unsafe extern "C" fn js_abi_version(env: napi_env, _info: napi_callback_info) -> napi_value {
    make_u32(env, tiny_skyline_abi_version())
}

unsafe extern "C" fn js_compile_css_bincode(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    let path = if argc > 0 { arg_string(env, argv[0]) } else { String::new() };
    let css = if argc > 1 { arg_string(env, argv[1]) } else { String::new() };
    let global_scope = if argc > 2 { u8::from(arg_bool(env, argv[2])) } else { 0 };

    let mut out_ptr = ptr::null_mut();
    let mut out_len = 0usize;
    let rc = tiny_skyline_compile_css_bincode(
        path.as_ptr(),
        path.len(),
        css.as_ptr(),
        css.len(),
        global_scope,
        &mut out_ptr,
        &mut out_len,
    );
    if rc != TINY_SKYLINE_OK || out_ptr.is_null() || out_len == 0 {
        return make_buffer(env, &[]);
    }
    let slice = slice::from_raw_parts(out_ptr, out_len);
    let buf = make_buffer(env, slice);
    tiny_skyline_free_buffer(out_ptr, out_len);
    buf
}

unsafe extern "C" fn js_create_session(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<7>(env, info);
    let width = if argc > 0 { arg_f64(env, argv[0]) as f32 } else { 375.0 };
    let height = if argc > 1 { arg_f64(env, argv[1]) as f32 } else { 812.0 };
    let dpr = if argc > 2 { arg_f64(env, argv[2]) as f32 } else { 2.0 };
    let shm = if argc > 3 { arg_string(env, argv[3]) } else { String::new() };
    let engine_lib = if argc > 4 { arg_string(env, argv[4]) } else { String::new() };
    let assets = if argc > 5 { arg_string(env, argv[5]) } else { String::new() };
    let icu = if argc > 6 { arg_string(env, argv[6]) } else { String::new() };

    let c_shm = CString::new(shm).ok();
    let c_lib = CString::new(engine_lib).ok();
    let c_assets = CString::new(assets).ok();
    let c_icu = CString::new(icu).ok();
    let id = tiny_desktop_embedder_create(
        width,
        height,
        dpr,
        c_shm.as_ref().map_or(ptr::null(), |s| s.as_ptr()),
        c_lib.as_ref().map_or(ptr::null(), |s| s.as_ptr()),
        c_assets.as_ref().map_or(ptr::null(), |s| s.as_ptr()),
        c_icu.as_ref().map_or(ptr::null(), |s| s.as_ptr()),
    );
    make_u32(env, id)
}

unsafe extern "C" fn js_destroy_session(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<1>(env, info);
    let sid = arg_u32(env, argv[0]);
    release_session_tsfns(sid);
    make_i32(env, tiny_desktop_embedder_destroy(sid))
}

unsafe extern "C" fn js_set_frame_callback(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    let sid = arg_u32(env, argv[0]);
    let _ = set_session_frame_callback(sid, None);
    if let Ok(mut map) = frame_tsfns().lock() {
        if let Some(prev) = map.remove(&sid) {
            let _ = napi_release_threadsafe_function(
                prev as napi_threadsafe_function,
                NAPI_TSFN_RELEASE,
            );
        }
    }
    if argc < 2 || !arg_is_function(env, argv[1]) {
        return make_i32(env, 0);
    }
    let res_name = make_string(env, "tiny_skyline_frame_ready");
    let mut tsfn: napi_threadsafe_function = ptr::null_mut();
    let st = napi_create_threadsafe_function(
        env,
        argv[1],
        ptr::null_mut(),
        res_name,
        0,
        1,
        ptr::null_mut(),
        None,
        ptr::null_mut(),
        Some(frame_tsfn_call_js),
        &mut tsfn,
    );
    if st != NAPI_OK || tsfn.is_null() {
        return make_i32(env, TINY_DESKTOP_EMBEDDER_ERR_INVALID);
    }
    let _ = napi_unref_threadsafe_function(env, tsfn);
    let addr = tsfn as usize;
    if let Ok(mut map) = frame_tsfns().lock() {
        map.insert(sid, addr);
    }
    let rc = set_session_frame_callback(
        sid,
        Some(Arc::new(move |session_id, frame_id, width, height| {
            let raw = Box::into_raw(Box::new(FrameTsfnPayload {
                session_id,
                frame_id,
                width,
                height,
            }));
            unsafe {
                if napi_call_threadsafe_function(
                    addr as napi_threadsafe_function,
                    raw as *mut c_void,
                    NAPI_TSFN_NONBLOCKING,
                ) != NAPI_OK
                {
                    drop(Box::from_raw(raw));
                }
            }
        })),
    );
    make_i32(env, rc)
}

unsafe extern "C" fn js_set_event_callback(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<2>(env, info);
    let sid = arg_u32(env, argv[0]);
    let _ = set_session_host_event_callback(sid, None);
    if let Ok(mut map) = event_tsfns().lock() {
        if let Some(prev) = map.remove(&sid) {
            let _ = napi_release_threadsafe_function(
                prev as napi_threadsafe_function,
                NAPI_TSFN_RELEASE,
            );
        }
    }
    if argc < 2 || !arg_is_function(env, argv[1]) {
        return make_i32(env, 0);
    }
    let res_name = make_string(env, "tiny_skyline_host_event");
    let mut tsfn: napi_threadsafe_function = ptr::null_mut();
    let st = napi_create_threadsafe_function(
        env,
        argv[1],
        ptr::null_mut(),
        res_name,
        0,
        1,
        ptr::null_mut(),
        None,
        ptr::null_mut(),
        Some(event_tsfn_call_js),
        &mut tsfn,
    );
    if st != NAPI_OK || tsfn.is_null() {
        return make_i32(env, TINY_DESKTOP_EMBEDDER_ERR_INVALID);
    }
    let _ = napi_unref_threadsafe_function(env, tsfn);
    let addr = tsfn as usize;
    if let Ok(mut map) = event_tsfns().lock() {
        map.insert(sid, addr);
    }
    let rc = set_session_host_event_callback(
        sid,
        Some(Arc::new(move |window_id, page_id, node_id, event_kind, bytes| {
            let raw = Box::into_raw(Box::new(EventTsfnPayload {
                window_id,
                page_id,
                node_id,
                event_kind,
                payload: bytes.to_vec(),
            }));
            unsafe {
                if napi_call_threadsafe_function(
                    addr as napi_threadsafe_function,
                    raw as *mut c_void,
                    NAPI_TSFN_NONBLOCKING,
                ) != NAPI_OK
                {
                    drop(Box::from_raw(raw));
                }
            }
        })),
    );
    make_i32(env, rc)
}

unsafe extern "C" fn js_push_page_route(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let page_id = arg_u32(env, argv[1]);
    let cfg = if argc >= 3 { arg_bytes(env, argv[2]) } else { Vec::new() };
    make_i32(
        env,
        tiny_skyline_window_push_page_route(win_id, page_id, cfg.as_ptr(), cfg.len()),
    )
}

unsafe extern "C" fn js_pop_page_route(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let delta = if argc >= 2 { arg_u32(env, argv[1]).max(1) } else { 1 };
    let animated = if argc >= 3 { u8::from(arg_bool(env, argv[2])) } else { 1 };
    make_i32(
        env,
        tiny_skyline_window_pop_page_route(win_id, delta, animated),
    )
}

unsafe extern "C" fn js_trace_set_enabled(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<2>(env, info);
    make_i32(
        env,
        tiny_skyline_trace_set_enabled(arg_u32(env, argv[0]), u8::from(arg_bool(env, argv[1]))),
    )
}

unsafe extern "C" fn js_trace_drain_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<1>(env, info);
    let win_id = arg_u32(env, argv[0]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_trace_drain_json(win_id, out_ptr, out_len)
    })
}

unsafe extern "C" fn js_eval_worklet_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let hash = arg_f64(env, argv[0]) as u64;
    let code = arg_string(env, argv[1]);
    let closure = arg_string(env, argv[2]);
    let engine = STANDALONE_WORKLET.get_or_init(MacJSCoreWorkletEngine::new);
    match engine.evaluate(hash, &code, &closure) {
        Some(res) => make_string(env, &res),
        None => make_string(env, "null"),
    }
}

unsafe extern "C" fn js_window_id_of(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<1>(env, info);
    make_u32(env, tiny_desktop_embedder_window_id(arg_u32(env, argv[0])))
}

unsafe extern "C" fn js_resize_session(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<4>(env, info);
    make_i32(
        env,
        tiny_desktop_embedder_resize(
            arg_u32(env, argv[0]),
            arg_f64(env, argv[1]) as f32,
            arg_f64(env, argv[2]) as f32,
            arg_f64(env, argv[3]) as f32,
        ),
    )
}

unsafe extern "C" fn js_send_pointer(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<8>(env, info);
    make_i32(
        env,
        tiny_desktop_embedder_send_pointer(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            arg_f64(env, argv[2]),
            arg_f64(env, argv[3]),
            arg_f64(env, argv[4]),
            arg_f64(env, argv[5]),
            arg_u32(env, argv[6]),
            arg_f64(env, argv[7]) as u64,
        ),
    )
}

unsafe extern "C" fn js_send_text_input(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<2>(env, info);
    let json = arg_string(env, argv[1]);
    make_i32(
        env,
        tiny_desktop_embedder_send_text_input(arg_u32(env, argv[0]), json.as_ptr(), json.len()),
    )
}

unsafe extern "C" fn js_copy_latest_frame(env: napi_env, info: napi_callback_info) -> napi_value {
    let (argc, argv) = get_args::<3>(env, info);
    let session_id = arg_u32(env, argv[0]);
    let last_frame_id = arg_u32(env, argv[1]);
    let mut ta_type = -1i32;
    let mut len = 0usize;
    let mut data = ptr::null_mut();
    let valid_dst = argc >= 3
        && !argv[2].is_null()
        && napi_get_typedarray_info(
            env,
            argv[2],
            &mut ta_type,
            &mut len,
            &mut data,
            ptr::null_mut(),
            ptr::null_mut(),
        ) == NAPI_OK
        && is_byte_typedarray(ta_type)
        && (!data.is_null() || len == 0);

    let mut width = 0u32;
    let mut height = 0u32;
    let mut frame_id = 0u32;
    let rc = if valid_dst {
        tiny_desktop_embedder_copy_latest_frame(
            session_id,
            last_frame_id,
            data as *mut u8,
            len,
            &mut width,
            &mut height,
            &mut frame_id,
        )
    } else {
        0
    };

    let mut obj = ptr::null_mut();
    let _ = napi_create_object(env, &mut obj);
    let set = |k: &str, v: napi_value| {
        let ck = CString::new(k).unwrap();
        let _ = napi_set_named_property(env, obj, ck.as_ptr(), v);
    };
    set("updated", make_bool(env, rc == 1));
    set("frameId", make_u32(env, frame_id));
    set("width", make_u32(env, width));
    set("height", make_u32(env, height));
    obj
}

unsafe extern "C" fn js_drain_events_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<1>(env, info);
    let win_id = arg_u32(env, argv[0]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_window_drain_events_json(win_id, out_ptr, out_len)
    })
}

unsafe extern "C" fn js_drain_sliver_requests_json(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (_, argv) = get_args::<1>(env, info);
    let win_id = arg_u32(env, argv[0]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_window_drain_sliver_requests_json(win_id, out_ptr, out_len)
    })
}
