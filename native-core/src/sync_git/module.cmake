list(APPEND LUKER_NATIVE_ENGINE_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/engine.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/hash_zlib.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/git_odb.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/s3_verify_engine.cpp"
)
list(APPEND LUKER_NATIVE_NAPI_SOURCES
    "${CMAKE_CURRENT_LIST_DIR}/module.cpp"
)
list(APPEND LUKER_NATIVE_ENGINE_PRIVATE_LIBS luker_vendored_zlib)
