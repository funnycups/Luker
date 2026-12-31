// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import java.net.URI
import java.util.Locale

/**
 * Validates that APK update downloads originate exclusively from the official
 * Luker GitHub Releases repository over HTTPS before handing the download to
 * the system `DownloadManager`.
 */
object LukerApkUpdatePolicy {
    private const val GITHUB_HOST: String = "github.com"
    private const val EXPECTED_OWNER: String = "funnycups"
    private const val EXPECTED_REPO: String = "luker"

    fun isAllowedInitialApkUrl(rawUrl: String?): Boolean {
        val uri = parseStrictHttpsUri(rawUrl) ?: return false
        val host = uri.host?.lowercase(Locale.ROOT) ?: return false
        if (host != GITHUB_HOST) {
            return false
        }
        return isOfficialReleaseApkPath(uri)
    }

    private fun parseStrictHttpsUri(rawUrl: String?): URI? {
        val trimmed = rawUrl?.trim().orEmpty()
        if (trimmed.isEmpty() || hasControlOrBackslash(trimmed)) {
            return null
        }
        if (trimmed.any { it.isWhitespace() }) {
            return null
        }
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme != "https") {
            return null
        }
        if (!uri.rawUserInfo.isNullOrEmpty() || !uri.userInfo.isNullOrEmpty()) {
            return null
        }
        val host = uri.host ?: return null
        if (host.isBlank()) {
            return null
        }
        if (uri.port != -1 && uri.port != 443) {
            return null
        }
        return uri
    }

    private fun isOfficialReleaseApkPath(uri: URI): Boolean {
        val rawPath = uri.rawPath ?: return false
        val lowerRawPath = rawPath.lowercase(Locale.ROOT)
        if (lowerRawPath.contains("%2e") ||
            lowerRawPath.contains("%2f") ||
            lowerRawPath.contains("%5c") ||
            rawPath.contains('\\')
        ) {
            return false
        }
        val decodedPath = uri.path ?: return false
        if (!decodedPath.startsWith("/")) {
            return false
        }
        val rawSegments = rawPath.split('/')
        // Leading '/' produces one empty element at index 0; require at least
        // `/<owner>/<repo>/releases/download/<tag>/<asset>.apk` and reject empty
        // interior segments or dot segments anywhere in the path.
        if (rawSegments.size < 7) {
            return false
        }
        val segments = rawSegments.subList(1, rawSegments.size)
        if (segments.any { it.isEmpty() || it == "." || it == ".." }) {
            return false
        }
        if (!segments[0].equals(EXPECTED_OWNER, ignoreCase = true)) {
            return false
        }
        if (!segments[1].equals(EXPECTED_REPO, ignoreCase = true)) {
            return false
        }
        if (segments[2] != "releases" || segments[3] != "download") {
            return false
        }
        val assetSegment = segments.last()
        return segments.size >= 6 &&
            assetSegment.length > 4 &&
            assetSegment.lowercase(Locale.ROOT).endsWith(".apk")
    }

    private fun hasControlOrBackslash(value: String): Boolean {
        for (ch in value) {
            val code = ch.code
            if (code <= 0x1F || code == 0x7F || ch == '\\') {
                return true
            }
        }
        return false
    }
}
