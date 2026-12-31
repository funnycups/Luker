// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Authorization policy and document-start bootstrap scripts for the Android
 * WebView JS bridge.
 *
 * The native bridge is split into two tiers:
 * - Public methods (immersive mode, system bar colors, SAF-confirmed data URL
 *   saves) remain available to embedded HTML and subframes.
 * - Privileged methods require both a per-registration random secret (injected
 *   exclusively into the top-level frame of the allowed app origins via
 *   `WebViewCompat.addDocumentStartJavaScript`) and a main-frame origin match
 *   against `allowedAppOrigins(resolveAppOrigin())`.
 */
object LukerBridgePolicy {
    const val PUBLIC_BRIDGE_JS_NAME: String = "__LukerAndroidPublic"
    const val PRIVILEGED_BRIDGE_JS_NAME: String = "__LukerAndroidPrivileged"

    private const val HTTP_PREFIX: String = "http://"
    private const val HTTPS_PREFIX: String = "https://"
    private const val SECRET_BYTES: Int = 32
    private val HEX_CHARS: CharArray = "0123456789abcdef".toCharArray()
    private val SECRET_PATTERN: Regex = Regex("^[0-9a-f]{64}$")
    private val secureRandom: SecureRandom = SecureRandom()

    fun generateSecret(): String {
        val bytes = ByteArray(SECRET_BYTES)
        secureRandom.nextBytes(bytes)
        val out = CharArray(bytes.size * 2)
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            out[i * 2] = HEX_CHARS[v ushr 4]
            out[i * 2 + 1] = HEX_CHARS[v and 0x0F]
        }
        return String(out)
    }

    fun constantTimeEquals(provided: String?, expected: String?): Boolean {
        if (provided.isNullOrEmpty() || expected.isNullOrEmpty()) {
            return false
        }
        return MessageDigest.isEqual(
            provided.toByteArray(Charsets.UTF_8),
            expected.toByteArray(Charsets.UTF_8),
        )
    }

    fun isValidAppOrigin(origin: String?): Boolean {
        if (origin.isNullOrBlank()) {
            return false
        }
        val normalized = LukerExternalLinkPolicy.originOf(origin)
        if (normalized != origin) {
            return false
        }
        return normalized.startsWith(HTTP_PREFIX) || normalized.startsWith(HTTPS_PREFIX)
    }

    /**
     * Returns the set of trusted origins for [appOrigin]. When the user
     * configured a default-port `http://<host>` endpoint that redirects to
     * `https://<host>` on the same hostname, both origins are accepted.
     * Never permits `https -> http` downgrades or cross-port matches.
     */
    fun allowedAppOrigins(appOrigin: String?): Set<String> {
        if (!isValidAppOrigin(appOrigin)) {
            return emptySet()
        }
        val origin = appOrigin!!
        if (origin.startsWith(HTTP_PREFIX)) {
            val authority = origin.substring(HTTP_PREFIX.length)
            val isDefaultPortAuthority = if (authority.startsWith("[")) {
                authority.endsWith("]")
            } else {
                !authority.contains(':')
            }
            if (isDefaultPortAuthority && authority.isNotEmpty()) {
                return linkedSetOf(origin, "$HTTPS_PREFIX$authority")
            }
        }
        return setOf(origin)
    }

    fun isMainFrameAuthorized(currentMainFrameOrigin: String?, appOrigin: String): Boolean {
        if (currentMainFrameOrigin.isNullOrEmpty()) {
            return false
        }
        val allowed = allowedAppOrigins(appOrigin)
        if (allowed.isEmpty()) {
            return false
        }
        return currentMainFrameOrigin in allowed
    }

    fun authorizePrivilegedCall(
        providedToken: String?,
        expectedSecret: String?,
        currentMainFrameOrigin: String?,
        appOrigin: String,
    ): Boolean {
        if (!constantTimeEquals(providedToken, expectedSecret)) {
            return false
        }
        return isMainFrameAuthorized(currentMainFrameOrigin, appOrigin)
    }

    fun isUrlMatchingAppOrigin(rawUrl: String?, appOrigin: String): Boolean {
        if (rawUrl.isNullOrBlank()) {
            return false
        }
        val allowed = allowedAppOrigins(appOrigin)
        if (allowed.isEmpty()) {
            return false
        }
        val urlOrigin = LukerExternalLinkPolicy.originOf(rawUrl)
        return urlOrigin.isNotEmpty() && urlOrigin in allowed
    }

    /**
     * Document-start script registered for all origins (`"*"`). Exposes only
     * the four public methods on `window.LukerAndroid` when the top-level
     * privileged bridge has not already defined it.
     */
    fun buildPublicBridgeBootstrapScript(): String = """
        (function () {
          if (window.LukerAndroid) return;
          const pub = window.$PUBLIC_BRIDGE_JS_NAME;
          if (!pub) return;
          const str = (v) => (v == null ? null : String(v));
          const bridge = Object.freeze({
            setImmersiveModeEnabled(enabled) {
              return pub.setImmersiveModeEnabled(Boolean(enabled));
            },
            setImmersiveModeEnabledWithSource(enabled, source) {
              return pub.setImmersiveModeEnabledWithSource(Boolean(enabled), str(source));
            },
            setSystemBarsColor(statusBarColor, navigationBarColor) {
              return pub.setSystemBarsColor(str(statusBarColor), str(navigationBarColor));
            },
            saveFileFromDataUrl(dataUrl, suggestedName, mimeType) {
              return pub.saveFileFromDataUrl(str(dataUrl), str(suggestedName), str(mimeType));
            },
          });
          Object.defineProperty(window, 'LukerAndroid', {
            value: bridge,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        })();
    """.trimIndent()

    /**
     * Document-start script registered strictly for `allowedAppOrigins(appOrigin)`.
     * Runs only in the top-level frame (`window === window.top`), binds the
     * per-registration secret inside a closure, removes the raw privileged
     * interface reference from `window`, and locks the full `window.LukerAndroid`
     * facade in place.
     */
    fun buildPrivilegedBridgeBootstrapScript(secret: String): String {
        require(SECRET_PATTERN.matches(secret)) { "Invalid bridge secret format" }
        return """
            (function () {
              if (window !== window.top) return;
              const pub = window.$PUBLIC_BRIDGE_JS_NAME;
              const priv = window.$PRIVILEGED_BRIDGE_JS_NAME;
              if (!pub || !priv) return;
              const token = "$secret";
              try { delete window.$PRIVILEGED_BRIDGE_JS_NAME; } catch (_) {}
              const str = (v) => (v == null ? null : String(v));
              const bridge = Object.freeze({
                setImmersiveModeEnabled(enabled) {
                  return pub.setImmersiveModeEnabled(Boolean(enabled));
                },
                setImmersiveModeEnabledWithSource(enabled, source) {
                  return pub.setImmersiveModeEnabledWithSource(Boolean(enabled), str(source));
                },
                setSystemBarsColor(statusBarColor, navigationBarColor) {
                  return pub.setSystemBarsColor(str(statusBarColor), str(navigationBarColor));
                },
                saveFileFromDataUrl(dataUrl, suggestedName, mimeType) {
                  return pub.saveFileFromDataUrl(str(dataUrl), str(suggestedName), str(mimeType));
                },
                getSupportedAbis() {
                  return priv.getSupportedAbis(token);
                },
                installApkFromUrl(downloadUrl, suggestedName) {
                  return priv.installApkFromUrl(token, str(downloadUrl), str(suggestedName));
                },
                saveFileFromUrl(requestJson) {
                  return priv.saveFileFromUrl(token, str(requestJson));
                },
                notifyMessageFinished(rawTitle, rawBody) {
                  return priv.notifyMessageFinished(token, str(rawTitle), str(rawBody));
                },
                notifyMessageProgress(rawTitle, rawBody) {
                  return priv.notifyMessageProgress(token, str(rawTitle), str(rawBody));
                },
                clearMessageProgressNotification() {
                  return priv.clearMessageProgressNotification(token);
                },
                setBackgroundKeepAliveEnabled(enabled) {
                  return priv.setBackgroundKeepAliveEnabled(token, Boolean(enabled));
                },
                setGenerationActive(active) {
                  return priv.setGenerationActive(token, Boolean(active));
                },
                setDebugRecordingEnabled(enabled) {
                  return priv.setDebugRecordingEnabled(token, Boolean(enabled));
                },
                getNativeHealthSnapshot() {
                  return priv.getNativeHealthSnapshot(token);
                },
                consumePendingRendererExit() {
                  return priv.consumePendingRendererExit(token);
                },
                isDebugRecordingEnabled() {
                  return priv.isDebugRecordingEnabled(token);
                },
                pushDebugTrail(category, text) {
                  return priv.pushDebugTrail(token, str(category), str(text));
                },
                writeStartupDiagnostics(json) {
                  return priv.writeStartupDiagnostics(token, str(json));
                },
                exportDiagnosticsBundle() {
                  return priv.exportDiagnosticsBundle(token);
                },
                captureHeapSnapshot() {
                  return priv.captureHeapSnapshot(token);
                },
                startPerformanceTrace() {
                  return priv.startPerformanceTrace(token);
                },
                stopPerformanceTrace() {
                  return priv.stopPerformanceTrace(token);
                },
                isPerformanceTraceRecording() {
                  return priv.isPerformanceTraceRecording(token);
                },
                setOpenExternalLinksInBrowser(enabled) {
                  return priv.setOpenExternalLinksInBrowser(token, Boolean(enabled));
                },
                getEndpoint() {
                  return priv.getEndpoint(token);
                },
                openEndpointSettings() {
                  return priv.openEndpointSettings(token);
                },
                reloadWebView() {
                  return priv.reloadWebView(token);
                },
                getDataDirectory() {
                  return priv.getDataDirectory(token);
                },
                chooseDataDirectory() {
                  return priv.chooseDataDirectory(token);
                },
              });
              Object.defineProperty(window, 'LukerAndroid', {
                value: bridge,
                writable: false,
                enumerable: true,
                configurable: false,
              });
            })();
        """.trimIndent()
    }
}
