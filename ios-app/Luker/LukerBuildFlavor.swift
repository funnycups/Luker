// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation

/// Compile-time build flavor descriptor distinguishing the full backend-in-app
/// build (`Luker`) from the lightweight remote-client shell (`LukerLite`).
enum LukerBuildFlavor {
    #if LUKER_LITE
    static let isLite = true
    static let name = "lite"
    #else
    static let isLite = false
    static let name = "full"
    #endif
}
