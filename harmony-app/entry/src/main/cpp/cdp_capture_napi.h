// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

#ifndef LUKER_CDP_CAPTURE_NAPI_H
#define LUKER_CDP_CAPTURE_NAPI_H

#include "napi/native_api.h"

#ifdef __cplusplus
extern "C" {
#endif

void registerCdpCaptureExports(napi_env env, napi_value exports);

#ifdef __cplusplus
}
#endif

#endif  // LUKER_CDP_CAPTURE_NAPI_H
