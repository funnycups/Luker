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

    func testRequiresMainFrameAndMatchingTopLevelAndFrameOrigins() {
        let loopback = URL(string: "http://127.0.0.1:8000")
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                isMainFrame: true,
                topLevelURL: URL(string: "http://127.0.0.1:8000/"),
                originHost: "127.0.0.1",
                originPort: 8000,
                originScheme: "http",
                frameOriginHost: "127.0.0.1",
                frameOriginPort: 8000,
                frameOriginScheme: "http",
                activeEndpointURL: loopback
            )
        )
        // Subframe spoofing top-level origin must be denied.
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                isMainFrame: false,
                topLevelURL: URL(string: "http://127.0.0.1:8000/"),
                originHost: "127.0.0.1",
                originPort: 8000,
                originScheme: "http",
                frameOriginHost: "127.0.0.1",
                frameOriginPort: 8000,
                frameOriginScheme: "http",
                activeEndpointURL: loopback
            )
        )
        // Cross-origin frame or opaque sandbox frame must be denied even if top-level matches.
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                isMainFrame: true,
                topLevelURL: URL(string: "http://127.0.0.1:8000/"),
                originHost: "127.0.0.1",
                originPort: 8000,
                originScheme: "http",
                frameOriginHost: "evil.example",
                frameOriginPort: 443,
                frameOriginScheme: "https",
                activeEndpointURL: loopback
            )
        )
        // External top-level page must be denied.
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                isMainFrame: true,
                topLevelURL: URL(string: "https://evil.example/"),
                originHost: "127.0.0.1",
                originPort: 8000,
                originScheme: "http",
                frameOriginHost: "127.0.0.1",
                frameOriginPort: 8000,
                frameOriginScheme: "http",
                activeEndpointURL: loopback
            )
        )
        // Nil top-level URL must be denied.
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowCameraCapture(
                isMainFrame: true,
                topLevelURL: nil,
                originHost: "127.0.0.1",
                originPort: 8000,
                originScheme: "http",
                frameOriginHost: "127.0.0.1",
                frameOriginPort: 8000,
                frameOriginScheme: "http",
                activeEndpointURL: loopback
            )
        )
    }

    func testPrivilegedBridgeAllowsSameHostDefaultPortHttpToHttpsUpgradeOnly() {
        let httpEndpoint = URL(string: "http://luker.example")
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
                originHost: "luker.example",
                port: 0,
                scheme: "http",
                activeEndpointURL: httpEndpoint
            )
        )
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
                originHost: "LUKER.EXAMPLE",
                port: 0,
                scheme: "https",
                activeEndpointURL: httpEndpoint
            )
        )
        XCTAssertTrue(
            LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
                originHost: "luker.example",
                port: 443,
                scheme: "https",
                activeEndpointURL: URL(string: "http://luker.example:80/")
            )
        )

        // HTTPS -> HTTP downgrade must be denied.
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
                originHost: "luker.example",
                port: 0,
                scheme: "http",
                activeEndpointURL: URL(string: "https://luker.example")
            )
        )
        // Explicit non-default HTTP port must not match HTTPS on default or custom port.
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
                originHost: "luker.example",
                port: 0,
                scheme: "https",
                activeEndpointURL: URL(string: "http://luker.example:8080")
            )
        )
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
                originHost: "luker.example",
                port: 8080,
                scheme: "https",
                activeEndpointURL: URL(string: "http://luker.example:8080")
            )
        )
        // Different hostname must be denied.
        XCTAssertFalse(
            LukerMediaPermissionPolicy.shouldAllowPrivilegedBridge(
                originHost: "evil.example",
                port: 0,
                scheme: "https",
                activeEndpointURL: httpEndpoint
            )
        )
    }
}
