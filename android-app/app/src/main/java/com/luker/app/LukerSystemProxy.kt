package com.luker.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.Proxy
import android.os.Build
import android.util.Log
import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets

/**
 * Reads and monitors the Android system HTTP proxy configuration (Wi-Fi proxy,
 * VPN proxy, or global device proxy) so the embedded Node.js backend tracks
 * live proxy changes without restarting.
 */
internal object LukerSystemProxy {
    private const val TAG = "LukerSystemProxy"
    const val STATE_FILE_NAME = "system-proxy.json"

    data class SystemProxyConfig(
        val url: String,
        val bypass: List<String> = emptyList(),
    )

    private val monitorLock = Any()
    private var monitoredStateFile: File? = null
    private var lastWrittenPayload: String? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var proxyChangeReceiver: BroadcastReceiver? = null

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

    fun toNodeFileCliArguments(stateFile: File): List<String> {
        return listOf("--systemProxyFile", stateFile.absolutePath)
    }

    private fun escapeJsonString(value: String): String {
        val sb = StringBuilder(value.length + 2)
        sb.append('"')
        for (ch in value) {
            when (ch) {
                '\\' -> sb.append("\\\\")
                '"' -> sb.append("\\\"")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append(String.format("\\u%04x", ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
        return sb.toString()
    }

    fun toJsonPayload(config: SystemProxyConfig?): String {
        val url = config?.url.orEmpty()
        val bypass = config?.bypass.orEmpty()
        val bypassJson = bypass.joinToString(separator = ",", prefix = "[", postfix = "]") {
            escapeJsonString(it)
        }
        return "{\"url\":${escapeJsonString(url)},\"bypass\":$bypassJson}"
    }

    @Throws(IOException::class)
    fun writeStateFile(stateFile: File, config: SystemProxyConfig?) {
        val parent = stateFile.parentFile
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.exists()) {
            throw IOException("Failed to create parent directory: ${parent.absolutePath}")
        }
        val payload = toJsonPayload(config)
        val tmpFile = File(parent ?: stateFile.absoluteFile.parentFile, "${stateFile.name}.tmp")
        tmpFile.writeText(payload, StandardCharsets.UTF_8)
        if (!tmpFile.renameTo(stateFile)) {
            tmpFile.delete()
            throw IOException("Failed to atomically replace system proxy state file: ${stateFile.absolutePath}")
        }
    }

    fun resolve(context: Context): SystemProxyConfig? {
        val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (connectivity != null) {
            try {
                // ConnectivityManager.defaultProxy is authoritative once available;
                // do not fall through to JVM system properties when it returns null,
                // because ActivityThread may clear http.proxyHost asynchronously
                // after NetworkCallback fires.
                val proxyInfo = connectivity.defaultProxy ?: return null
                return formatProxyConfig(
                    host = proxyInfo.host,
                    port = proxyInfo.port,
                    exclusionList = proxyInfo.exclusionList?.toList().orEmpty(),
                )
            } catch (e: SecurityException) {
                Log.e(TAG, "Missing permission to read Android default proxy", e)
            }
        }
        return readFromSystemProperties()
    }

    fun startMonitoring(context: Context, stateFile: File) {
        val appContext = context.applicationContext ?: context
        synchronized(monitorLock) {
            if (monitoredStateFile?.absolutePath != stateFile.absolutePath) {
                monitoredStateFile = stateFile
                lastWrittenPayload = null
            }
            refreshLocked(appContext)

            if (networkCallback == null) {
                val connectivity = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                if (connectivity != null) {
                    val callback = object : ConnectivityManager.NetworkCallback() {
                        override fun onAvailable(network: Network) {
                            refresh(appContext)
                        }

                        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                            refresh(appContext)
                        }

                        override fun onLost(network: Network) {
                            refresh(appContext)
                        }
                    }
                    try {
                        connectivity.registerDefaultNetworkCallback(callback)
                        networkCallback = callback
                    } catch (e: SecurityException) {
                        Log.e(TAG, "Missing permission to observe Android default network changes", e)
                    } catch (e: RuntimeException) {
                        Log.e(TAG, "Failed to register Android default network callback", e)
                    }
                }
            }

            if (proxyChangeReceiver == null) {
                val receiver = object : BroadcastReceiver() {
                    override fun onReceive(ctx: Context?, intent: Intent?) {
                        refresh(appContext)
                    }
                }
                val filter = IntentFilter(Proxy.PROXY_CHANGE_ACTION)
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        appContext.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
                    } else {
                        @Suppress("DEPRECATION")
                        appContext.registerReceiver(receiver, filter)
                    }
                    proxyChangeReceiver = receiver
                } catch (e: RuntimeException) {
                    Log.e(TAG, "Failed to register Android proxy change receiver", e)
                }
            }
        }
    }

    fun refresh(context: Context) {
        val appContext = context.applicationContext ?: context
        synchronized(monitorLock) {
            if (monitoredStateFile == null) {
                return
            }
            refreshLocked(appContext)
        }
    }

    private fun refreshLocked(context: Context) {
        val stateFile = monitoredStateFile ?: return
        val resolved = resolve(context)
        val payload = toJsonPayload(resolved)
        if (payload == lastWrittenPayload && stateFile.exists()) {
            return
        }
        try {
            writeStateFile(stateFile, resolved)
            lastWrittenPayload = payload
            val summary = resolved?.url ?: "direct"
            Log.i(TAG, "Updated Android system HTTP proxy state: $summary")
        } catch (e: IOException) {
            Log.e(TAG, "Failed to update Android system HTTP proxy state file", e)
        }
    }
}
