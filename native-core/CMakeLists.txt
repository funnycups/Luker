cmake_minimum_required(VERSION 3.20)

project(luker_native_core VERSION 0.1.0 LANGUAGES C CXX)

option(LUKER_NATIVE_BUILD_STATIC "Build static luker_native_core library for mobile/host embedding" ON)
option(LUKER_NATIVE_BUILD_SHARED "Build standalone shared libluker_native library (e.g. HarmonyOS)" OFF)
option(LUKER_NATIVE_BUILD_NODE_ADDON "Build desktop Node-API .node addon for host verification" OFF)
option(LUKER_NATIVE_BUILD_TESTS "Build pure C++20 CTest unit tests (zero Node/N-API dependency)" OFF)
option(LUKER_NATIVE_STATIC_STDLIB "Statically link libstdc++ and libgcc into the Linux .node addon for portable prebuilds" OFF)

set(LUKER_NATIVE_NODE_API_INCLUDE_DIR
    "${CMAKE_CURRENT_SOURCE_DIR}/third_party/node-api-headers/include"
    CACHE PATH "Directory containing standard C Node-API headers"
)

function(luker_pin_binary_output_dir target_name)
    set_target_properties(${target_name} PROPERTIES
        LIBRARY_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}"
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}"
        ARCHIVE_OUTPUT_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}"
    )
    foreach(_cfg DEBUG RELEASE RELWITHDEBINFO MINSIZEREL)
        set_target_properties(${target_name} PROPERTIES
            LIBRARY_OUTPUT_DIRECTORY_${_cfg} "${CMAKE_CURRENT_BINARY_DIR}"
            RUNTIME_OUTPUT_DIRECTORY_${_cfg} "${CMAKE_CURRENT_BINARY_DIR}"
            ARCHIVE_OUTPUT_DIRECTORY_${_cfg} "${CMAKE_CURRENT_BINARY_DIR}"
        )
    endforeach()
endfunction()

# ---------------------------------------------------------------------------
# Vendored zlib (Z_PREFIX + hidden visibility for zero host symbol collision)
# ---------------------------------------------------------------------------
set(_luker_zlib_dir "${CMAKE_CURRENT_SOURCE_DIR}/third_party/zlib")
set(_luker_zlib_sources
    "${_luker_zlib_dir}/adler32.c"
    "${_luker_zlib_dir}/compress.c"
    "${_luker_zlib_dir}/crc32.c"
    "${_luker_zlib_dir}/deflate.c"
    "${_luker_zlib_dir}/infback.c"
    "${_luker_zlib_dir}/inffast.c"
    "${_luker_zlib_dir}/inflate.c"
    "${_luker_zlib_dir}/inftrees.c"
    "${_luker_zlib_dir}/trees.c"
    "${_luker_zlib_dir}/uncompr.c"
    "${_luker_zlib_dir}/zutil.c"
)
add_library(luker_vendored_zlib STATIC ${_luker_zlib_sources})
set_target_properties(luker_vendored_zlib PROPERTIES
    POSITION_INDEPENDENT_CODE ON
    C_VISIBILITY_PRESET hidden
    VISIBILITY_INLINES_HIDDEN ON
)
target_include_directories(luker_vendored_zlib PUBLIC "${_luker_zlib_dir}")
target_compile_definitions(luker_vendored_zlib PUBLIC Z_PREFIX)
if(NOT MSVC)
    target_compile_definitions(luker_vendored_zlib PRIVATE _FILE_OFFSET_BITS=64)
endif()
if(MSVC)
    target_compile_options(luker_vendored_zlib PRIVATE /W0)
else()
    target_compile_options(luker_vendored_zlib PRIVATE -w)
endif()

set(LUKER_NATIVE_ENGINE_SOURCES
    "${CMAKE_CURRENT_SOURCE_DIR}/src/core_metadata.cpp"
)
set(LUKER_NATIVE_NAPI_SOURCES
    "${CMAKE_CURRENT_SOURCE_DIR}/src/napi_entry.cpp"
)
set(LUKER_NATIVE_ENGINE_INCLUDES "")
set(LUKER_NATIVE_ENGINE_DEFINITIONS "")
set(LUKER_NATIVE_ENGINE_LIBS "")
set(LUKER_NATIVE_ENGINE_PRIVATE_LIBS "")

