set(_luker_image_tp "${CMAKE_CURRENT_LIST_DIR}/../../third_party/image")
set(_luker_spng_root "${_luker_image_tp}/libspng")
set(_luker_webp_root "${_luker_image_tp}/libwebp")

set(_luker_spng_sources
    "${_luker_spng_root}/spng.c"
)

set(_luker_webp_sources
    "${_luker_webp_root}/sharpyuv/sharpyuv.c"
    "${_luker_webp_root}/sharpyuv/sharpyuv_cpu.c"
    "${_luker_webp_root}/sharpyuv/sharpyuv_csp.c"
    "${_luker_webp_root}/sharpyuv/sharpyuv_dsp.c"
    "${_luker_webp_root}/sharpyuv/sharpyuv_gamma.c"
    "${_luker_webp_root}/sharpyuv/sharpyuv_neon.c"
    "${_luker_webp_root}/sharpyuv/sharpyuv_sse2.c"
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
    "${_luker_webp_root}/src/dsp/cost.c"
    "${_luker_webp_root}/src/dsp/cost_neon.c"
    "${_luker_webp_root}/src/dsp/cost_sse2.c"
    "${_luker_webp_root}/src/dsp/cpu.c"
    "${_luker_webp_root}/src/dsp/dec.c"
    "${_luker_webp_root}/src/dsp/dec_clip_tables.c"
    "${_luker_webp_root}/src/dsp/dec_neon.c"
    "${_luker_webp_root}/src/dsp/dec_sse2.c"
    "${_luker_webp_root}/src/dsp/dec_sse41.c"
    "${_luker_webp_root}/src/dsp/enc.c"
    "${_luker_webp_root}/src/dsp/enc_neon.c"
    "${_luker_webp_root}/src/dsp/enc_sse2.c"
    "${_luker_webp_root}/src/dsp/enc_sse41.c"
    "${_luker_webp_root}/src/dsp/filters.c"
    "${_luker_webp_root}/src/dsp/filters_neon.c"
    "${_luker_webp_root}/src/dsp/filters_sse2.c"
    "${_luker_webp_root}/src/dsp/lossless.c"
    "${_luker_webp_root}/src/dsp/lossless_enc.c"
    "${_luker_webp_root}/src/dsp/lossless_enc_neon.c"
    "${_luker_webp_root}/src/dsp/lossless_enc_sse2.c"
    "${_luker_webp_root}/src/dsp/lossless_enc_sse41.c"
    "${_luker_webp_root}/src/dsp/lossless_neon.c"
    "${_luker_webp_root}/src/dsp/lossless_sse2.c"
    "${_luker_webp_root}/src/dsp/lossless_sse41.c"
    "${_luker_webp_root}/src/dsp/rescaler.c"
    "${_luker_webp_root}/src/dsp/rescaler_neon.c"
    "${_luker_webp_root}/src/dsp/rescaler_sse2.c"
    "${_luker_webp_root}/src/dsp/ssim.c"
    "${_luker_webp_root}/src/dsp/ssim_sse2.c"
    "${_luker_webp_root}/src/dsp/upsampling.c"
    "${_luker_webp_root}/src/dsp/upsampling_neon.c"
    "${_luker_webp_root}/src/dsp/upsampling_sse2.c"
    "${_luker_webp_root}/src/dsp/upsampling_sse41.c"
    "${_luker_webp_root}/src/dsp/yuv.c"
    "${_luker_webp_root}/src/dsp/yuv_neon.c"
    "${_luker_webp_root}/src/dsp/yuv_sse2.c"
    "${_luker_webp_root}/src/dsp/yuv_sse41.c"
    "${_luker_webp_root}/src/enc/alpha_enc.c"
    "${_luker_webp_root}/src/enc/analysis_enc.c"
    "${_luker_webp_root}/src/enc/backward_references_cost_enc.c"
    "${_luker_webp_root}/src/enc/backward_references_enc.c"
    "${_luker_webp_root}/src/enc/config_enc.c"
    "${_luker_webp_root}/src/enc/cost_enc.c"
    "${_luker_webp_root}/src/enc/filter_enc.c"
    "${_luker_webp_root}/src/enc/frame_enc.c"
    "${_luker_webp_root}/src/enc/histogram_enc.c"
    "${_luker_webp_root}/src/enc/iterator_enc.c"
    "${_luker_webp_root}/src/enc/near_lossless_enc.c"
    "${_luker_webp_root}/src/enc/picture_csp_enc.c"
    "${_luker_webp_root}/src/enc/picture_enc.c"
    "${_luker_webp_root}/src/enc/picture_psnr_enc.c"
    "${_luker_webp_root}/src/enc/picture_rescale_enc.c"
    "${_luker_webp_root}/src/enc/picture_tools_enc.c"
    "${_luker_webp_root}/src/enc/predictor_enc.c"
    "${_luker_webp_root}/src/enc/quant_enc.c"
    "${_luker_webp_root}/src/enc/syntax_enc.c"
    "${_luker_webp_root}/src/enc/token_enc.c"
    "${_luker_webp_root}/src/enc/tree_enc.c"
    "${_luker_webp_root}/src/enc/vp8l_enc.c"
    "${_luker_webp_root}/src/enc/webp_enc.c"
    "${_luker_webp_root}/src/utils/bit_reader_utils.c"
    "${_luker_webp_root}/src/utils/bit_writer_utils.c"
    "${_luker_webp_root}/src/utils/color_cache_utils.c"
    "${_luker_webp_root}/src/utils/filters_utils.c"
    "${_luker_webp_root}/src/utils/huffman_encode_utils.c"
    "${_luker_webp_root}/src/utils/huffman_utils.c"
    "${_luker_webp_root}/src/utils/palette.c"
    "${_luker_webp_root}/src/utils/quant_levels_dec_utils.c"
    "${_luker_webp_root}/src/utils/quant_levels_utils.c"
    "${_luker_webp_root}/src/utils/random_utils.c"
    "${_luker_webp_root}/src/utils/rescaler_utils.c"
    "${_luker_webp_root}/src/utils/thread_utils.c"
    "${_luker_webp_root}/src/utils/utils.c"
)

