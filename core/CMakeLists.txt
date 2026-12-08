# FreePlayer — single build entry point.
#
# This tree contains the whole implementation:
#   src/                  platform-neutral C++ (data, metadata, loudness, import,
#                         path/network policy, bridge registry, URL-scheme serving)
#   src/platform/posix|win32.cpp   the only C++ that touches an OS
#   src/platform/apple/   the Apple hosts: shared adapters + macOS/iOS Swift code
#   src/platform/windows/ the Win32/WebView2 host (only built into FreePlayer.exe)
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

project(fpcore VERSION 0.1.0 LANGUAGES C CXX)

# Windows has two clang spellings. clang-cl reports MSVC=true; the upstream
# clang driver (`clang --target=x86_64-pc-windows-msvc`) reports a GNU-like
# command line but still targets the MSVC ABI: same CRT, same Windows SDK, same
# WRL/COM headers. Detect the second one so Windows can be built with the same
# LLVM toolchain as macOS/iOS/Linux instead of also requiring cl.exe.
set(FP_CLANG_MSVC_ABI OFF)
if(WIN32 AND CMAKE_CXX_COMPILER_ID MATCHES "Clang" AND NOT MSVC)
  execute_process(COMMAND "${CMAKE_CXX_COMPILER}" -dumpmachine
                  OUTPUT_VARIABLE _fp_clang_triple OUTPUT_STRIP_TRAILING_WHITESPACE
                  ERROR_QUIET)
  if(_fp_clang_triple MATCHES "windows-msvc")
    set(FP_CLANG_MSVC_ABI TRUE)
  else()
    message(FATAL_ERROR
      "On Windows the upstream clang driver must target the MSVC ABI "
      "(-DCMAKE_CXX_FLAGS=--target=x86_64-pc-windows-msvc); this clang reports "
      "'${_fp_clang_triple}'.")
  endif()
endif()

# The source tree is UTF-8 (Chinese test strings and UI comments). MSVC assumes
# the active ANSI code page otherwise, which turns a trailing lead byte into a
# "newline in string literal" (C2001) on a line that is perfectly valid UTF-8.
if(MSVC)
  add_compile_options(/utf-8)
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(FP_SANITIZERS "Build with AddressSanitizer + UndefinedBehaviorSanitizer" OFF)
option(FP_BUILD_TESTS "Build the core unit tests" ON)
option(FP_BUILD_DEVHOST "Build the headless HTTP dev/smoke host" ON)
option(FP_BUILD_MACOS_APP "Build the macOS host (Swift) when on Apple platforms" ON)
option(FP_BUILD_WINDOWS_APP "Build the Win32/WebView2 host on Windows" ON)
option(FP_FETCH_SQLITE
       "Download the SQLite amalgamation when no system SQLite is found (Windows)" ON)
option(FP_FETCH_WEBVIEW2
       "Download the WebView2 SDK when it is not in the NuGet cache (Windows)" ON)
option(FP_LTO
       "Enable link-time optimisation for Release builds on Windows (smaller/slower to link)" OFF)
option(FP_WERROR "Treat warnings as errors" OFF)

# Link-time optimisation: applied to every C/C++ target created below. Kept
# Windows-only so the Apple host (Swift) and the POSIX targets keep their
# existing build behaviour.
if(WIN32 AND FP_LTO)
  set(CMAKE_INTERPROCEDURAL_OPTIMIZATION_RELEASE TRUE)
endif()

# Sanitizers are scoped to the C++ targets below: add_compile_options() would
# also hand -fsanitize to swiftc, which rejects it.
set(FP_SAN_FLAGS "")
if(FP_SANITIZERS)
  if(MSVC)
    # clang-style -fsanitize=address,undefined is rejected by cl; MSVC only has
    # ASan and it must be enabled at compile and link time.
    set(FP_SAN_FLAGS /fsanitize=address)
  else()
    set(FP_SAN_FLAGS -fsanitize=address,undefined -fno-omit-frame-pointer -g)
  endif()
endif()

