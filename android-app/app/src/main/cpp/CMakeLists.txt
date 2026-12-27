cmake_minimum_required(VERSION 3.22.1)

project("luker_android")

option(LUKER_LITE_BUILD "Build Luker Lite without embedded Node runtime" OFF)

if(NOT LUKER_LITE_BUILD)
    set(CMAKE_CXX_STANDARD 20)
    set(CMAKE_CXX_STANDARD_REQUIRED ON)
    set(CMAKE_CXX_EXTENSIONS OFF)

    set(LUKER_NATIVE_BUILD_STATIC ON CACHE BOOL "" FORCE)
    set(LUKER_NATIVE_BUILD_SHARED OFF CACHE BOOL "" FORCE)
    set(LUKER_NATIVE_BUILD_NODE_ADDON OFF CACHE BOOL "" FORCE)
    set(LUKER_NATIVE_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    add_subdirectory(
            ${CMAKE_CURRENT_LIST_DIR}/../../../../../native-core
            ${CMAKE_CURRENT_BINARY_DIR}/native-core)

    add_library(
            native-lib
            SHARED
            native-lib.cpp)

    target_compile_features(native-lib PRIVATE cxx_std_20)

    target_include_directories(
            native-lib
            PRIVATE
            ${CMAKE_SOURCE_DIR}/../../../libnode/include/node)

    add_library(
            node
            SHARED
            IMPORTED)

    set_target_properties(
            node
            PROPERTIES
            IMPORTED_LOCATION
            ${CMAKE_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libnode.so)

    find_library(log-lib log)

    target_link_libraries(
            native-lib
            luker_native_core
            c++_shared
            node
            ${log-lib})
endif()
