package com.luker.app

import android.content.Context
import android.net.ConnectivityManager
import android.util.Log

/**
 * Reads the Android system HTTP proxy configuration (Wi-Fi proxy or global
 * device proxy) so the embedded Node.js backend can route outbound traffic
 * consistently with the Android WebView.
 */
internal object LukerSystemProxy {
    private const val TAG = "LukerSystemProxy"

    data class SystemProxyConfig(
        val url: String,
        val bypass: List<String> = emptyList(),
    )

    fun formatProxyConfig(
        host: String?,
        port: Int,
        exclusionList: List<String> = emptyList(),
    ): SystemProxyConfig? {
        val trimmedHost = host?.trim().orEmpty()
        if (trimmedHost.isEmpty() || port !in 1..65535) {
            return null
        }
        if (trimmedHost.any { it.isWhitespace() || it.code < 0x20 }) {
            return null
        }
        val formattedHost = if (trimmedHost.contains(':') && !trimmedHost.startsWith('[')) {
            "[$trimmedHost]"
        } else {
            trimmedHost
        }
        val bypass = exclusionList
            .flatMap { entry -> entry.split(',', ';', '|') }
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
        return SystemProxyConfig(url = "http://$formattedHost:$port", bypass = bypass)
    }

    fun readFromSystemProperties(
        getProperty: (String) -> String? = System::getProperty,
    ): SystemProxyConfig? {
        val httpsHost = getProperty("https.proxyHost")?.trim().orEmpty()
        val httpsPort = getProperty("https.proxyPort")?.trim()?.toIntOrNull() ?: -1
        val bypassRaw = getProperty("https.nonProxyHosts")
            ?: getProperty("http.nonProxyHosts")
            ?: ""
        val bypass = if (bypassRaw.isBlank()) emptyList() else listOf(bypassRaw)
        formatProxyConfig(httpsHost, httpsPort, bypass)?.let { return it }

        val httpHost = getProperty("http.proxyHost")?.trim().orEmpty()
        val httpPort = getProperty("http.proxyPort")?.trim()?.toIntOrNull() ?: -1
        return formatProxyConfig(httpHost, httpPort, bypass)
    }

    fun toNodeCliArguments(config: SystemProxyConfig?): List<String> {
        if (config == null) {
            return emptyList()
        }
        val args = mutableListOf("--systemProxyUrl", config.url)
        if (config.bypass.isNotEmpty()) {
            args.add("--systemProxyBypass")
            args.add(config.bypass.joinToString(","))
        }
        return args
    }

    fun resolve(context: Context): SystemProxyConfig? {
        val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (connectivity != null) {
            try {
                val proxyInfo = connectivity.defaultProxy
                if (proxyInfo != null) {
                    formatProxyConfig(
                        host = proxyInfo.host,
                        port = proxyInfo.port,
                        exclusionList = proxyInfo.exclusionList?.toList().orEmpty(),
                    )?.let { return it }
                }
            } catch (e: SecurityException) {
                Log.e(TAG, "Missing permission to read Android default proxy", e)
            }
        }
        return readFromSystemProperties()
    }
}
