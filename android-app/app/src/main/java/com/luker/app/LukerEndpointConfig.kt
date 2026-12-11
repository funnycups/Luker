package com.luker.app

import android.content.Context
import android.net.Uri

object LukerEndpointConfig {
    private const val PREFS_NAME = "luker_endpoint_config"
    private const val KEY_CUSTOM_BASE_URL = "custom_base_url"

    data class Selection(
        val customBaseUrl: String?,
        val isLite: Boolean = BuildConfig.IS_LITE,
    ) {
        val hasConfiguredEndpoint: Boolean
            get() = !customBaseUrl.isNullOrBlank()

        val usesDefaultLocalRuntime: Boolean
            get() = !isLite && !hasConfiguredEndpoint

        val needsEndpointSetup: Boolean
            get() = isLite && !hasConfiguredEndpoint

        fun resolveBaseUrlOrNull(): String? {
            if (hasConfiguredEndpoint) {
                return customBaseUrl
            }
            return if (isLite) null else LukerRuntimeManager.SERVER_URL
        }

        fun resolveBaseUrl(): String = resolveBaseUrlOrNull() ?: ""
    }

    fun load(context: Context, isLite: Boolean = BuildConfig.IS_LITE): Selection {
        val preferences = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val customBaseUrl = normalizeCustomBaseUrl(preferences.getString(KEY_CUSTOM_BASE_URL, null))
        return Selection(customBaseUrl = customBaseUrl, isLite = isLite)
    }

    fun saveCustom(context: Context, baseUrl: String) {
        val normalized = normalizeCustomBaseUrl(baseUrl)
        val editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
        if (normalized == null) {
            editor.remove(KEY_CUSTOM_BASE_URL)
        } else {
            editor.putString(KEY_CUSTOM_BASE_URL, normalized)
        }
        editor.apply()
    }

    fun clear(context: Context) {
        resetToDefault(context)
    }

    fun resetToDefault(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_CUSTOM_BASE_URL)
            .apply()
    }

    fun normalizeCustomBaseUrl(rawValue: String?): String? {
        val trimmed = rawValue?.trim()?.ifEmpty { null } ?: return null
        val parsed = Uri.parse(trimmed)
        val scheme = parsed.scheme?.lowercase()
        val host = parsed.host
        if ((scheme != "http" && scheme != "https") || host.isNullOrBlank()) {
            return null
        }
        if (!parsed.encodedQuery.isNullOrEmpty() || !parsed.encodedFragment.isNullOrEmpty()) {
            return null
        }
        return trimmed.trimEnd('/')
    }
}
