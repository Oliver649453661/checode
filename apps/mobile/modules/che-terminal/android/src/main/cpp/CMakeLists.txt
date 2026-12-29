cmake_minimum_required(VERSION 3.22.1)

project(cheterminal LANGUAGES CXX)

add_library(ghostty-vt SHARED IMPORTED)
set_target_properties(
  ghostty-vt
  PROPERTIES IMPORTED_LOCATION
             "${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libghostty-vt.so"
)

add_library(cheterminal SHARED che_terminal_jni.cpp)

target_include_directories(
  cheterminal
  PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../../../../../../../../native/libghostty-vt/include"
          "${CMAKE_CURRENT_SOURCE_DIR}/../../../../../../../../native/che-terminal"
)

target_link_options(
  cheterminal PRIVATE "-Wl,-z,common-page-size=16384" "-Wl,-z,max-page-size=16384"
)

target_link_libraries(cheterminal PRIVATE ghostty-vt log)
