cmake_minimum_required(VERSION 3.16)
project(costlens_demo_cpp LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

enable_testing()

add_executable(demo_app main.cpp)
add_executable(test_analytics test_analytics.cpp)
add_test(NAME analytics_unit_tests COMMAND test_analytics)