# SQLite is a C dependency, not platform code: Apple/Linux hosts use the system
# library (Homebrew/apt), while a Windows host or CI image points FP_SQLITE_DIR
# at a vendored amalgamation (sqlite3.c + sqlite3.h) so every platform compiles
# the same bytes.
find_package(SQLite3 QUIET)
if(NOT SQLite3_FOUND AND WIN32 AND FP_FETCH_SQLITE)
  # A Windows checkout has no system SQLite dev package. Fetch the official
  # amalgamation once into the build tree so `cmake -S core -B build/win -G
  # Ninja` works out of the box; -DFP_SQLITE_DIR=... still wins for offline
  # builds (CI can cache the directory).
  set(FP_SQLITE_FETCH_DIR "${CMAKE_BINARY_DIR}/third_party/sqlite")
  if(NOT EXISTS "${FP_SQLITE_FETCH_DIR}/sqlite3.c")
    message(STATUS "SQLite3 not found; downloading the amalgamation")
    set(_sqlite_zip "${CMAKE_BINARY_DIR}/third_party/sqlite-amalgamation.zip")
    file(DOWNLOAD
         "https://www.sqlite.org/2024/sqlite-amalgamation-3460100.zip"
         "${_sqlite_zip}" TLS_VERIFY ON STATUS _sqlite_status
         TIMEOUT 600)
    list(GET _sqlite_status 0 _sqlite_code)
    if(NOT _sqlite_code EQUAL 0)
      file(REMOVE "${_sqlite_zip}")
      message(FATAL_ERROR
        "Could not download the SQLite amalgamation (${_sqlite_status}). "
        "Pass -DFP_SQLITE_DIR=<dir with sqlite3.c + sqlite3.h> for an offline build.")
    endif()
    file(ARCHIVE_EXTRACT INPUT "${_sqlite_zip}" DESTINATION "${CMAKE_BINARY_DIR}/third_party")
    file(GLOB _sqlite_extracted "${CMAKE_BINARY_DIR}/third_party/sqlite-amalgamation-*/sqlite3.c")
    if(NOT _sqlite_extracted)
      message(FATAL_ERROR "SQLite archive did not contain sqlite3.c")
    endif()
    get_filename_component(_sqlite_src_dir "${_sqlite_extracted}" DIRECTORY)
    file(COPY "${_sqlite_src_dir}/" DESTINATION "${FP_SQLITE_FETCH_DIR}")
  endif()
  set(FP_SQLITE_DIR "${FP_SQLITE_FETCH_DIR}" CACHE PATH "SQLite amalgamation directory")
endif()

if(NOT SQLite3_FOUND AND FP_SQLITE_DIR)
  # CMake strings treat '\' as an escape ("C:\Users\..." fails with
  # "Invalid character escape '\U'"), and Windows users naturally paste native
  # paths. Normalise once so both separators work.
  file(TO_CMAKE_PATH "${FP_SQLITE_DIR}" FP_SQLITE_DIR)
  if(EXISTS "${FP_SQLITE_DIR}/sqlite3.c" AND EXISTS "${FP_SQLITE_DIR}/sqlite3.h")
    add_library(fp_sqlite STATIC "${FP_SQLITE_DIR}/sqlite3.c")
    target_include_directories(fp_sqlite PUBLIC "${FP_SQLITE_DIR}")
    # Windows compiles the amalgamation itself, so it can drop features the
    # core never calls (loadable extensions, deprecated APIs, shared cache).
    # macOS/iOS/Linux use the system SQLite and are unaffected.
    target_compile_definitions(fp_sqlite PRIVATE
      SQLITE_OMIT_LOAD_EXTENSION
      SQLITE_OMIT_DEPRECATED
      SQLITE_OMIT_SHARED_CACHE)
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
# Host directories under src/platform/** are per-target, not part of the
# portable library: the Windows host needs WebView2/Win32 and is only compiled
# into FreePlayer.exe (the Apple host is Swift and is not globbed as C++).
list(FILTER FP_SRC EXCLUDE REGEX "[/\\\\]src[/\\\\]platform[/\\\\]windows[/\\\\]")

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

if(MSVC)
  # MSVC spells the warning switches differently (and -Wextra/-Wno-unused-param
  # are unknown options there, which CMake forwards as D9002 noise).
  target_compile_options(fpcore PRIVATE ${FP_SAN_FLAGS} /W4 /permissive- /utf-8)
  if(FP_WERROR)
    target_compile_options(fpcore PRIVATE /WX)
  endif()
