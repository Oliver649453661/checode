cmake_minimum_required(VERSION 3.22.1)

project(chehighlights LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(Che_HIGHLIGHTS_ROOT "${CMAKE_SOURCE_DIR}/..")

add_library(
  chehighlights SHARED
  src/main/cpp/cpp-adapter.cpp
  "${Che_HIGHLIGHTS_ROOT}/cpp/HybridCheHighlights.cpp"
  "${Che_HIGHLIGHTS_ROOT}/cpp/Utf16ToUtf8.cpp"
  "${Che_HIGHLIGHTS_ROOT}/cpp/che_highlights.c"
  "${Che_HIGHLIGHTS_ROOT}/Vendor/highlights/highlights.c"
  "${Che_HIGHLIGHTS_ROOT}/Vendor/wasm2c/wasm-rt-impl.c"
  "${Che_HIGHLIGHTS_ROOT}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

include(${CMAKE_SOURCE_DIR}/../nitrogen/generated/android/chehighlights+autolinking.cmake)

target_include_directories(
  chehighlights
  PRIVATE "${Che_HIGHLIGHTS_ROOT}/cpp" "${Che_HIGHLIGHTS_ROOT}/Vendor"
          "${Che_HIGHLIGHTS_ROOT}/Vendor/highlights" "${Che_HIGHLIGHTS_ROOT}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal
# handlers competing with ART's.
target_compile_definitions(
  chehighlights PRIVATE WASM_RT_USE_MMAP=0 WASM_RT_MEMCHECK_BOUNDS_CHECK=1
                       WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# The lexers are generated code; keep them fast in debug builds too.
target_compile_options(chehighlights PRIVATE -O2)

target_link_options(
  chehighlights PRIVATE "-Wl,-z,common-page-size=16384" "-Wl,-z,max-page-size=16384"
)
