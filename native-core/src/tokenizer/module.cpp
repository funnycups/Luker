#include "luker_native/modules.hpp"

namespace luker::native {

bool register_tokenizer_module(napi_env /* env */, napi_value /* root_exports */) {
    return tokenizer_engine_available();
}

}  // namespace luker::native
