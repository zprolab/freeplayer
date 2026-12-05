# FreePlayer — single build entry point.
#
# This tree contains the whole implementation:
#   src/                  platform-neutral C++ (data, metadata, loudness, import,
#                         path/network policy, bridge registry, URL-scheme serving)
#   src/platform/posix|win32.cpp   the only C++ that touches an OS
#   src/platform/apple/   the Apple hosts: shared adapters + macOS/iOS Swift code
#   bridge/fp-shim.js     the injected window.freeplayer surface (one copy)
#   tools/devhost/        the headless host used by the smoke test
#   tests/                C++ unit tests
#
# `shell/` no longer exists: platform code lives under src/platform/**, which is
# exactly the boundary tests/coreNeutrality.test.js enforces.
cmake_minimum_required(VERSION 3.28)

# Must precede project(): CMake probes the Swift compiler inside project(), and
# without a deployment target it defaults to the host macOS version (e.g.
# macosx26.0), which the toolchain's stdlib does not ship.
set(CMAKE_OSX_DEPLOYMENT_TARGET "13.0" CACHE STRING "Minimum supported macOS version")
# Pin the C++ compiler to the Xcode toolchain: if Homebrew LLVM is first on
# PATH, CMake would compile the core with a different libc++ than the Swift
# runtime links (only when a host app is being built).
if(APPLE AND NOT DEFINED CMAKE_CXX_COMPILER AND EXISTS "/usr/bin/clang++")
  set(CMAKE_CXX_COMPILER "/usr/bin/clang++" CACHE FILEPATH "C++ compiler" FORCE)
endif()

