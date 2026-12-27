#include "luker_native/modules.hpp"

namespace luker::native {

bool register_sync_git_module(napi_env /* env */, napi_value /* root_exports */) {
    return git_engine_available();
}

}  // namespace luker::native
