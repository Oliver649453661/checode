set(CheH_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")

add_library(CheHighlightsLexer STATIC
  "${CheH_LEXER}/che_highlights.c"
  "${CheH_LEXER}/Vendor/highlights/highlights.c"
  "${CheH_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${CheH_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

set_target_properties(CheHighlightsLexer PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
)

target_include_directories(CheHighlightsLexer
  PUBLIC "${CheH_LEXER}/include"
  PRIVATE
    "${CheH_LEXER}"
    "${CheH_LEXER}/Vendor"
    "${CheH_LEXER}/Vendor/highlights"
    "${CheH_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(CheHighlightsLexer PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(CheHighlightsLexer PRIVATE -O2)

target_link_libraries(CheHighlights CheHighlightsLexer)