# Each engine module owns its own module.cmake so modules compose cleanly
# without touching this top-level file.
include("${CMAKE_CURRENT_SOURCE_DIR}/src/sqlite/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/json/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/image/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/tokenizer/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/sync_git/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/vector/module.cmake")

# ---------------------------------------------------------------------------
# Pure C++20 engine library (strictly decoupled from Node-API / V8)
# ---------------------------------------------------------------------------
add_library(luker_native_engines STATIC ${LUKER_NATIVE_ENGINE_SOURCES})
target_compile_features(luker_native_engines PUBLIC cxx_std_20)
set_target_properties(luker_native_engines PROPERTIES
    CXX_STANDARD 20
    CXX_STANDARD_REQUIRED ON
    CXX_EXTENSIONS OFF
    POSITION_INDEPENDENT_CODE ON
    C_VISIBILITY_PRESET hidden
    CXX_VISIBILITY_PRESET hidden
    VISIBILITY_INLINES_HIDDEN ON
)
target_include_directories(luker_native_engines
    PUBLIC
        "${CMAKE_CURRENT_SOURCE_DIR}/include"
        ${LUKER_NATIVE_ENGINE_INCLUDES}
)
if(LUKER_NATIVE_ENGINE_DEFINITIONS)
    target_compile_definitions(luker_native_engines PRIVATE ${LUKER_NATIVE_ENGINE_DEFINITIONS})
endif()
if(NOT MSVC)
    target_compile_definitions(luker_native_engines PUBLIC _FILE_OFFSET_BITS=64)
endif()
if(LUKER_NATIVE_ENGINE_LIBS)
    target_link_libraries(luker_native_engines PUBLIC ${LUKER_NATIVE_ENGINE_LIBS})
endif()
if(LUKER_NATIVE_ENGINE_PRIVATE_LIBS)
    target_link_libraries(luker_native_engines PRIVATE ${LUKER_NATIVE_ENGINE_PRIVATE_LIBS})
endif()
if(MSVC)
    target_compile_options(luker_native_engines PRIVATE $<$<COMPILE_LANGUAGE:CXX>:/W4 /utf-8> /D_CRT_SECURE_NO_WARNINGS)
else()
    target_compile_options(luker_native_engines PRIVATE $<$<COMPILE_LANGUAGE:CXX>:-Wall -Wextra>)
endif()

# ---------------------------------------------------------------------------
# Static embedded Node-API library (Android native-lib, iOS Luker, host embed)
# ---------------------------------------------------------------------------
if(LUKER_NATIVE_BUILD_STATIC)
    add_library(luker_native_core STATIC ${LUKER_NATIVE_NAPI_SOURCES})
    target_compile_features(luker_native_core PUBLIC cxx_std_20)
    set_target_properties(luker_native_core PROPERTIES
        CXX_STANDARD 20
        CXX_STANDARD_REQUIRED ON
        CXX_EXTENSIONS OFF
        POSITION_INDEPENDENT_CODE ON
        C_VISIBILITY_PRESET hidden
        CXX_VISIBILITY_PRESET hidden
        VISIBILITY_INLINES_HIDDEN ON
    )
    target_include_directories(luker_native_core
        PUBLIC
            "${CMAKE_CURRENT_SOURCE_DIR}/include"
            "${LUKER_NATIVE_NODE_API_INCLUDE_DIR}"
    )
    target_compile_definitions(luker_native_core PUBLIC NAPI_VERSION=8)
    target_link_libraries(luker_native_core PUBLIC luker_native_engines)
    if(MSVC)
        target_compile_options(luker_native_core PRIVATE $<$<COMPILE_LANGUAGE:CXX>:/W4 /utf-8> /D_CRT_SECURE_NO_WARNINGS)
    else()
        target_compile_options(luker_native_core PRIVATE $<$<COMPILE_LANGUAGE:CXX>:-Wall -Wextra>)
    endif()
