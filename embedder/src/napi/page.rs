//! N-API exports for Skyline page lifecycle, viewport, stylesheets, DOM ops,
//! render-op injection, animations, layout/style queries, hover, input, and textures.

use tiny_skyline_ffi::{
    tiny_skyline_begin_frame, tiny_skyline_page_append_bincode_stylesheet,
    tiny_skyline_page_append_source_stylesheet, tiny_skyline_page_apply_ops_binary,
    tiny_skyline_page_clear_animation_json, tiny_skyline_page_clear_style_sheets,
    tiny_skyline_page_create, tiny_skyline_page_destroy, tiny_skyline_page_enqueue_render_ops,
    tiny_skyline_page_get_computed_style_json, tiny_skyline_page_hit_test_json,
    tiny_skyline_page_hover_config_json, tiny_skyline_page_inspect_tree_json,
    tiny_skyline_page_measure_json, tiny_skyline_page_node_string_id,
    tiny_skyline_page_play_animation_json, tiny_skyline_page_set_feature_flags_json,
    tiny_skyline_page_set_hover_active, tiny_skyline_page_set_input_focused,
    tiny_skyline_page_set_input_value, tiny_skyline_page_set_scroll_top,
    tiny_skyline_page_set_texture_id, tiny_skyline_page_set_viewport,
};

use super::sys::{
    arg_bool, arg_bytes, arg_f64, arg_string, arg_u32, export_fn, get_args, make_i32,
    make_owned_rust_string, napi_callback_info, napi_env, napi_value,
};

pub unsafe fn register(env: napi_env, exports: napi_value) {
    export_fn(env, exports, "createPage", js_create_page);
    export_fn(env, exports, "destroyPage", js_destroy_page);
    export_fn(env, exports, "setPageViewport", js_set_page_viewport);
    export_fn(env, exports, "setScrollTop", js_set_scroll_top);
    export_fn(env, exports, "setFeatureFlagsJson", js_set_feature_flags_json);
    export_fn(env, exports, "clearStyleSheets", js_clear_style_sheets);
    export_fn(
        env,
        exports,
        "appendSourceStylesheet",
        js_append_source_stylesheet,
    );
    export_fn(
        env,
        exports,
        "appendBincodeStylesheet",
        js_append_bincode_stylesheet,
    );
    export_fn(env, exports, "applyOpsBinary", js_apply_ops_binary);
    export_fn(env, exports, "enqueueRenderOps", js_enqueue_render_ops);
    export_fn(env, exports, "playAnimationJson", js_play_animation_json);
    export_fn(env, exports, "clearAnimationJson", js_clear_animation_json);
    export_fn(env, exports, "measureJson", js_measure_json);
    export_fn(env, exports, "hitTestJson", js_hit_test_json);
    export_fn(env, exports, "inspectTreeJson", js_inspect_tree_json);
    export_fn(env, exports, "getComputedStyleJson", js_get_computed_style_json);
    export_fn(env, exports, "nodeStringId", js_node_string_id);
    export_fn(env, exports, "setHoverActive", js_set_hover_active);
    export_fn(env, exports, "hoverConfigJson", js_hover_config_json);
    export_fn(env, exports, "setInputFocused", js_set_input_focused);
    export_fn(env, exports, "setInputValue", js_set_input_value);
    export_fn(env, exports, "beginFrame", js_begin_frame);
    export_fn(env, exports, "setTextureId", js_set_texture_id);
}

unsafe extern "C" fn js_create_page(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<5>(env, info);
    make_i32(
        env,
        tiny_skyline_page_create(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            arg_f64(env, argv[2]) as f32,
            arg_f64(env, argv[3]) as f32,
            arg_f64(env, argv[4]) as f32,
        ),
    )
}

unsafe extern "C" fn js_destroy_page(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<2>(env, info);
    make_i32(
        env,
        tiny_skyline_page_destroy(arg_u32(env, argv[0]), arg_u32(env, argv[1])),
    )
}

unsafe extern "C" fn js_set_page_viewport(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<5>(env, info);
    make_i32(
        env,
        tiny_skyline_page_set_viewport(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            arg_f64(env, argv[2]) as f32,
            arg_f64(env, argv[3]) as f32,
            arg_f64(env, argv[4]) as f32,
        ),
    )
}

unsafe extern "C" fn js_set_scroll_top(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    make_i32(
        env,
        tiny_skyline_page_set_scroll_top(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            arg_f64(env, argv[2]) as f32,
        ),
    )
}

unsafe extern "C" fn js_set_feature_flags_json(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let json = arg_string(env, argv[2]);
    make_i32(
        env,
        tiny_skyline_page_set_feature_flags_json(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            json.as_ptr(),
            json.len(),
        ),
    )
}

unsafe extern "C" fn js_clear_style_sheets(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<2>(env, info);
    make_i32(
        env,
        tiny_skyline_page_clear_style_sheets(arg_u32(env, argv[0]), arg_u32(env, argv[1])),
    )
}

unsafe extern "C" fn js_append_source_stylesheet(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (_, argv) = get_args::<5>(env, info);
    let path = arg_string(env, argv[2]);
    let content = arg_string(env, argv[3]);
    make_i32(
        env,
        tiny_skyline_page_append_source_stylesheet(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            path.as_ptr(),
            path.len(),
            content.as_ptr(),
            content.len(),
            arg_u32(env, argv[4]),
        ),
    )
}

