set(Che_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(Che_GHOSTTY_JNILIBS "${Che_REPO_ROOT}/apps/mobile/modules/che-terminal/android/src/main/jniLibs")

add_library(che-ghostty-vt SHARED IMPORTED)
set_target_properties(
  che-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${Che_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  CheTerminal
  PRIVATE "${Che_REPO_ROOT}/native/libghostty-vt/include" "${Che_REPO_ROOT}/native/che-terminal"
)

target_link_libraries(CheTerminal che-ghostty-vt log)

# CheTerminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops CheTerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/CheTerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${Che_REPO_ROOT}/native/libghostty-vt/include" "${Che_REPO_ROOT}/native/che-terminal"
)
target_link_libraries(NitroUIRuntime PRIVATE che-ghostty-vt log)
