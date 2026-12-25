// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import android.webkit.PermissionRequest

object LukerMediaPermissionPolicy {
    private val ALLOWED_RESOURCES = setOf(
        PermissionRequest.RESOURCE_VIDEO_CAPTURE,
        PermissionRequest.RESOURCE_AUDIO_CAPTURE,
    )

    private fun httpOriginOf(raw: String?): String {
        val origin = LukerExternalLinkPolicy.originOf(raw)
        return if (origin.startsWith("http://") || origin.startsWith("https://")) origin else ""
    }

    fun isAllowedMediaOrigin(requestOrigin: String?, activeEndpointOrigin: String): Boolean {
        val active = httpOriginOf(activeEndpointOrigin)
        if (active.isEmpty()) return false
        return httpOriginOf(requestOrigin) == active
    }

    fun filterAllowedMediaResources(
        requestOrigin: String?,
        activeEndpointOrigin: String,
        requestedResources: Array<String>,
        topLevelUrl: String? = null,
    ): List<String> {
        if (!isAllowedMediaOrigin(requestOrigin, activeEndpointOrigin)) {
            return emptyList()
        }
        if (topLevelUrl != null && !isAllowedMediaOrigin(topLevelUrl, activeEndpointOrigin)) {
            return emptyList()
        }
        return requestedResources.filter { it in ALLOWED_RESOURCES }
    }
}
