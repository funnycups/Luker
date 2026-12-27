set(_luker_image_tp "${CMAKE_CURRENT_LIST_DIR}/../../third_party/image")
set(_luker_webp_root "${_luker_image_tp}/libwebp")

set(_luker_webp_sources
    "${_luker_webp_root}/src/dec/alpha_dec.c"
    "${_luker_webp_root}/src/dec/buffer_dec.c"
    "${_luker_webp_root}/src/dec/frame_dec.c"
    "${_luker_webp_root}/src/dec/idec_dec.c"
    "${_luker_webp_root}/src/dec/io_dec.c"
    "${_luker_webp_root}/src/dec/quant_dec.c"
    "${_luker_webp_root}/src/dec/tree_dec.c"
    "${_luker_webp_root}/src/dec/vp8_dec.c"
    "${_luker_webp_root}/src/dec/vp8l_dec.c"
    "${_luker_webp_root}/src/dec/webp_dec.c"
    "${_luker_webp_root}/src/dsp/alpha_processing.c"
    "${_luker_webp_root}/src/dsp/alpha_processing_neon.c"
    "${_luker_webp_root}/src/dsp/alpha_processing_sse2.c"
    "${_luker_webp_root}/src/dsp/alpha_processing_sse41.c"
    "${_luker_webp_root}/src/dsp/cpu.c"
    "${_luker_webp_root}/src/dsp/dec.c"
    "${_luker_webp_root}/src/dsp/dec_clip_tables.c"
    "${_luker_webp_root}/src/dsp/dec_neon.c"
    "${_luker_webp_root}/src/dsp/dec_sse2.c"
    "${_luker_webp_root}/src/dsp/dec_sse41.c"
    "${_luker_webp_root}/src/dsp/filters.c"
    "${_luker_webp_root}/src/dsp/filters_neon.c"
    "${_luker_webp_root}/src/dsp/filters_sse2.c"
    "${_luker_webp_root}/src/dsp/lossless.c"
    "${_luker_webp_root}/src/dsp/lossless_neon.c"
    "${_luker_webp_root}/src/dsp/lossless_sse2.c"
    "${_luker_webp_root}/src/dsp/lossless_sse41.c"
    "${_luker_webp_root}/src/dsp/rescaler.c"
    "${_luker_webp_root}/src/dsp/rescaler_neon.c"
    "${_luker_webp_root}/src/dsp/rescaler_sse2.c"
    "${_luker_webp_root}/src/dsp/upsampling.c"
    "${_luker_webp_root}/src/dsp/upsampling_neon.c"
    "${_luker_webp_root}/src/dsp/upsampling_sse2.c"
    "${_luker_webp_root}/src/dsp/upsampling_sse41.c"
    "${_luker_webp_root}/src/dsp/yuv.c"
    "${_luker_webp_root}/src/dsp/yuv_neon.c"
    "${_luker_webp_root}/src/dsp/yuv_sse2.c"
    "${_luker_webp_root}/src/dsp/yuv_sse41.c"
    "${_luker_webp_root}/src/utils/bit_reader_utils.c"
    "${_luker_webp_root}/src/utils/color_cache_utils.c"
    "${_luker_webp_root}/src/utils/filters_utils.c"
    "${_luker_webp_root}/src/utils/huffman_utils.c"
    "${_luker_webp_root}/src/utils/palette.c"
    "${_luker_webp_root}/src/utils/quant_levels_dec_utils.c"
    "${_luker_webp_root}/src/utils/random_utils.c"
    "${_luker_webp_root}/src/utils/rescaler_utils.c"
    "${_luker_webp_root}/src/utils/thread_utils.c"
    "${_luker_webp_root}/src/utils/utils.c"
)

if(NOT MSVC)
    set_source_files_properties(
        "${CMAKE_CURRENT_LIST_DIR}/stb_impl.c"
        ${_luker_webp_sources}
        PROPERTIES COMPILE_OPTIONS "-w"
    )
endif()

list(APPEND LUKER_NATIVE_ENGINE_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/stb_impl.c"
    "${CMAKE_CURRENT_LIST_DIR}/engine.cpp"
    ${_luker_webp_sources}
)
list(APPEND LUKER_NATIVE_ENGINE_DEFINITIONS
    WEBP_EXTERN=extern
)
list(APPEND LUKER_NATIVE_ENGINE_INCLUDES
    "${_luker_image_tp}"
    "${_luker_webp_root}"
    "${_luker_webp_root}/src"
)
list(APPEND LUKER_NATIVE_NAPI_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/module.cpp"
)
