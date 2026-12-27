add_executable(luker_native_sync_git_test
    "${CMAKE_CURRENT_LIST_DIR}/sync_git_test.cpp"
)
target_compile_features(luker_native_sync_git_test PRIVATE cxx_std_20)
set_target_properties(luker_native_sync_git_test PROPERTIES
    CXX_STANDARD 20
    CXX_STANDARD_REQUIRED ON
    CXX_EXTENSIONS OFF
)
target_include_directories(luker_native_sync_git_test PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/tests"
    "${CMAKE_CURRENT_LIST_DIR}"
)
target_link_libraries(luker_native_sync_git_test PRIVATE luker_native_engines)
add_test(NAME luker_native_sync_git_test COMMAND luker_native_sync_git_test)
