#pragma once

#include <stdexcept>

namespace luker::native::tokenizer {

/**
 * Thrown when a valid tokenizer specification uses a model type, normalizer,
 * pre-tokenizer, decoder, or vocabulary layout outside the native C++20 subset.
 */
class UnsupportedTokenizerError : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

/**
 * Thrown when BPE encoding encounters a special token prohibited by the caller's
 * SpecialTokenPolicy.
 */
class DisallowedSpecialTokenError : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

}  // namespace luker::native::tokenizer