else()
  target_compile_options(fpcore PRIVATE ${FP_SAN_FLAGS} -Wall -Wextra -Wno-unused-parameter)
  if(FP_WERROR)
    target_compile_options(fpcore PRIVATE -Werror)
  endif()
endif()

# Winsock only, for fp::platform::resolveHost (POSIX gets it from libc).
if(WIN32)
  target_link_libraries(fpcore PUBLIC ws2_32)
endif()

# Size budget (D9: "same order as the 493 KB macOS binary"). Release builds are
# optimised for size and drop dead sections. -fno-rtti is safe here: the core
# uses no dynamic_cast/typeid (grep it before re-enabling RTTI).
# MSVC and clang-cl both report MSVC=true and accept the MSVC spellings
# (/O1 /GR- /Gy); the GCC-style flags below are for non-Windows clang/GCC only.
if(MSVC)
  target_compile_options(fpcore PRIVATE $<$<CONFIG:Release>:/O1;/GR-;/Gy>)
  if(FP_LTO)
    # /GL comes from CMAKE_INTERPROCEDURAL_OPTIMIZATION_RELEASE; /Gw lets LTCG
    # also remove/merge unused global data, /Zc:inline drops unreferenced
    # inline functions before the link.
    target_compile_options(fpcore PRIVATE $<$<CONFIG:Release>:/Gw;/Zc:inline>)
  endif()
  # Separate expressions: a `;` inside one unquoted generator expression would
  # be expanded as a CMake list separator.
  target_link_options(fpcore INTERFACE
    $<$<CONFIG:Release>:/OPT:REF>
    $<$<CONFIG:Release>:/OPT:ICF>)