set(_luker_webp_sse41_sources
    "${_luker_webp_root}/src/dsp/alpha_processing_sse41.c"
    "${_luker_webp_root}/src/dsp/dec_sse41.c"
    "${_luker_webp_root}/src/dsp/enc_sse41.c"
    "${_luker_webp_root}/src/dsp/lossless_enc_sse41.c"
    "${_luker_webp_root}/src/dsp/lossless_sse41.c"
    "${_luker_webp_root}/src/dsp/upsampling_sse41.c"
    "${_luker_webp_root}/src/dsp/yuv_sse41.c"
)

if(MSVC)
    set_source_files_properties(
        "${CMAKE_CURRENT_LIST_DIR}/stb_impl.c"
        ${_luker_spng_sources}
        ${_luker_webp_sources}
        PROPERTIES COMPILE_OPTIONS "/W0"
    )
else()
    set_source_files_properties(
        "${CMAKE_CURRENT_LIST_DIR}/stb_impl.c"
        ${_luker_spng_sources}
        ${_luker_webp_sources}
        PROPERTIES COMPILE_OPTIONS "-w"
    )

    set(_luker_image_target_is_x64 FALSE)
    if(APPLE AND CMAKE_OSX_ARCHITECTURES)
        if(CMAKE_OSX_ARCHITECTURES STREQUAL "x86_64")
            set(_luker_image_target_is_x64 TRUE)
        endif()
    elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|amd64|AMD64)$")
        set(_luker_image_target_is_x64 TRUE)
    endif()

    if(_luker_image_target_is_x64)
        set_source_files_properties(
            ${_luker_webp_sse41_sources}
            PROPERTIES COMPILE_OPTIONS "-w;-msse4.1"
        )
    endif()
endif()

list(APPEND LUKER_NATIVE_ENGINE_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/stb_impl.c"
    "${CMAKE_CURRENT_LIST_DIR}/engine.cpp"
    ${_luker_spng_sources}
    ${_luker_webp_sources}
)
list(APPEND LUKER_NATIVE_ENGINE_DEFINITIONS
    SPNG_STATIC=1
    WEBP_EXTERN=extern
)
list(APPEND LUKER_NATIVE_ENGINE_INCLUDES
    "${_luker_image_tp}"
    "${_luker_spng_root}"
    "${_luker_webp_root}"
    "${_luker_webp_root}/src"
)
list(APPEND LUKER_NATIVE_ENGINE_LIBS
    luker_vendored_zlib
)
list(APPEND LUKER_NATIVE_NAPI_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/module.cpp"
)
