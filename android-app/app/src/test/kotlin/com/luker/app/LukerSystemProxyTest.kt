package com.luker.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File
import java.nio.file.Files

class LukerSystemProxyTest {
    @Test fun formatsIpv4HostnameAndIpv6ProxyConfigs() {
        assertEquals(
            LukerSystemProxy.SystemProxyConfig("http://127.0.0.1:7890", listOf("localhost", "*.local")),
            LukerSystemProxy.formatProxyConfig("127.0.0.1", 7890, listOf("localhost", " *.local ")),
        )
        assertEquals(
            LukerSystemProxy.SystemProxyConfig("http://[::1]:7890", emptyList()),
            LukerSystemProxy.formatProxyConfig("::1", 7890, emptyList()),
        )
        assertEquals(
            LukerSystemProxy.SystemProxyConfig("http://proxy.example.com:8080", listOf("10.0.0.0/8", "corp.internal")),
            LukerSystemProxy.formatProxyConfig(" proxy.example.com ", 8080, listOf("10.0.0.0/8|corp.internal")),
        )
    }

    @Test fun rejectsMissingHostOrInvalidPort() {
        assertNull(LukerSystemProxy.formatProxyConfig(null, 7890))
        assertNull(LukerSystemProxy.formatProxyConfig("   ", 7890))
        assertNull(LukerSystemProxy.formatProxyConfig("127.0.0.1", 0))
        assertNull(LukerSystemProxy.formatProxyConfig("127.0.0.1", -1))
        assertNull(LukerSystemProxy.formatProxyConfig("127.0.0.1", 70000))
    }

    @Test fun readsJvmProxySystemPropertiesWithHttpsPrecedence() {
        val props = mapOf(
            "http.proxyHost" to "127.0.0.1",
            "http.proxyPort" to "8080",
            "http.nonProxyHosts" to "localhost|127.0.0.1|*.internal",
        )
        assertEquals(
            LukerSystemProxy.SystemProxyConfig("http://127.0.0.1:8080", listOf("localhost", "127.0.0.1", "*.internal")),
            LukerSystemProxy.readFromSystemProperties { props[it] },
        )

        val httpsProps = props + mapOf(
            "https.proxyHost" to "127.0.0.1",
            "https.proxyPort" to "7890",
        )
        assertEquals(
            LukerSystemProxy.SystemProxyConfig("http://127.0.0.1:7890", listOf("localhost", "127.0.0.1", "*.internal")),
            LukerSystemProxy.readFromSystemProperties { httpsProps[it] },
        )
    }

    @Test fun formatsNodeCliArguments() {
        assertEquals(emptyList<String>(), LukerSystemProxy.toNodeCliArguments(null))
        assertEquals(
            listOf("--systemProxyUrl", "http://127.0.0.1:7890"),
            LukerSystemProxy.toNodeCliArguments(LukerSystemProxy.SystemProxyConfig("http://127.0.0.1:7890")),
        )
        assertEquals(
            listOf("--systemProxyUrl", "http://127.0.0.1:7890", "--systemProxyBypass", "localhost,*.local"),
            LukerSystemProxy.toNodeCliArguments(
                LukerSystemProxy.SystemProxyConfig("http://127.0.0.1:7890", listOf("localhost", "*.local")),
            ),
        )
    }

    @Test fun serializesAndAtomicallyWritesLiveProxyStateFile() {
        assertEquals(
            "{\"url\":\"\",\"bypass\":[]}",
            LukerSystemProxy.toJsonPayload(null),
        )
        assertEquals(
            "{\"url\":\"http://127.0.0.1:7890\",\"bypass\":[\"localhost\",\"*.local\"]}",
            LukerSystemProxy.toJsonPayload(
                LukerSystemProxy.SystemProxyConfig("http://127.0.0.1:7890", listOf("localhost", "*.local")),
            ),
        )

        val tempDir = Files.createTempDirectory("luker-system-proxy-test").toFile()
        try {
            val stateFile = File(tempDir, LukerSystemProxy.STATE_FILE_NAME)
            assertEquals(
                listOf("--systemProxyFile", stateFile.absolutePath),
                LukerSystemProxy.toNodeFileCliArguments(stateFile),
            )

            LukerSystemProxy.writeStateFile(
                stateFile,
                LukerSystemProxy.SystemProxyConfig("http://127.0.0.1:7890", listOf("localhost", "*.internal")),
            )
            assertEquals(
                "{\"url\":\"http://127.0.0.1:7890\",\"bypass\":[\"localhost\",\"*.internal\"]}",
                stateFile.readText(),
            )

            LukerSystemProxy.writeStateFile(stateFile, null)
            assertEquals("{\"url\":\"\",\"bypass\":[]}", stateFile.readText())
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