elseif(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
  target_compile_options(fpcore PRIVATE
    $<$<CONFIG:Release>:-Oz;-fno-rtti;-ffunction-sections;-fdata-sections>)
endif()

# Headless dev/smoke host: serves dist/ over loopback HTTP, exposes the bridge
# over the same origin and drives the real core. POSIX-only (Winsock version of
# this loopback server lives in the Windows host under src/platform/windows).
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

# ── Windows host (Win32 + WebView2) ─────────────────────────────────────────
# A native x64/ARM64 window hosting the same web bundle the Apple hosts load:
# a loopback HTTP origin serves dist/ and the library media (Range included),
# `window.chrome.webview.postMessage` carries the bridge, and the host
# implements the platform-only methods (pickers, tray, login item) plus the
# fp_host_services mechanisms (Media Foundation, WIC, WinHTTP, code page text).
#
# CMake can fetch both native dependencies on a clean machine:
#   - SQLite amalgamation (see above; -DFP_SQLITE_DIR for offline builds),
#   - Microsoft.Web.WebView2 (NuGet package, -DFP_WEBVIEW2_DIR for offline).
if(WIN32 AND FP_BUILD_WINDOWS_APP)
  if(NOT MSVC AND NOT FP_CLANG_MSVC_ABI)
    message(FATAL_ERROR
      "The WebView2 host uses the WRL COM headers, which need an MSVC-ABI "
      "compiler: MSVC (Visual Studio 2022/2026 or Build Tools), clang-cl, or "
      "clang with a *-windows-msvc target triple.")
  endif()

  enable_language(RC)
  set(FP_WINDOWS_DIR "${CMAKE_CURRENT_SOURCE_DIR}/src/platform/windows")

  # ── WebView2 SDK ─────────────────────────────────────────────────────────
  set(FP_WEBVIEW2_VERSION "1.0.3719.77" CACHE STRING
      "Microsoft.Web.WebView2 NuGet package version to use/fetch")
  if(NOT FP_WEBVIEW2_DIR)
    # 1. The NuGet cache (VS/dotnet users usually already have it).
    if(DEFINED ENV{USERPROFILE})
      file(GLOB _wv2_candidates
           "$ENV{USERPROFILE}/.nuget/packages/microsoft.web.webview2/*/build/native")
      if(_wv2_candidates)
        list(SORT _wv2_candidates COMPARE NATURAL ORDER DESCENDING)
        list(GET _wv2_candidates 0 _wv2_cached)
        if(EXISTS "${_wv2_cached}/include/WebView2.h")
          set(FP_WEBVIEW2_DIR "${_wv2_cached}")
          message(STATUS "WebView2 SDK: ${FP_WEBVIEW2_DIR} (NuGet cache)")
        endif()
      endif()
    endif()
  endif()
  if(NOT FP_WEBVIEW2_DIR AND FP_FETCH_WEBVIEW2)
    set(_wv2_root "${CMAKE_BINARY_DIR}/_deps/webview2")
    if(NOT EXISTS "${_wv2_root}/build/native/include/WebView2.h")
      message(STATUS "WebView2 SDK not found; downloading ${FP_WEBVIEW2_VERSION}")
      set(_wv2_nupkg "${CMAKE_BINARY_DIR}/_deps/webview2.nupkg")
      file(DOWNLOAD
           "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${FP_WEBVIEW2_VERSION}"
           "${_wv2_nupkg}" TLS_VERIFY ON STATUS _wv2_status TIMEOUT 120)
      list(GET _wv2_status 0 _wv2_code)
      if(NOT _wv2_code EQUAL 0)
        file(REMOVE "${_wv2_nupkg}")
        message(FATAL_ERROR
          "Could not download Microsoft.Web.WebView2 ${FP_WEBVIEW2_VERSION} "
          "(${_wv2_status}). Pass -DFP_WEBVIEW2_DIR=<...>/build/native for an offline build.")
      endif()
      file(ARCHIVE_EXTRACT INPUT "${_wv2_nupkg}" DESTINATION "${_wv2_root}")
    endif()
    if(EXISTS "${_wv2_root}/build/native/include/WebView2.h")
      set(FP_WEBVIEW2_DIR "${_wv2_root}/build/native")
    endif()
  endif()
  if(NOT FP_WEBVIEW2_DIR OR NOT EXISTS "${FP_WEBVIEW2_DIR}/include/WebView2.h")
    message(FATAL_ERROR
      "WebView2 SDK not found. Install the Microsoft.Web.WebView2 NuGet package and pass "
      "-DFP_WEBVIEW2_DIR=<package>/build/native, or allow FP_FETCH_WEBVIEW2 (default ON).")
  endif()

  # Loader architecture: the NuGet package ships x64/x86/arm64 separately.
  set(FP_WINDOWS_TARGET_ARCH "x64")
  if(CMAKE_GENERATOR_PLATFORM)
    string(TOLOWER "${CMAKE_GENERATOR_PLATFORM}" FP_WINDOWS_TARGET_ARCH)
  elseif(DEFINED ENV{VSCMD_ARG_TGT_ARCH})
    string(TOLOWER "$ENV{VSCMD_ARG_TGT_ARCH}" FP_WINDOWS_TARGET_ARCH)
  elseif(CMAKE_CXX_COMPILER_ARCHITECTURE_ID MATCHES "ARM64")
    set(FP_WINDOWS_TARGET_ARCH "arm64")
  elseif(CMAKE_SIZEOF_VOID_P EQUAL 4)
    set(FP_WINDOWS_TARGET_ARCH "x86")
  endif()
  if(FP_WINDOWS_TARGET_ARCH STREQUAL "win32")
    set(FP_WINDOWS_TARGET_ARCH "x86")
  endif()
  set(FP_WEBVIEW2_LOADER
      "${FP_WEBVIEW2_DIR}/${FP_WINDOWS_TARGET_ARCH}/WebView2LoaderStatic.lib")
  if(NOT EXISTS "${FP_WEBVIEW2_LOADER}")
    message(FATAL_ERROR
      "WebView2 loader for '${FP_WINDOWS_TARGET_ARCH}' not found at ${FP_WEBVIEW2_LOADER}.")
  endif()
  message(STATUS "Windows host target architecture: ${FP_WINDOWS_TARGET_ARCH}")

  # ── the injected renderer shim ───────────────────────────────────────────
  # The one platform-neutral fp-shim.js is embedded at configure time, exactly
  # like the Apple build embeds the generated Swift copy (no runtime file next
  # to the exe, no host-specific copy of the JS contract).
  set(FP_WINDOWS_SHIM_CPP "${CMAKE_BINARY_DIR}/generated/windows_bridge_shim.cpp")
  file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/generated")
  file(READ "${CMAKE_CURRENT_SOURCE_DIR}/bridge/fp-shim.js" FP_SHIM_JS_SOURCE)
  configure_file("${FP_WINDOWS_DIR}/shim_embed.cpp.in"
                 "${FP_WINDOWS_SHIM_CPP}" @ONLY)
  set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
               "${CMAKE_CURRENT_SOURCE_DIR}/bridge/fp-shim.js")

  file(GLOB FP_WINDOWS_SRC CONFIGURE_DEPENDS "${FP_WINDOWS_DIR}/*.cpp")

  add_executable(FreePlayer WIN32
    ${FP_WINDOWS_SRC}
    ${FP_WINDOWS_SHIM_CPP}
    "${FP_WINDOWS_DIR}/assets/FreePlayer.ico"
    "${FP_WINDOWS_DIR}/app.rc")
  target_include_directories(FreePlayer PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${FP_WEBVIEW2_DIR}/include")
  target_compile_definitions(FreePlayer PRIVATE
    UNICODE _UNICODE
    WIN32_LEAN_AND_MEAN NOMINMAX
    _WIN32_WINNT=0x0A00
    FP_CORE_VERSION="${PROJECT_VERSION}")
  # Both MSVC and the clang driver targeting the MSVC ABI accept the diagnostic
  # and link options below, but spell them differently: /W4 vs -Wall, and linker
  # switches either bare (/MANIFEST:EMBED) or through -Wl, on the clang driver.
  if(MSVC)
    target_compile_options(FreePlayer PRIVATE ${FP_SAN_FLAGS} /W4 /utf-8 /permissive-)
  else()
    target_compile_options(FreePlayer PRIVATE ${FP_SAN_FLAGS} -Wall -Wextra -Wno-unused-parameter)
  endif()
  if(FP_LTO)
    if(MSVC)
      target_compile_options(FreePlayer PRIVATE $<$<CONFIG:Release>:/Gw;/Zc:inline>)
    else()
      target_compile_options(FreePlayer PRIVATE
        $<$<CONFIG:Release>:-ffunction-sections;-fdata-sections>)
    endif()
  endif()
  if(MSVC)
    target_link_options(FreePlayer PRIVATE
      ${FP_SAN_FLAGS}
      "/MANIFEST:EMBED"
      "/MANIFESTINPUT:${FP_WINDOWS_DIR}/app.manifest")
  else()
    target_link_options(FreePlayer PRIVATE
      ${FP_SAN_FLAGS}
      "-Wl,/MANIFEST:EMBED"
      "-Wl,/MANIFESTINPUT:${FP_WINDOWS_DIR}/app.manifest")
  endif()
  target_link_libraries(FreePlayer PRIVATE
    fpcore
    "${FP_WEBVIEW2_LOADER}"
    ws2_32
    winhttp
    windowscodecs
    mfplat
    mfreadwrite
    mfuuid
    mf
    bcrypt
    ole32
    oleaut32
    uuid
    shell32
    shlwapi
    user32
    gdi32
    advapi32
    comctl32
    dwmapi
    propsys
    version
  )
  set_target_properties(FreePlayer PROPERTIES
    OUTPUT_NAME FreePlayer
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}")

  # Bundle the built web assets next to the exe so a plain build is runnable:
  # build/win/FreePlayer.exe + build/win/web/. The packaging script zips both.
  set(FP_WEB_DIST_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../dist" CACHE PATH
      "Built web bundle (pnpm build) copied next to the Windows host")
  if(EXISTS "${FP_WEB_DIST_DIR}/index.html")
    add_custom_command(TARGET FreePlayer POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E rm -rf "${CMAKE_BINARY_DIR}/web"
      COMMAND ${CMAKE_COMMAND} -E copy_directory
              "${FP_WEB_DIST_DIR}" "${CMAKE_BINARY_DIR}/web"
      COMMENT "copying the web bundle next to FreePlayer.exe")
  else()
    message(WARNING
      "dist/index.html not found (${FP_WEB_DIST_DIR}); the Windows host builds but has no "
      "UI to serve until `pnpm build` runs and the target is rebuilt.")
  endif()

  add_custom_target(windows-run
    COMMAND ${CMAKE_BINARY_DIR}/FreePlayer.exe
    DEPENDS FreePlayer)
endif()
