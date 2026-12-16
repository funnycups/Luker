// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import CoreGraphics
import XCTest

final class LukerSafeAreaLayoutTests: XCTestCase {
    func testPreservesZeroInsetOnHomeButtonDevicesAndInvalidInputs() {
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: 0), 0)
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: -12), 0)
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: .nan), 0)
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: .infinity), 0)
    }

    func testPreservesSmallerSafeAreasOnIpadAndCompactInsets() {
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: 12), 12)
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: 20), 20)
    }

    func testCapsPortraitAndLandscapeFaceIdBottomSafeAreaAtHomeIndicatorClearance() {
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: 21), 20)
        XCTAssertEqual(LukerSafeAreaLayout.effectiveBottomInset(for: 34), 20)
    }
}
