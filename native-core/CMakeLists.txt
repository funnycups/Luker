cmake_minimum_required(VERSION 3.20)

project(luker_native_core VERSION 0.1.0 LANGUAGES C CXX)

option(LUKER_NATIVE_BUILD_STATIC "Build static luker_native_core library for mobile/host embedding" ON)
option(LUKER_NATIVE_BUILD_SHARED "Build standalone shared libluker_native library (e.g. HarmonyOS)" OFF)
option(LUKER_NATIVE_BUILD_NODE_ADDON "Build desktop Node-API .node addon for host verification" OFF)
option(LUKER_NATIVE_BUILD_TESTS "Build pure C++20 CTest unit tests (zero Node/N-API dependency)" OFF)

set(LUKER_NATIVE_NODE_API_INCLUDE_DIR
    "${CMAKE_CURRENT_SOURCE_DIR}/third_party/node-api-headers/include"
    CACHE PATH "Directory containing standard C Node-API headers"
)

set(LUKER_NATIVE_ENGINE_SOURCES
    "${CMAKE_CURRENT_SOURCE_DIR}/src/core_metadata.cpp"
)
set(LUKER_NATIVE_NAPI_SOURCES
    "${CMAKE_CURRENT_SOURCE_DIR}/src/napi_entry.cpp"
)
set(LUKER_NATIVE_ENGINE_INCLUDES "")
set(LUKER_NATIVE_ENGINE_DEFINITIONS "")
set(LUKER_NATIVE_ENGINE_LIBS "")

# Each engine module owns its own module.cmake so modules compose cleanly
# without touching this top-level file.
include("${CMAKE_CURRENT_SOURCE_DIR}/src/sqlite/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/json/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/image/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/tokenizer/module.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/src/sync_git/module.cmake")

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
if(LUKER_NATIVE_ENGINE_LIBS)
    target_link_libraries(luker_native_engines PUBLIC ${LUKER_NATIVE_ENGINE_LIBS})
endif()
if(MSVC)
    target_compile_options(luker_native_engines PRIVATE /W4)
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
        target_compile_options(luker_native_core PRIVATE /W4)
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
    add_library(luker_native_addon MODULE ${LUKER_NATIVE_NAPI_SOURCES})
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
    if(APPLE)
        target_link_options(luker_native_addon PRIVATE -undefined dynamic_lookup)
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
    foreach(mod sqlite json image tokenizer sync_git)
        if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/src/${mod}/tests.cmake")
            include("${CMAKE_CURRENT_SOURCE_DIR}/src/${mod}/tests.cmake")
        endif()
    endforeach()
endif()
