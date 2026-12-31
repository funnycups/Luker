list(APPEND LUKER_NATIVE_ENGINE_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/engine.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/bpe_engine.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/hf_bpe_engine.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/sentencepiece_engine.cpp"
)
list(APPEND LUKER_NATIVE_NAPI_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/module.cpp"
)
list(APPEND LUKER_NATIVE_ENGINE_INCLUDES
    "${CMAKE_CURRENT_LIST_DIR}"
    "${CMAKE_CURRENT_LIST_DIR}/../../third_party/simdjson"
)