unsafe extern "C" fn js_append_bincode_stylesheet(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (_, argv) = get_args::<5>(env, info);
    let path = arg_string(env, argv[2]);
    let bytes = arg_bytes(env, argv[3]);
    make_i32(
        env,
        tiny_skyline_page_append_bincode_stylesheet(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            path.as_ptr(),
            path.len(),
            bytes.as_ptr(),
            bytes.len(),
            arg_u32(env, argv[4]),
        ),
    )
}

unsafe extern "C" fn js_apply_ops_binary(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let tsno = arg_bytes(env, argv[2]);
    make_i32(
        env,
        tiny_skyline_page_apply_ops_binary(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            tsno.as_ptr(),
            tsno.len(),
        ),
    )
}

unsafe extern "C" fn js_enqueue_render_ops(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let tsro = arg_bytes(env, argv[2]);
    make_i32(
        env,
        tiny_skyline_page_enqueue_render_ops(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            tsro.as_ptr(),
            tsro.len(),
        ),
    )
}

unsafe extern "C" fn js_play_animation_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let json = arg_string(env, argv[2]);
    make_i32(
        env,
        tiny_skyline_page_play_animation_json(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            json.as_ptr(),
            json.len(),
        ),
    )
}

unsafe extern "C" fn js_clear_animation_json(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let json = arg_string(env, argv[2]);
    make_i32(
        env,
        tiny_skyline_page_clear_animation_json(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            json.as_ptr(),
            json.len(),
        ),
    )
}

unsafe extern "C" fn js_measure_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let page_id = arg_u32(env, argv[1]);
    let ids = arg_string(env, argv[2]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_page_measure_json(win_id, page_id, ids.as_ptr(), ids.len(), out_ptr, out_len)
    })
}

unsafe extern "C" fn js_hit_test_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<4>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let page_id = arg_u32(env, argv[1]);
    let x = arg_f64(env, argv[2]) as f32;
    let y = arg_f64(env, argv[3]) as f32;
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_page_hit_test_json(win_id, page_id, x, y, out_ptr, out_len)
    })
}

unsafe extern "C" fn js_inspect_tree_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<2>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let page_id = arg_u32(env, argv[1]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_page_inspect_tree_json(win_id, page_id, out_ptr, out_len)
    })
}

unsafe extern "C" fn js_get_computed_style_json(
    env: napi_env,
    info: napi_callback_info,
) -> napi_value {
    let (_, argv) = get_args::<4>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let page_id = arg_u32(env, argv[1]);
    let id = arg_string(env, argv[2]);
    let props = arg_string(env, argv[3]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_page_get_computed_style_json(
            win_id,
            page_id,
            id.as_ptr(),
            id.len(),
            props.as_ptr(),
            props.len(),
            out_ptr,
            out_len,
        )
    })
}

unsafe extern "C" fn js_node_string_id(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let page_id = arg_u32(env, argv[1]);
    let node_id = arg_u32(env, argv[2]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_page_node_string_id(win_id, page_id, node_id, out_ptr, out_len)
    })
}

unsafe extern "C" fn js_set_hover_active(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<4>(env, info);
    let id = arg_string(env, argv[2]);
    make_i32(
        env,
        tiny_skyline_page_set_hover_active(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            id.as_ptr(),
            id.len(),
            u8::from(arg_bool(env, argv[3])),
        ),
    )
}

unsafe extern "C" fn js_hover_config_json(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    let win_id = arg_u32(env, argv[0]);
    let page_id = arg_u32(env, argv[1]);
    let id = arg_string(env, argv[2]);
    make_owned_rust_string(env, |out_ptr, out_len| {
        tiny_skyline_page_hover_config_json(win_id, page_id, id.as_ptr(), id.len(), out_ptr, out_len)
    })
}

unsafe extern "C" fn js_set_input_focused(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<3>(env, info);
    make_i32(
        env,
        tiny_skyline_page_set_input_focused(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            arg_u32(env, argv[2]),
        ),
    )
}

unsafe extern "C" fn js_set_input_value(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<4>(env, info);
    let val = arg_string(env, argv[3]);
    make_i32(
        env,
        tiny_skyline_page_set_input_value(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            arg_u32(env, argv[2]),
            val.as_ptr(),
            val.len(),
        ),
    )
}

unsafe extern "C" fn js_begin_frame(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<2>(env, info);
    make_i32(
        env,
        tiny_skyline_begin_frame(arg_u32(env, argv[0]), arg_f64(env, argv[1]) as u64),
    )
}

unsafe extern "C" fn js_set_texture_id(env: napi_env, info: napi_callback_info) -> napi_value {
    let (_, argv) = get_args::<4>(env, info);
    let node_str = arg_string(env, argv[2]);
    let tex_id = arg_f64(env, argv[3]) as i64;
    make_i32(
        env,
        tiny_skyline_page_set_texture_id(
            arg_u32(env, argv[0]),
            arg_u32(env, argv[1]),
            node_str.as_ptr(),
            node_str.len(),
            tex_id,
        ),
    )
}
