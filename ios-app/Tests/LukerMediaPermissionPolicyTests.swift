// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import Foundation
import XCTest

final class LukerMediaPermissionPolicyTests: XCTestCase {
    func testAllowsMatchingLoopbackOriginWithExplicitPort() {
        let endpoint = URL(string: "http://127.0.0.1:8000")
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: 8000,
                scheme: "http",
                activeEndpointURL: endpoint
            )
        )
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: 8000,
                scheme: "HTTP",
                activeEndpointURL: URL(string: "http://127.0.0.1:8000/chat?foo=1")
            )
        )
    }

    func testAllowsMatchingHttpsEndpointAcrossDefaultPortRepresentations() {
        let endpoint = URL(string: "https://luker.example")
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "LUKER.EXAMPLE",
                port: 0,
                scheme: "https",
                activeEndpointURL: endpoint
            )
        )
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "luker.example",
                port: 443,
                scheme: "https",
                activeEndpointURL: endpoint
            )
        )
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "luker.example",
                port: nil,
                scheme: "https",
                activeEndpointURL: URL(string: "https://luker.example:443/")
            )
        )
    }

    func testAllowsMatchingIpv6OriginRegardlessOfBrackets() {
        let endpoint = URL(string: "http://[::1]:8000")
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "::1",
                port: 8000,
                scheme: "http",
                activeEndpointURL: endpoint
            )
        )
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "[::1]",
                port: 8000,
                scheme: "http",
                activeEndpointURL: endpoint
            )
        )
    }

    func testDeniesMismatchedHostPortSchemeAndExternalOrigins() {
        let loopback = URL(string: "http://127.0.0.1:8000")
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: 8001,
                scheme: "http",
                activeEndpointURL: loopback
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: 8000,
                scheme: "https",
                activeEndpointURL: loopback
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "localhost",
                port: 8000,
                scheme: "http",
                activeEndpointURL: loopback
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "evil.example",
                port: 443,
                scheme: "https",
                activeEndpointURL: loopback
            )
        )
    }

    func testDeniesMissingOrNonHttpOriginsAndInvalidPorts() {
        let loopback = URL(string: "http://127.0.0.1:8000")
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: 8000,
                scheme: "http",
                activeEndpointURL: nil
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "",
                port: 8000,
                scheme: "http",
                activeEndpointURL: loopback
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: 8000,
                scheme: "file",
                activeEndpointURL: URL(string: "file:///tmp/index.html")
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: -1,
                scheme: "http",
                activeEndpointURL: loopback
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                originHost: "127.0.0.1",
                port: 70000,
                scheme: "http",
                activeEndpointURL: loopback
            )
        )
    }
}
