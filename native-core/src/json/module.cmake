set(_luker_simdjson_dir "${CMAKE_CURRENT_LIST_DIR}/../../third_party/simdjson")
set(_luker_simdjson_cpp "${_luker_simdjson_dir}/simdjson.cpp")

if(MSVC)
    set_source_files_properties("${_luker_simdjson_cpp}" PROPERTIES COMPILE_OPTIONS "/W0")
else()
    set_source_files_properties("${_luker_simdjson_cpp}" PROPERTIES COMPILE_OPTIONS "-w")
endif()

list(APPEND LUKER_NATIVE_ENGINE_SOURCES
    "${_luker_simdjson_cpp}"
    "${CMAKE_CURRENT_LIST_DIR}/engine.cpp"
)
list(APPEND LUKER_NATIVE_ENGINE_INCLUDES
    "${_luker_simdjson_dir}"
    "${CMAKE_CURRENT_LIST_DIR}"
)
list(APPEND LUKER_NATIVE_NAPI_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/module.cpp"
)