project(fpcore VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(FP_SANITIZERS "Build with AddressSanitizer + UndefinedBehaviorSanitizer" OFF)
option(FP_BUILD_TESTS "Build the core unit tests" ON)
option(FP_BUILD_DEVHOST "Build the headless HTTP dev/smoke host" ON)
option(FP_BUILD_MACOS_APP "Build the macOS host (Swift) when on Apple platforms" ON)
option(FP_WERROR "Treat warnings as errors" OFF)

# Sanitizers are scoped to the C++ targets below: add_compile_options() would
# also hand -fsanitize to swiftc, which rejects it.
set(FP_SAN_FLAGS "")
if(FP_SANITIZERS)
  set(FP_SAN_FLAGS -fsanitize=address,undefined -fno-omit-frame-pointer -g)
endif()

# SQLite is a C dependency, not platform code: Apple/Linux hosts use the system
# library (Homebrew/apt), while a Windows host or CI image points FP_SQLITE_DIR
# at a vendored amalgamation (sqlite3.c + sqlite3.h) so every platform compiles
# the same bytes.
find_package(SQLite3 QUIET)
if(NOT SQLite3_FOUND AND FP_SQLITE_DIR)
  if(EXISTS "${FP_SQLITE_DIR}/sqlite3.c" AND EXISTS "${FP_SQLITE_DIR}/sqlite3.h")
    add_library(fp_sqlite STATIC "${FP_SQLITE_DIR}/sqlite3.c")
    target_include_directories(fp_sqlite PUBLIC "${FP_SQLITE_DIR}")
    add_library(SQLite3::SQLite3 ALIAS fp_sqlite)
    set(SQLite3_FOUND TRUE)
  endif()
endif()
if(NOT SQLite3_FOUND)
  message(FATAL_ERROR
    "SQLite3 not found. Install the system package (brew install sqlite / apt install libsqlite3-dev) "
    "or pass -DFP_SQLITE_DIR=<directory containing sqlite3.c and sqlite3.h>.")
endif()

# Sources are globbed so that parallel porting tracks never have to edit this
# file. FP_MODULE isolates one module for development builds; CI/shipped builds
# use the default (all modules).
set(FP_MODULE "" CACHE STRING
    "Build only shared sources plus one src/<module>/ directory (dev isolation)")
if(FP_MODULE)
  file(GLOB FP_SRC CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/src/*.cpp")
  # The bridge dispatcher, the C ABI and the library layer are dependencies of
  # every module build: core.cpp registers bridge methods against Library.
  file(GLOB FP_SHARED_MOD_SRC CONFIGURE_DEPENDS
       "${CMAKE_CURRENT_SOURCE_DIR}/src/bridge/*.cpp")
  file(GLOB FP_LIB_SRC CONFIGURE_DEPENDS
       "${CMAKE_CURRENT_SOURCE_DIR}/src/library/*.cpp")
  file(GLOB FP_MOD_SRC CONFIGURE_DEPENDS
       "${CMAKE_CURRENT_SOURCE_DIR}/src/${FP_MODULE}/*.cpp")
  list(APPEND FP_SRC ${FP_SHARED_MOD_SRC} ${FP_LIB_SRC} ${FP_MOD_SRC})
  list(REMOVE_DUPLICATES FP_SRC)
else()
  file(GLOB_RECURSE FP_SRC CONFIGURE_DEPENDS
       "${CMAKE_CURRENT_SOURCE_DIR}/src/*.cpp")
endif()

# The DDL lives in schema/*.sql as the single source of truth. The generated
# translation unit is committed (scripts/gen-core-schema.mjs) because the
# XcodeGen/iOS build cannot run CMake configure steps; tests/coreSchemaGenerated
# guards the drift between the SQL and the generated file.
file(GLOB FP_GENERATED_SRC CONFIGURE_DEPENDS
     "${CMAKE_CURRENT_SOURCE_DIR}/generated/*.cpp")

add_library(fpcore STATIC ${FP_SRC} ${FP_GENERATED_SRC})
target_include_directories(fpcore PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
# Internal headers (src/host.hpp, src/worker_pool.hpp) are shared between
# modules, so the source root is on the private include path as well.
target_include_directories(fpcore PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")
# PUBLIC: db.hpp exposes sqlite3.h to the library layer and the tests.
target_link_libraries(fpcore PUBLIC SQLite3::SQLite3)

target_compile_options(fpcore PRIVATE ${FP_SAN_FLAGS} -Wall -Wextra -Wno-unused-parameter)
if(FP_WERROR)
  target_compile_options(fpcore PRIVATE -Werror)
endif()

# Size budget (D9: "same order as the 493 KB macOS binary"). Release builds are
# optimised for size and drop dead sections. -fno-rtti is safe here: the core
# uses no dynamic_cast/typeid (grep it before re-enabling RTTI).
if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
  target_compile_options(fpcore PRIVATE
    $<$<CONFIG:Release>:-Oz;-fno-rtti;-ffunction-sections;-fdata-sections>)
elseif(MSVC)
  target_compile_options(fpcore PRIVATE $<$<CONFIG:Release>:/O1;/GR-;/Gy>)
  target_link_options(fpcore INTERFACE $<$<CONFIG:Release>:/OPT:REF,/OPT:ICF>)
endif()

# Headless dev/smoke host: serves dist/ over loopback HTTP, exposes the bridge
# over the same origin and drives the real core. POSIX-only for now; the Windows
# host arrives under src/platform/windows.
if(FP_BUILD_DEVHOST AND NOT WIN32)
  file(GLOB FP_DEVHOST_SRC CONFIGURE_DEPENDS
       "${CMAKE_CURRENT_SOURCE_DIR}/tools/devhost/*.cpp")
  if(FP_DEVHOST_SRC)
    add_executable(fp_devhost ${FP_DEVHOST_SRC})
    target_link_libraries(fp_devhost PRIVATE fpcore)
    target_compile_options(fp_devhost PRIVATE ${FP_SAN_FLAGS} -Wall -Wextra -Wno-unused-parameter)
    target_link_options(fp_devhost PRIVATE ${FP_SAN_FLAGS})
  endif()
endif()

if(FP_BUILD_TESTS)
  enable_testing()
  if(FP_MODULE)
    file(GLOB FP_TEST_SRC CONFIGURE_DEPENDS
         "${CMAKE_CURRENT_SOURCE_DIR}/tests/main.cpp"
         "${CMAKE_CURRENT_SOURCE_DIR}/tests/test_util.cpp"
         "${CMAKE_CURRENT_SOURCE_DIR}/tests/${FP_MODULE}_test.cpp"
         "${CMAKE_CURRENT_SOURCE_DIR}/tests/${FP_MODULE}_*_test.cpp"
         # The C ABI/core integration test exercises the whole facade; it is
         # useful in every isolated module build.
         "${CMAKE_CURRENT_SOURCE_DIR}/tests/capi_test.cpp")
  else()
    file(GLOB_RECURSE FP_TEST_SRC CONFIGURE_DEPENDS
         "${CMAKE_CURRENT_SOURCE_DIR}/tests/*.cpp")
  endif()
  add_executable(fp_tests ${FP_TEST_SRC})
  target_link_libraries(fp_tests PRIVATE fpcore)
  target_compile_options(fp_tests PRIVATE ${FP_SAN_FLAGS})
  target_link_options(fp_tests PRIVATE ${FP_SAN_FLAGS})
  add_test(NAME fp_tests COMMAND fp_tests)
endif()

# ── Apple host (Swift): macOS app + shared platform adapters ────────────────
# The iOS app is built by XcodeGen from platform/apple/project.yml; it compiles
# the same fpcore sources plus the iOS source set. Both are hosts, not core.
if(APPLE AND FP_BUILD_MACOS_APP)
  enable_language(Swift)
  set(CMAKE_Swift_FLAGS "-Osize")

  set(FP_APPLE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/src/platform/apple")
  set(SWIFT_SOURCES
    ${FP_APPLE_DIR}/macos/main.swift
    ${FP_APPLE_DIR}/shared/AppContext.swift
    ${FP_APPLE_DIR}/shared/BridgeBootstrap.swift
    ${FP_APPLE_DIR}/shared/BridgeHandler.swift
    ${FP_APPLE_DIR}/shared/BridgeShim.swift
    ${FP_APPLE_DIR}/shared/CoreBridge.swift
    ${FP_APPLE_DIR}/shared/DebugLog.swift
    ${FP_APPLE_DIR}/shared/HostServices.swift
    ${FP_APPLE_DIR}/shared/NavGate.swift
    ${FP_APPLE_DIR}/shared/PlatformBridge.swift
    ${FP_APPLE_DIR}/shared/SchemeHandler.swift
    ${FP_APPLE_DIR}/macos/AppDelegate.swift
    ${FP_APPLE_DIR}/macos/AudioRouteMonitor.swift
    ${FP_APPLE_DIR}/macos/Windows.swift
    ${FP_APPLE_DIR}/macos/Tray.swift
    ${FP_APPLE_DIR}/macos/PluginFS.swift
    ${FP_APPLE_DIR}/macos/MacPlatformBridge.swift
  )

  add_executable(FreePlayerShell ${SWIFT_SOURCES})
  # Swift needs -I to discover the module map (include/module.modulemap) so
  # `import FPCore` resolves; the include dir also feeds the C++ headers.
  target_include_directories(FreePlayerShell PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include")
  target_compile_options(FreePlayerShell PRIVATE
    "-I${CMAKE_CURRENT_SOURCE_DIR}/include")
  set_target_properties(FreePlayerShell PROPERTIES
    OUTPUT_NAME FreePlayerShell
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
  )
  # Drop unreferenced sections from the C++ core and the Swift glue. The Swift
  # driver forwards linker flags via -Xlinker (it rejects -Wl,...).
  target_link_options(FreePlayerShell PRIVATE "-Xlinker" "-dead_strip")
  target_link_libraries(FreePlayerShell
    fpcore
    "-framework Cocoa"
    "-framework WebKit"
    "-framework AVFoundation"
    "-framework CoreMedia"
    "-framework AudioToolbox"
    "-framework CoreAudio"
    "-framework MediaPlayer"
    "-framework ServiceManagement"
    "-framework UserNotifications"
    "-framework UniformTypeIdentifiers"
    "-lsqlite3"
  )

  # ── developer convenience targets (mirror the old Makefile targets) ──────
  add_custom_target(logo
    COMMAND node scripts/icons.mjs
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/..
    COMMENT "regenerating the macOS/iOS icons"
  )
  add_custom_target(bundle
    COMMAND bash scripts/bundle.sh
    DEPENDS FreePlayerShell
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/..
    COMMENT "bundling FreePlayer.app"
  )
  add_custom_target(run
    COMMAND ${CMAKE_BINARY_DIR}/FreePlayerShell
    DEPENDS FreePlayerShell
  )
  add_custom_target(clean-all
    COMMAND ${CMAKE_COMMAND} -E rm -rf ${CMAKE_BINARY_DIR}
    COMMENT "removing cmake build dir"
  )
endif()
