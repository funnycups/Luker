#include "luker_native/modules.hpp"

namespace luker::native {

bool register_image_module(napi_env /* env */, napi_value /* root_exports */) {
    return image_engine_available();
}

}  // namespace luker::native
