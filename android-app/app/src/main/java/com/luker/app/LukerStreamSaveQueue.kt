// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

package com.luker.app

import java.util.ArrayDeque

/**
 * Coordinates sequential SAF document-save pickers and file transfers.
 *
 * Requests enqueued while [canLaunchPicker] is false (for example, while the
 * activity is stopped in the background during a long trace drain or heap
 * snapshot) stay queued until [pump] runs on foreground resume, so Android's
 * background activity-launch restrictions never swallow the save dialog.
 *
 * Any exception thrown by [launchPicker] clears the active picker slot, reports
 * through [onLaunchFailed], and advances to the next queued request instead of
 * wedging subsequent downloads.
 */
internal class LukerStreamSaveQueue<T : Any>(
    private val canLaunchPicker: () -> Boolean,
    private val launchPicker: (T) -> Unit,
    private val onLaunchFailed: (T, Throwable) -> Unit,
) {
    private val lock = Any()
    private val queue: ArrayDeque<T> = ArrayDeque()
    private var activePickerRequest: T? = null
    private var activeTransferRequest: T? = null

    fun enqueue(request: T) {
        synchronized(lock) {
            queue.addLast(request)
        }
        pump()
    }

    fun pump() {
        while (true) {
            if (!canLaunchPicker()) return
            val next: T
            synchronized(lock) {
                if (!canLaunchPicker()) return
                if (activePickerRequest != null || activeTransferRequest != null) return
                next = queue.pollFirst() ?: return
                activePickerRequest = next
            }
            try {
                launchPicker(next)
                return
            } catch (t: Throwable) {
                synchronized(lock) {
                    if (activePickerRequest === next) {
                        activePickerRequest = null
                    }
                }
                onLaunchFailed(next, t)
            }
        }
    }

    fun onPickerResult(accepted: Boolean): T? {
        val req: T?
        synchronized(lock) {
            req = activePickerRequest
            activePickerRequest = null
            if (accepted && req != null) {
                activeTransferRequest = req
            }
        }
        if (!accepted || req == null) {
            pump()
        }
        return req
    }

    fun onTransferFinished() {
        synchronized(lock) {
            activeTransferRequest = null
        }
        pump()
    }
}

private fun httpOriginOf(raw: String?): String {
    val origin = LukerExternalLinkPolicy.originOf(raw)
    return if (origin.startsWith("http://") || origin.startsWith("https://")) origin else ""
}

/**
 * Resolves the canonical HTTP(S) origin of the page currently loaded in the
 * WebView for CDP target selection, falling back to [configuredBaseUrl] before
 * the first navigation completes or when the WebView is on `about:blank`.
 */
internal fun resolveCaptureOrigin(currentWebViewUrl: String?, configuredBaseUrl: String?): String {
    val liveOrigin = httpOriginOf(currentWebViewUrl)
    if (liveOrigin.isNotEmpty()) return liveOrigin
    return httpOriginOf(configuredBaseUrl)
}
