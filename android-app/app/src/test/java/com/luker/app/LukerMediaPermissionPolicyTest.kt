// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.webkit.PermissionRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LukerMediaPermissionPolicyTest {
    @Test
    fun allows_exact_matching_http_and_https_origins() {
        assertTrue(
            LukerMediaPermissionPolicy.isAllowedMediaOrigin(
                requestOrigin = "http://127.0.0.1:8000/",
                activeEndpointOrigin = "http://127.0.0.1:8000",
            ),
        )
        assertTrue(
            LukerMediaPermissionPolicy.isAllowedMediaOrigin(
                requestOrigin = "https://LUKER.EXAMPLE:443/chat",
                activeEndpointOrigin = "https://luker.example",
            ),
        )
        assertTrue(
            LukerMediaPermissionPolicy.isAllowedMediaOrigin(
                requestOrigin = "https://luker.example:8443",
                activeEndpointOrigin = "https://luker.example:8443",
            ),
        )
    }

    @Test
    fun denies_mismatched_non_http_and_empty_origins() {
        val active = "http://127.0.0.1:8000"
        assertFalse(LukerMediaPermissionPolicy.isAllowedMediaOrigin("http://127.0.0.1:8001", active))
        assertFalse(LukerMediaPermissionPolicy.isAllowedMediaOrigin("https://127.0.0.1:8000", active))
        assertFalse(LukerMediaPermissionPolicy.isAllowedMediaOrigin("http://localhost:8000", active))
        assertFalse(LukerMediaPermissionPolicy.isAllowedMediaOrigin("https://evil.example", active))
        assertFalse(LukerMediaPermissionPolicy.isAllowedMediaOrigin(active, ""))
        assertFalse(LukerMediaPermissionPolicy.isAllowedMediaOrigin(null, active))
        assertFalse(LukerMediaPermissionPolicy.isAllowedMediaOrigin("file:///data/index.html", "file:///data/index.html"))
    }

    @Test
    fun filters_to_video_and_audio_capture_on_matching_origin_and_top_level_url_only() {
        val requested = arrayOf(
            PermissionRequest.RESOURCE_VIDEO_CAPTURE,
            PermissionRequest.RESOURCE_AUDIO_CAPTURE,
            "android.webkit.resource.MIDI_SYSEX",
        )
        assertEquals(
            listOf(
                PermissionRequest.RESOURCE_VIDEO_CAPTURE,
                PermissionRequest.RESOURCE_AUDIO_CAPTURE,
            ),
            LukerMediaPermissionPolicy.filterAllowedMediaResources(
                requestOrigin = "http://127.0.0.1:8000",
                activeEndpointOrigin = "http://127.0.0.1:8000",
                requestedResources = requested,
                topLevelUrl = "http://127.0.0.1:8000/",
            ),
        )
        assertEquals(
            emptyList<String>(),
            LukerMediaPermissionPolicy.filterAllowedMediaResources(
                requestOrigin = "http://127.0.0.1:8000",
                activeEndpointOrigin = "http://127.0.0.1:8000",
                requestedResources = requested,
                topLevelUrl = "https://evil.example/",
            ),
        )
        assertEquals(
            emptyList<String>(),
            LukerMediaPermissionPolicy.filterAllowedMediaResources(
                requestOrigin = "https://evil.example",
                activeEndpointOrigin = "http://127.0.0.1:8000",
                requestedResources = requested,
                topLevelUrl = "http://127.0.0.1:8000/",
            ),
        )
        assertEquals(
            listOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE),
            LukerMediaPermissionPolicy.filterAllowedMediaResources(
                requestOrigin = "http://127.0.0.1:8000",
                activeEndpointOrigin = "http://127.0.0.1:8000",
                requestedResources = arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE),
                topLevelUrl = "http://127.0.0.1:8000/",
            ),
        )
        assertEquals(
            emptyList<String>(),
            LukerMediaPermissionPolicy.filterAllowedMediaResources(
                requestOrigin = "http://127.0.0.1:8000",
                activeEndpointOrigin = "http://127.0.0.1:8000",
                requestedResources = arrayOf("android.webkit.resource.MIDI_SYSEX"),
                topLevelUrl = "http://127.0.0.1:8000/",
            ),
        )
    }

    @Test
    fun rejects_backslash_authority_spoofing_in_origin_parser() {
        assertFalse(
            LukerMediaPermissionPolicy.isAllowedMediaOrigin(
                requestOrigin = "https://attacker.com\\@127.0.0.1:8000/",
                activeEndpointOrigin = "https://127.0.0.1:8000",
            ),
        )
    }
}