endif()

# ---------------------------------------------------------------------------
# Standalone shared Node-API library (HarmonyOS isolation from libace_napi)
# ---------------------------------------------------------------------------
if(LUKER_NATIVE_BUILD_SHARED)
    add_library(luker_native SHARED ${LUKER_NATIVE_NAPI_SOURCES})
    target_compile_features(luker_native PUBLIC cxx_std_20)
    set_target_properties(luker_native PROPERTIES
        CXX_STANDARD 20
        CXX_STANDARD_REQUIRED ON
        CXX_EXTENSIONS OFF
        POSITION_INDEPENDENT_CODE ON
        C_VISIBILITY_PRESET hidden
        CXX_VISIBILITY_PRESET hidden
        VISIBILITY_INLINES_HIDDEN ON
    )
    target_include_directories(luker_native
        PUBLIC
            "${CMAKE_CURRENT_SOURCE_DIR}/include"
        PRIVATE
            "${LUKER_NATIVE_NODE_API_INCLUDE_DIR}"
    )
    target_compile_definitions(luker_native PRIVATE NAPI_VERSION=8)
    target_link_libraries(luker_native PRIVATE luker_native_engines)
    if(LUKER_NATIVE_SHARED_LINK_LIBS)
        target_link_libraries(luker_native PRIVATE ${LUKER_NATIVE_SHARED_LINK_LIBS})
    endif()
endif()

