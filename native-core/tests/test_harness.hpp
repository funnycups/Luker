#pragma once

#include <cstdlib>
#include <functional>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace luker::test {

struct TestCase {
    std::string name;
    std::function<void()> fn;
};

inline std::vector<TestCase>& registry() {
    static std::vector<TestCase> cases;
    return cases;
}

struct Registrar {
    Registrar(const char* name, std::function<void()> fn) {
        registry().push_back(TestCase{name, std::move(fn)});
    }
};

struct AssertionFailure {
    std::string message;
};

inline int run_all() {
    int passed = 0;
    int failed = 0;
    for (const auto& tc : registry()) {
        try {
            tc.fn();
            std::cout << "[PASS] " << tc.name << "\n";
            ++passed;
        } catch (const AssertionFailure& fail) {
            std::cerr << "[FAIL] " << tc.name << ": " << fail.message << "\n";
            ++failed;
        } catch (const std::exception& ex) {
            std::cerr << "[FAIL] " << tc.name << ": uncaught std::exception: " << ex.what() << "\n";
            ++failed;
        } catch (...) {
            std::cerr << "[FAIL] " << tc.name << ": uncaught unknown exception\n";
            ++failed;
        }
    }
    std::cout << "Summary: " << passed << " passed, " << failed << " failed\n";
    return failed == 0 ? 0 : 1;
}

}  // namespace luker::test

#define LUKER_TEST(name)                                                               \
    static void luker_test_fn_##name();                                                \
    static ::luker::test::Registrar luker_test_reg_##name(#name, luker_test_fn_##name); \
    static void luker_test_fn_##name()

#define LUKER_EXPECT_TRUE(cond)                                                        \
    do {                                                                               \
        if (!(cond)) {                                                                 \
            std::ostringstream oss_;                                                   \
            oss_ << __FILE__ << ":" << __LINE__ << " expected true: " << #cond;        \
            throw ::luker::test::AssertionFailure{oss_.str()};                         \
        }                                                                              \
    } while (false)

#define LUKER_EXPECT_FALSE(cond) LUKER_EXPECT_TRUE(!(cond))

#define LUKER_EXPECT_EQ(lhs, rhs)                                                      \
    do {                                                                               \
        const auto& lhs_val_ = (lhs);                                                  \
        const auto& rhs_val_ = (rhs);                                                  \
        if (!(lhs_val_ == rhs_val_)) {                                                 \
            std::ostringstream oss_;                                                   \
            oss_ << __FILE__ << ":" << __LINE__ << " expected " << #lhs << " == "      \
                 << #rhs << " (got [" << lhs_val_ << "] vs [" << rhs_val_ << "])";     \
            throw ::luker::test::AssertionFailure{oss_.str()};                         \
        }                                                                              \
    } while (false)

#define LUKER_EXPECT_NE(lhs, rhs)                                                      \
    do {                                                                               \
        const auto& lhs_val_ = (lhs);                                                  \
        const auto& rhs_val_ = (rhs);                                                  \
        if (lhs_val_ == rhs_val_) {                                                    \
            std::ostringstream oss_;                                                   \
            oss_ << __FILE__ << ":" << __LINE__ << " expected " << #lhs << " != "      \
                 << #rhs << " (both [" << lhs_val_ << "])";                            \
            throw ::luker::test::AssertionFailure{oss_.str()};                         \
        }                                                                              \
    } while (false)
