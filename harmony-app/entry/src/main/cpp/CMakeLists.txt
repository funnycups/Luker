cmake_minimum_required(VERSION 3.20)
project(luker_runtime LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_compile_definitions(_GNU_SOURCE)

add_library(node_ctl SHARED
    node_ctl.c
    cdp_capture_core.cpp
    cdp_capture_napi.cpp)
target_compile_options(node_ctl PRIVATE -fno-omit-frame-pointer)
target_link_libraries(node_ctl PUBLIC libace_napi.z.so libhilog_ndk.z.so)

# Build Luker's Node-API native core as a standalone shared library linked only
# against libnode.so so its napi_* symbols never collide with ArkTS libace_napi.
set(LUKER_NATIVE_BUILD_STATIC OFF CACHE BOOL "" FORCE)
set(LUKER_NATIVE_BUILD_SHARED ON CACHE BOOL "" FORCE)
set(LUKER_NATIVE_BUILD_NODE_ADDON OFF CACHE BOOL "" FORCE)
set(LUKER_NATIVE_BUILD_TESTS OFF CACHE BOOL "" FORCE)

set(_ohos_abi "${OHOS_ARCH}")
if(NOT _ohos_abi)
    set(_ohos_abi "arm64-v8a")
endif()
set(_ohos_libnode "${CMAKE_CURRENT_SOURCE_DIR}/../../../libs/${_ohos_abi}/libnode.so")
if(EXISTS "${_ohos_libnode}")
    add_library(luker_embedded_node SHARED IMPORTED)
    set_target_properties(luker_embedded_node PROPERTIES IMPORTED_LOCATION "${_ohos_libnode}")
    set(LUKER_NATIVE_SHARED_LINK_LIBS luker_embedded_node CACHE STRING "" FORCE)
endif()

add_subdirectory(
    ${CMAKE_CURRENT_LIST_DIR}/../../../../../native-core
    ${CMAKE_CURRENT_BINARY_DIR}/native-core)

if(NOT EXISTS "${_ohos_libnode}")
    target_link_options(luker_native PRIVATE -Wl,--allow-shlib-undefined)
endif()