# ---------------------------------------------------------------------------
# Desktop Node-API .node addon for host verification and parity testing
# ---------------------------------------------------------------------------
if(LUKER_NATIVE_BUILD_NODE_ADDON)
    set(_luker_addon_sources ${LUKER_NATIVE_NAPI_SOURCES})
    if(MSVC)
        list(APPEND _luker_addon_sources "${CMAKE_CURRENT_SOURCE_DIR}/cmake/win_delay_load_hook.cc")
    endif()

    add_library(luker_native_addon MODULE ${_luker_addon_sources})
    luker_pin_binary_output_dir(luker_native_addon)
    target_compile_features(luker_native_addon PRIVATE cxx_std_20)
    set_target_properties(luker_native_addon PROPERTIES
        CXX_STANDARD 20
        CXX_STANDARD_REQUIRED ON
        CXX_EXTENSIONS OFF
        PREFIX ""
        OUTPUT_NAME "luker_native"
        SUFFIX ".node"
        POSITION_INDEPENDENT_CODE ON
        C_VISIBILITY_PRESET hidden
        CXX_VISIBILITY_PRESET hidden
        VISIBILITY_INLINES_HIDDEN ON
    )
    target_include_directories(luker_native_addon
        PRIVATE
            "${CMAKE_CURRENT_SOURCE_DIR}/include"
            "${LUKER_NATIVE_NODE_API_INCLUDE_DIR}"
    )
    target_compile_definitions(luker_native_addon PRIVATE
        NAPI_VERSION=8
        BUILDING_NODE_EXTENSION
        LUKER_NATIVE_BUILD_ADDON=1
    )
    target_link_libraries(luker_native_addon PRIVATE luker_native_engines)
    if(MSVC)
        target_compile_options(luker_native_addon PRIVATE $<$<COMPILE_LANGUAGE:CXX>:/W4 /utf-8> /D_CRT_SECURE_NO_WARNINGS)
        set(_luker_napi_def "${CMAKE_CURRENT_SOURCE_DIR}/third_party/node-api-headers/def/node_api.def")
        set(_luker_napi_lib "${CMAKE_CURRENT_BINARY_DIR}/node_api.lib")
        string(TOLOWER "${MSVC_CXX_ARCHITECTURE_ID}" _luker_msvc_arch)
        string(TOLOWER "${CMAKE_GENERATOR_PLATFORM}" _luker_gen_plat)
        string(TOLOWER "${CMAKE_SYSTEM_PROCESSOR}" _luker_sys_proc)
        if(_luker_msvc_arch STREQUAL "arm64ec")
            set(_luker_msvc_machine "ARM64EC")
        elseif(_luker_msvc_arch STREQUAL "arm64")
            set(_luker_msvc_machine "ARM64")
        elseif(_luker_msvc_arch STREQUAL "x64")
            set(_luker_msvc_machine "X64")
        elseif(_luker_msvc_arch STREQUAL "x86")
            set(_luker_msvc_machine "X86")
        elseif(_luker_gen_plat STREQUAL "arm64ec")
            set(_luker_msvc_machine "ARM64EC")
        elseif(_luker_gen_plat STREQUAL "arm64")
            set(_luker_msvc_machine "ARM64")
        elseif(_luker_gen_plat STREQUAL "x64")
            set(_luker_msvc_machine "X64")
        elseif(_luker_gen_plat STREQUAL "win32")
            set(_luker_msvc_machine "X86")
        elseif(_luker_sys_proc MATCHES "arm64|aarch64")
            set(_luker_msvc_machine "ARM64")
        elseif(CMAKE_SIZEOF_VOID_P EQUAL 8)
            set(_luker_msvc_machine "X64")
        else()
            set(_luker_msvc_machine "X86")
        endif()
        add_custom_command(
            OUTPUT "${_luker_napi_lib}"
            COMMAND "${CMAKE_AR}" /nologo "/def:${_luker_napi_def}" "/machine:${_luker_msvc_machine}" "/out:${_luker_napi_lib}"
            DEPENDS "${_luker_napi_def}"
            COMMENT "Generating Windows Node-API import library (${_luker_msvc_machine})"
        )
        add_custom_target(luker_napi_import_lib DEPENDS "${_luker_napi_lib}")
        add_dependencies(luker_native_addon luker_napi_import_lib)
        target_link_libraries(luker_native_addon PRIVATE "${_luker_napi_lib}" delayimp.lib)
        target_link_options(luker_native_addon PRIVATE /DELAYLOAD:node.exe)
    elseif(APPLE)
        target_link_options(luker_native_addon PRIVATE -undefined dynamic_lookup)
    elseif(CMAKE_SYSTEM_NAME STREQUAL "Android")
        # Host Node supplies the Node-API entry points at dlopen time; keep them
        # undefined and hide static C++ runtime symbols from this addon.
        target_link_options(luker_native_addon PRIVATE
            -Wl,-z,undefs
            -Wl,--exclude-libs,ALL
        )
    elseif(LUKER_NATIVE_STATIC_STDLIB AND CMAKE_SYSTEM_NAME STREQUAL "Linux")
        target_link_options(luker_native_addon PRIVATE -static-libstdc++ -static-libgcc)
    endif()
endif()

# ---------------------------------------------------------------------------
# Pure C++20 CTest unit test suite
# ---------------------------------------------------------------------------
if(LUKER_NATIVE_BUILD_TESTS)
    enable_testing()

    add_executable(luker_native_core_test
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/native_core_test.cpp"
    )
    luker_pin_binary_output_dir(luker_native_core_test)
    target_compile_features(luker_native_core_test PRIVATE cxx_std_20)
    set_target_properties(luker_native_core_test PROPERTIES
        CXX_STANDARD 20
        CXX_STANDARD_REQUIRED ON
        CXX_EXTENSIONS OFF
    )
    target_include_directories(luker_native_core_test PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/tests"
    )
    target_link_libraries(luker_native_core_test PRIVATE luker_native_engines)
    add_test(NAME luker_native_core_test COMMAND luker_native_core_test)

    # Allow each engine module to define its own standalone CTest target in
    # native-core/src/<mod>/tests.cmake without modifying this file.
    foreach(mod sqlite json image tokenizer sync_git vector)
        if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/src/${mod}/tests.cmake")
            include("${CMAKE_CURRENT_SOURCE_DIR}/src/${mod}/tests.cmake")
            if(TARGET "luker_native_${mod}_test")
                luker_pin_binary_output_dir("luker_native_${mod}_test")
            endif()
        endif()
    endforeach()
endif()
