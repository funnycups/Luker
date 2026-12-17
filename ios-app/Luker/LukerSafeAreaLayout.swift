// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import CoreGraphics

/// Computes the native bottom inset reserved below the WebView.
///
/// The iOS Home Indicator occupies 8-13 pt above the physical bottom edge
/// (5 pt bar height). Face ID iPads (20 pt) and landscape Face ID iPhones
/// (21 pt) already reserve ~20 pt, whereas portrait Face ID iPhones report
/// 34 pt, which stacks with web theme bottom padding into a 42-44 pt empty
/// strip. Capping the native bottom inset at 20 pt keeps Home Indicator
/// clearance consistent across device classes without double-padding portrait
/// iPhones.
enum LukerSafeAreaLayout {
    /// Matches Apple's 20 pt Face ID iPad bottom safe area (7 pt clearance
    /// above the 13 pt top edge of the Home Indicator).
    static let maxBottomInset: CGFloat = 20

    static func effectiveBottomInset(for rawBottomSafeAreaInset: CGFloat) -> CGFloat {
        guard rawBottomSafeAreaInset.isFinite, rawBottomSafeAreaInset > 0 else {
            return 0
        }
        return min(rawBottomSafeAreaInset, maxBottomInset)
    }
}
