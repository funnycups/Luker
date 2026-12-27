#include "luker_native/modules.hpp"

namespace luker::native {

bool register_json_module(napi_env /* env */, napi_value /* root_exports */) {
    return json_engine_available();
}

}  // namespace luker::native
