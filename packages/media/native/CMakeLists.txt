cmake_minimum_required(VERSION 3.15)
project(postkit-rename LANGUAGES C)

add_executable(postkit-rename rename.c)
set_target_properties(postkit-rename PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/bin"
  MSVC_RUNTIME_LIBRARY MultiThreaded)
if(MINGW)
  target_link_options(postkit-rename PRIVATE -municode)
endif()
