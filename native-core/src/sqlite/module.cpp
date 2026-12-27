#include "luker_native/modules.hpp"

namespace luker::native {

bool register_sqlite_module(napi_env /* env */, napi_value /* root_exports */) {
    return sqlite_engine_available();
}

}  // namespace luker::native
