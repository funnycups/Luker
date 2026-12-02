// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

#include "cdp_capture_core.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <utime.h>

#include <atomic>
#include <cassert>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <functional>
#include <iostream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace {

using luker::cdp::CaptureManager;
using luker::cdp::DataCollectedSlice;
using luker::cdp::PageTarget;
using luker::cdp::SocketSpec;
using luker::cdp::extractDataCollectedEventsSlice;
using luker::cdp::kCaptureMaxMessageBytes;
using luker::cdp::kRetainedTraceLimit;
using luker::cdp::kTraceCategories;
using luker::cdp::originOf;
using luker::cdp::selectBrowserWsPath;
using luker::cdp::selectPageTarget;

#define TEST_ASSERT(cond)                                                               \
    do {                                                                                \
        if (!(cond)) {                                                                  \
            std::cerr << "ASSERTION FAILED (" << __FILE__ << ":" << __LINE__ << "): "   \
                      << #cond << "\n";                                                 \
            std::abort();                                                               \
        }                                                                               \
    } while (0)

#define TEST_ASSERT_EQ(a, b)                                                            \
    do {                                                                                \
        const auto& val_a = (a);                                                        \
        const auto& val_b = (b);                                                        \
        if (!(val_a == val_b)) {                                                        \
            std::cerr << "ASSERTION FAILED (" << __FILE__ << ":" << __LINE__ << "): "   \
                      << #a << " == " << #b << "\n  left : [" << val_a                  \
                      << "]\n  right: [" << val_b << "]\n";                             \
            std::abort();                                                               \
        }                                                                               \
    } while (0)

bool fileExists(const std::string& path) {
    struct stat st;
    return ::stat(path.c_str(), &st) == 0 && S_ISREG(st.st_mode);
}

std::string readFileText(const std::string& path) {
    FILE* f = std::fopen(path.c_str(), "rb");
    TEST_ASSERT(f != nullptr);
    std::string out;
    char buf[4096];
    for (;;) {
        size_t n = std::fread(buf, 1, sizeof(buf), f);
        if (n > 0) {
            out.append(buf, n);
        }
        if (n < sizeof(buf)) {
            break;
        }
    }
    std::fclose(f);
    return out;
}

void writeFileText(const std::string& path, const std::string& content) {
    FILE* f = std::fopen(path.c_str(), "wb");
    TEST_ASSERT(f != nullptr);
    size_t n = std::fwrite(content.data(), 1, content.size(), f);
    TEST_ASSERT_EQ(n, content.size());
    std::fclose(f);
}

void setFileMtimeSeconds(const std::string& path, time_t sec) {
    struct utimbuf tb;
    tb.actime = sec;
    tb.modtime = sec;
    TEST_ASSERT(::utime(path.c_str(), &tb) == 0);
}

void removeDirRecursive(const std::string& path) {
    DIR* d = ::opendir(path.c_str());
    if (!d) {
        ::unlink(path.c_str());
        return;
    }
    struct dirent* ent = nullptr;
    while ((ent = ::readdir(d)) != nullptr) {
        std::string name(ent->d_name);
        if (name == "." || name == "..") {
            continue;
        }
        std::string child = path + "/" + name;
        struct stat st;
        if (::lstat(child.c_str(), &st) == 0 && S_ISDIR(st.st_mode)) {
            removeDirRecursive(child);
        } else {
            ::unlink(child.c_str());
        }
    }
    ::closedir(d);
    ::rmdir(path.c_str());
}

class TempDir {
public:
    TempDir() {
        static std::atomic<int> seq{0};
        path_ = "/tmp/lkt_" + std::to_string(::getpid()) + "_" + std::to_string(++seq);
        TEST_ASSERT(::mkdir(path_.c_str(), 0700) == 0);
    }
    ~TempDir() {
        removeDirRecursive(path_);
    }
    const std::string& path() const { return path_; }
    std::string child(const std::string& name) const { return path_ + "/" + name; }

private:
    std::string path_;
};

// Minimal RFC 6455 SHA-1 + Base64 helper for test server Sec-WebSocket-Accept
// (clean standalone implementation for the host test suite).
std::string computeWebSocketAccept(const std::string& key) {
    const std::string magic = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    std::vector<uint8_t> msg(magic.begin(), magic.end());
    uint64_t bit_len = static_cast<uint64_t>(msg.size()) * 8ULL;
    msg.push_back(0x80);
    while ((msg.size() % 64) != 56) {
        msg.push_back(0x00);
    }
    for (int i = 7; i >= 0; --i) {
        msg.push_back(static_cast<uint8_t>((bit_len >> (i * 8)) & 0xFF));
    }

    uint32_t h0 = 0x67452301;
    uint32_t h1 = 0xEFCDAB89;
    uint32_t h2 = 0x98BADCFE;
    uint32_t h3 = 0x10325476;
    uint32_t h4 = 0xC3D2E1F0;

    auto rotl = [](uint32_t v, int bits) -> uint32_t {
        return (v << bits) | (v >> (32 - bits));
    };

    for (size_t offset = 0; offset < msg.size(); offset += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; ++i) {
            size_t j = offset + static_cast<size_t>(i) * 4;
            w[i] = (static_cast<uint32_t>(msg[j]) << 24) |
                   (static_cast<uint32_t>(msg[j + 1]) << 16) |
                   (static_cast<uint32_t>(msg[j + 2]) << 8) |
                   static_cast<uint32_t>(msg[j + 3]);
        }
        for (int i = 16; i < 80; ++i) {
            w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        }
        uint32_t a = h0, b = h1, c = h2, d = h3, e = h4;
        for (int i = 0; i < 80; ++i) {
            uint32_t f = 0, k = 0;
            if (i < 20) {
                f = (b & c) | ((~b) & d);
                k = 0x5A827999;
            } else if (i < 40) {
                f = b ^ c ^ d;
                k = 0x6ED9EBA1;
            } else if (i < 60) {
                f = (b & c) | (b & d) | (c & d);
                k = 0x8F1BBCDC;
            } else {
                f = b ^ c ^ d;
                k = 0xCA62C1D6;
            }
            uint32_t temp = rotl(a, 5) + f + e + k + w[i];
            e = d;
            d = c;
            c = rotl(b, 30);
            b = a;
            a = temp;
        }
        h0 += a;
        h1 += b;
        h2 += c;
        h3 += d;
        h4 += e;
    }

    uint8_t digest[20];
    uint32_t hs[5] = {h0, h1, h2, h3, h4};
    for (int i = 0; i < 5; ++i) {
        digest[i * 4] = static_cast<uint8_t>((hs[i] >> 24) & 0xFF);
        digest[i * 4 + 1] = static_cast<uint8_t>((hs[i] >> 16) & 0xFF);
        digest[i * 4 + 2] = static_cast<uint8_t>((hs[i] >> 8) & 0xFF);
        digest[i * 4 + 3] = static_cast<uint8_t>(hs[i] & 0xFF);
    }

    static const char kB64[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    for (size_t i = 0; i < 20; i += 3) {
        uint32_t b0 = digest[i];
        uint32_t b1 = (i + 1 < 20) ? digest[i + 1] : 0;
        uint32_t b2 = (i + 2 < 20) ? digest[i + 2] : 0;
        uint32_t triple = (b0 << 16) | (b1 << 8) | b2;
        out.push_back(kB64[(triple >> 18) & 0x3F]);
        out.push_back(kB64[(triple >> 12) & 0x3F]);
        out.push_back((i + 1 < 20) ? kB64[(triple >> 6) & 0x3F] : '=');
        out.push_back((i + 2 < 20) ? kB64[triple & 0x3F] : '=');
    }
    return out;
}

class FakeDevToolsServer {
public:
    class WsConn {
    public:
        explicit WsConn(int fd) : fd_(fd) {}
        ~WsConn() { close(); }

        void close() {
            int fd = fd_.exchange(-1);
            if (fd >= 0) {
                ::shutdown(fd, SHUT_RDWR);
                ::close(fd);
            }
        }

        bool sendFrameRawBytes(const uint8_t* data, size_t len) {
            int fd = fd_.load();
            if (fd < 0) {
                return false;
            }
            std::lock_guard<std::mutex> lock(send_mu_);
            return writeAll(fd, data, len);
        }

        std::vector<uint8_t> buildFrame(uint8_t opcode, bool fin, const std::string& payload) {
            std::vector<uint8_t> frame;
            frame.push_back(static_cast<uint8_t>((fin ? 0x80 : 0x00) | (opcode & 0x0F)));
            size_t len = payload.size();
            if (len < 126) {
                frame.push_back(static_cast<uint8_t>(len));
            } else if (len < 65536) {
                frame.push_back(126);
                frame.push_back(static_cast<uint8_t>((len >> 8) & 0xFF));
                frame.push_back(static_cast<uint8_t>(len & 0xFF));
            } else {
                frame.push_back(127);
                for (int i = 7; i >= 0; --i) {
                    frame.push_back(static_cast<uint8_t>((static_cast<uint64_t>(len) >> (i * 8)) & 0xFF));
                }
            }
            frame.insert(frame.end(), payload.begin(), payload.end());
            return frame;
        }

        bool sendFrame(uint8_t opcode, bool fin, const std::string& payload) {
            std::vector<uint8_t> frame = buildFrame(opcode, fin, payload);
            return sendFrameRawBytes(frame.data(), frame.size());
        }

        bool sendText(const std::string& text) {
            return sendFrame(0x1, true, text);
        }

        bool sendPing(const std::string& payload) {
            return sendFrame(0x9, true, payload);
        }

        bool sendFragmentedText(const std::string& part1, const std::string& part2,
                                const std::string& ping_between = "") {
            if (!sendFrame(0x1, false, part1)) {
                return false;
            }
            if (!ping_between.empty() && !sendPing(ping_between)) {
                return false;
            }
            return sendFrame(0x0, true, part2);
        }

        bool readMessage(std::string* out, uint8_t* opcode_out = nullptr) {
            int fd = fd_.load();
            if (fd < 0) {
                return false;
            }
            for (;;) {
                uint8_t hdr[2];
                if (!readExact(fd, hdr, 2)) {
                    return false;
                }
                uint8_t opcode = hdr[0] & 0x0F;
                bool masked = (hdr[1] & 0x80) != 0;
                uint64_t len = hdr[1] & 0x7F;
                if (len == 126) {
                    uint8_t ext[2];
                    if (!readExact(fd, ext, 2)) {
                        return false;
                    }
                    len = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
                } else if (len == 127) {
                    uint8_t ext[8];
                    if (!readExact(fd, ext, 8)) {
                        return false;
                    }
                    len = 0;
                    for (int i = 0; i < 8; ++i) {
                        len = (len << 8) | ext[i];
                    }
                }
                uint8_t mask[4] = {0, 0, 0, 0};
                if (masked && !readExact(fd, mask, 4)) {
                    return false;
                }
                std::string payload(static_cast<size_t>(len), '\0');
                if (len > 0 && !readExact(fd, reinterpret_cast<uint8_t*>(&payload[0]),
                                          static_cast<size_t>(len))) {
                    return false;
                }
                if (masked) {
                    for (size_t i = 0; i < payload.size(); ++i) {
                        payload[i] = static_cast<char>(static_cast<uint8_t>(payload[i]) ^ mask[i & 3]);
                    }
                }
                if (opcode == 0xA) {
                    pong_payloads_.push_back(payload);
                    if (opcode_out) {
                        *opcode_out = opcode;
                        *out = payload;
                        return true;
                    }
                    continue;
                }
                if (opcode == 0x8) {
                    return false;
                }
                if (opcode_out) {
                    *opcode_out = opcode;
                }
                *out = std::move(payload);
                return true;
            }
        }

        const std::vector<std::string>& pongPayloads() const { return pong_payloads_; }

    private:
        static bool writeAll(int fd, const uint8_t* data, size_t len) {
            size_t sent = 0;
            while (sent < len) {
#ifdef MSG_NOSIGNAL
                ssize_t n = ::send(fd, data + sent, len - sent, MSG_NOSIGNAL);
#else
                ssize_t n = ::send(fd, data + sent, len - sent, 0);
#endif
                if (n <= 0) {
                    if (n < 0 && errno == EINTR) {
                        continue;
                    }
                    return false;
                }
                sent += static_cast<size_t>(n);
            }
            return true;
        }

        static bool readExact(int fd, uint8_t* dst, size_t len) {
            size_t got = 0;
            while (got < len) {
                ssize_t n = ::recv(fd, dst + got, len - got, 0);
                if (n <= 0) {
                    if (n < 0 && errno == EINTR) {
                        continue;
                    }
                    return false;
                }
                got += static_cast<size_t>(n);
            }
            return true;
        }

        std::atomic<int> fd_;
        std::mutex send_mu_;
        std::vector<std::string> pong_payloads_;
    };

    using WsHandler = std::function<void(const std::string& path, WsConn& conn)>;
    using HttpHandler = std::function<bool(const std::string& path, int client_fd)>;

    explicit FakeDevToolsServer(const std::string& sock_path) : sock_path_(sock_path) {
        int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
        TEST_ASSERT(fd >= 0);
#ifdef SO_NOSIGPIPE
        int yes = 1;
        ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
        struct sockaddr_un addr;
        std::memset(&addr, 0, sizeof(addr));
        addr.sun_family = AF_UNIX;
        TEST_ASSERT(sock_path.size() + 1 <= sizeof(addr.sun_path));
        std::memcpy(addr.sun_path, sock_path.data(), sock_path.size() + 1);
        ::unlink(sock_path.c_str());
        TEST_ASSERT(::bind(fd, reinterpret_cast<struct sockaddr*>(&addr),
                           static_cast<socklen_t>(offsetof(struct sockaddr_un, sun_path) +
                                                  sock_path.size() + 1)) == 0);
        TEST_ASSERT(::listen(fd, 16) == 0);
        listen_fd_.store(fd);
    }

    ~FakeDevToolsServer() { stop(); }

    void setListJson(std::string body) { list_json_ = std::move(body); }
    void setVersionJson(std::string body) { version_json_ = std::move(body); }
    void setWsHandler(WsHandler handler) { ws_handler_ = std::move(handler); }
    void setHttpHandler(HttpHandler handler) { http_handler_ = std::move(handler); }

    void start() {
        accept_thread_ = std::thread([this]() { acceptLoop(); });
    }

    void stop() {
        if (stopped_.exchange(true)) {
            return;
        }
        int lfd = listen_fd_.load();
        if (lfd >= 0) {
            ::shutdown(lfd, SHUT_RDWR);
        }
        if (accept_thread_.joinable()) {
            accept_thread_.join();
        }
        lfd = listen_fd_.exchange(-1);
        if (lfd >= 0) {
            ::close(lfd);
        }
        std::vector<std::thread> workers;
        {
            std::lock_guard<std::mutex> lock(workers_mu_);
            workers.swap(workers_);
        }
        for (auto& t : workers) {
            if (t.joinable()) {
                t.join();
            }
        }
        ::unlink(sock_path_.c_str());
    }

    SocketSpec spec() const { return SocketSpec{false, sock_path_}; }

    static bool sendString(int fd, const std::string& s) {
        size_t off = 0;
        while (off < s.size()) {
#ifdef MSG_NOSIGNAL
            ssize_t n = ::send(fd, s.data() + off, s.size() - off, MSG_NOSIGNAL);
#else
            ssize_t n = ::send(fd, s.data() + off, s.size() - off, 0);
#endif
            if (n <= 0) {
                if (n < 0 && errno == EINTR) {
                    continue;
                }
                return false;
            }
            off += static_cast<size_t>(n);
        }
        return true;
    }

private:
    void acceptLoop() {
        const int lfd = listen_fd_.load();
        while (!stopped_.load()) {
            struct pollfd pfd;
            pfd.fd = lfd;
            pfd.events = POLLIN;
            pfd.revents = 0;
            int rc = ::poll(&pfd, 1, 50);
            if (rc <= 0) {
                continue;
            }
            int client = ::accept(lfd, nullptr, nullptr);
            if (client < 0) {
                continue;
            }
#ifdef SO_NOSIGPIPE
            int yes = 1;
            ::setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
            std::lock_guard<std::mutex> lock(workers_mu_);
            workers_.emplace_back([this, client]() { handleClient(client); });
        }
    }

    void handleClient(int fd) {
        std::string req;
        char buf[2048];
        while (req.find("\r\n\r\n") == std::string::npos) {
            ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
            if (n <= 0) {
                ::close(fd);
                return;
            }
            req.append(buf, static_cast<size_t>(n));
        }

        size_t sp1 = req.find(' ');
        size_t sp2 = (sp1 != std::string::npos) ? req.find(' ', sp1 + 1) : std::string::npos;
        std::string path = (sp1 != std::string::npos && sp2 != std::string::npos)
                               ? req.substr(sp1 + 1, sp2 - sp1 - 1)
                               : "";

        bool is_ws = (req.find("Upgrade: websocket") != std::string::npos) ||
                     (req.find("Upgrade: WebSocket") != std::string::npos);

        if (!is_ws) {
            if (http_handler_ && http_handler_(path, fd)) {
                ::shutdown(fd, SHUT_RDWR);
                ::close(fd);
                return;
            }
            std::string body;
            int status = 200;
            if (path == "/json/list") {
                body = list_json_;
            } else if (path == "/json/version") {
                if (version_json_.empty()) {
                    status = 404;
                } else {
                    body = version_json_;
                }
            } else {
                status = 404;
            }
            std::string resp = "HTTP/1.1 " + std::to_string(status) +
                               (status == 200 ? " OK" : " Not Found") +
                               "\r\nContent-Type: application/json\r\nContent-Length: " +
                               std::to_string(body.size()) + "\r\n\r\n" + body;
            sendString(fd, resp);
            ::shutdown(fd, SHUT_RDWR);
            ::close(fd);
            return;
        }

        std::string key;
        const std::string key_hdr = "Sec-WebSocket-Key:";
        size_t kpos = req.find(key_hdr);
        if (kpos != std::string::npos) {
            size_t vstart = kpos + key_hdr.size();
            while (vstart < req.size() && req[vstart] == ' ') {
                ++vstart;
            }
            size_t vend = req.find("\r\n", vstart);
            if (vend != std::string::npos) {
                key = req.substr(vstart, vend - vstart);
            }
        }
        std::string accept = computeWebSocketAccept(key);
        std::string resp =
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Accept: " +
            accept + "\r\n\r\n";
        if (!sendString(fd, resp)) {
            ::close(fd);
            return;
        }

        WsConn conn(fd);
        if (ws_handler_) {
            ws_handler_(path, conn);
        }
        conn.close();
    }

    std::string sock_path_;
    std::atomic<int> listen_fd_{-1};
    std::atomic<bool> stopped_{false};
    std::string list_json_;
    std::string version_json_;
    WsHandler ws_handler_;
    HttpHandler http_handler_;
    std::thread accept_thread_;
    std::mutex workers_mu_;
    std::vector<std::thread> workers_;
};

int extractJsonId(const std::string& msg) {
    size_t pos = msg.find("\"id\"");
    if (pos == std::string::npos) {
        return -1;
    }
    pos = msg.find(':', pos);
    if (pos == std::string::npos) {
        return -1;
    }
    ++pos;
    while (pos < msg.size() && (msg[pos] == ' ' || msg[pos] == '\t')) {
        ++pos;
    }
    int val = 0;
    bool any = false;
    while (pos < msg.size() && msg[pos] >= '0' && msg[pos] <= '9') {
        any = true;
        val = val * 10 + (msg[pos] - '0');
        ++pos;
    }
    return any ? val : -1;
}

// ── Test 1: originOf, selectPageTarget, selectBrowserWsPath (Review Focus #1) ──
void testOriginAndTargetSelection() {
    TEST_ASSERT_EQ(originOf("http://127.0.0.1:8000"), "http://127.0.0.1:8000");
    TEST_ASSERT_EQ(originOf("http://127.0.0.1:80/chat"), "http://127.0.0.1");
    TEST_ASSERT_EQ(originOf("https://Example.COM:443/index.html?a=1#h"), "https://example.com");
    TEST_ASSERT_EQ(originOf("https://user:pw@Example.COM:8443/x"), "https://example.com:8443");
    TEST_ASSERT_EQ(originOf("http://[::1]:8000/app"), "http://[::1]:8000");
    TEST_ASSERT_EQ(originOf("https://[::1]:443/app"), "https://[::1]");
    TEST_ASSERT_EQ(originOf("http://[::1]/app"), "http://[::1]");
    TEST_ASSERT_EQ(originOf("http://192.168.1.5:8000/"), "http://192.168.1.5:8000");
    TEST_ASSERT_EQ(originOf(""), "");
    TEST_ASSERT_EQ(originOf("about:blank"), "");
    TEST_ASSERT_EQ(originOf("data:text/html,hi"), "");
    TEST_ASSERT_EQ(originOf("://no-scheme"), "");
    TEST_ASSERT_EQ(originOf("https://"), "");

    const std::string local_list = R"([
        {"id":"sw","type":"service_worker","url":"http://127.0.0.1:8000/sw.js","webSocketDebuggerUrl":"ws://x/devtools/page/SW"},
        {"id":"p1","type":"page","url":"http://127.0.0.1:8000/index.html","webSocketDebuggerUrl":"ws://x/devtools/page/A"}
    ])";
    PageTarget target;
    TEST_ASSERT(selectPageTarget(local_list, "http://127.0.0.1:8000", &target));
    TEST_ASSERT_EQ(target.id, "p1");
    TEST_ASSERT_EQ(target.ws_path, "/devtools/page/A");

    const std::string remote_list = R"([
        {"id":"other","type":"page","url":"https://other.example/","webSocketDebuggerUrl":"ws://x/devtools/page/OTHER"},
        {"id":"remote","type":"page","url":"https://example.com/index.html","webSocketDebuggerUrl":"ws://x/devtools/page/REMOTE"}
    ])";
    TEST_ASSERT(selectPageTarget(remote_list, "https://Example.COM:443/", &target));
    TEST_ASSERT_EQ(target.ws_path, "/devtools/page/REMOTE");

    const std::string ipv6_lan_list = R"([
        {"id":"v6","type":"page","url":"http://[::1]:8000/main","webSocketDebuggerUrl":"ws://x/devtools/page/V6"},
        {"id":"lan","type":"page","url":"http://192.168.1.5:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/LAN"}
    ])";
    TEST_ASSERT(selectPageTarget(ipv6_lan_list, "http://[::1]:8000", &target));
    TEST_ASSERT_EQ(target.ws_path, "/devtools/page/V6");
    TEST_ASSERT(selectPageTarget(ipv6_lan_list, "http://192.168.1.5:8000", &target));
    TEST_ASSERT_EQ(target.ws_path, "/devtools/page/LAN");

    const std::string spoof_list = R"([
        {"id":"spoof","type":"page","url":"https://example.com.evil.test/","webSocketDebuggerUrl":"ws://x/devtools/page/SPOOF"},
        {"id":"port","type":"page","url":"https://example.com:8443/","webSocketDebuggerUrl":"ws://x/devtools/page/PORT"},
        {"id":"scheme","type":"page","url":"http://example.com/","webSocketDebuggerUrl":"ws://x/devtools/page/SCHEME"},
        {"id":"empty","type":"page","url":"","webSocketDebuggerUrl":"ws://x/devtools/page/EMPTY"},
        {"id":"other","type":"other","url":"https://example.com/","webSocketDebuggerUrl":"ws://x/devtools/page/OTHER"}
    ])";
    TEST_ASSERT(!selectPageTarget(spoof_list, "https://example.com", &target));
    TEST_ASSERT(!selectPageTarget(spoof_list, "", &target));

    TEST_ASSERT_EQ(
        selectBrowserWsPath(R"({"Browser":"Chrome/144.0.0.0","webSocketDebuggerUrl":"ws://localhost/devtools/browser/abc-123"})"),
        "/devtools/browser/abc-123");
    TEST_ASSERT_EQ(selectBrowserWsPath(R"({"Browser":"Chrome/144.0.0.0"})"), "");
    TEST_ASSERT_EQ(selectBrowserWsPath("{}"), "");
    std::cout << "PASS: testOriginAndTargetSelection\n";
}

// ── Test 2: Single-pass DataCollected slice extractor ──
void testExtractDataCollectedEventsSlice() {
    const std::string batch =
        R"({"sessionId":"s1","params":{"value":[ {"name":"ev\"1]","args":{"path":"C:\\\\","text":"中文]内容","nested":[1,{"k":"v"}]}}, {"name":"ev2","ph":"I","ts":2} ]},"method":"Tracing.dataCollected"})";
    DataCollectedSlice slice;
    TEST_ASSERT(extractDataCollectedEventsSlice(
        reinterpret_cast<const uint8_t*>(batch.data()), batch.size(), &slice));
    TEST_ASSERT_EQ(slice.event_count, size_t{2});
    std::string extracted(batch.substr(slice.start_offset, slice.length));
    TEST_ASSERT_EQ(
        extracted,
        R"({"name":"ev\"1]","args":{"path":"C:\\\\","text":"中文]内容","nested":[1,{"k":"v"}]}}, {"name":"ev2","ph":"I","ts":2})");

    const std::string empty_batch = R"({"method":"Tracing.dataCollected","params":{"value":[]}})";
    TEST_ASSERT(extractDataCollectedEventsSlice(
        reinterpret_cast<const uint8_t*>(empty_batch.data()), empty_batch.size(), &slice));
    TEST_ASSERT_EQ(slice.event_count, size_t{0});

    const std::string complete_msg = R"({"method":"Tracing.tracingComplete","params":{}})";
    TEST_ASSERT(!extractDataCollectedEventsSlice(
        reinterpret_cast<const uint8_t*>(complete_msg.data()), complete_msg.size(), &slice));

    const std::string trailing_comma = R"({"method":"Tracing.dataCollected","params":{"value":[{"a":1},]}})";
    TEST_ASSERT(!extractDataCollectedEventsSlice(
        reinterpret_cast<const uint8_t*>(trailing_comma.data()), trailing_comma.size(), &slice));

    const std::string truncated = R"({"method":"Tracing.dataCollected","params":{"value":[{"a":"unterminated)";
    TEST_ASSERT(!extractDataCollectedEventsSlice(
        reinterpret_cast<const uint8_t*>(truncated.data()), truncated.size(), &slice));

    const std::string backslash_eof = R"({"method":"Tracing.dataCollected","params":{"value":[{"a":"\)";
    TEST_ASSERT(!extractDataCollectedEventsSlice(
        reinterpret_cast<const uint8_t*>(backslash_eof.data()), backslash_eof.size(), &slice));

    std::cout << "PASS: testExtractDataCollectedEventsSlice\n";
}

// ── Test 3: Heap snapshot unescaping, fragmentation, and failure cleanup (Review Focus #2) ──
void testHeapSnapshotStreamingAndFailureCleanup() {
    TempDir dir;
    FakeDevToolsServer server(dir.child("devtools.sock"));
    server.setListJson(
        R"([{"id":"page-1","type":"page","url":"https://Example.COM:443/app","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");

    std::atomic<bool> fail_mode{false};
    std::atomic<bool> saw_pong{false};

    server.setWsHandler([&](const std::string& path, FakeDevToolsServer::WsConn& conn) {
        TEST_ASSERT_EQ(path, "/devtools/page/1");
        std::string msg1, msg2;
        TEST_ASSERT(conn.readMessage(&msg1));
        TEST_ASSERT(msg1.find("HeapProfiler.enable") != std::string::npos);
        TEST_ASSERT(conn.readMessage(&msg2));
        TEST_ASSERT(msg2.find("HeapProfiler.takeHeapSnapshot") != std::string::npos);

        if (fail_mode.load()) {
            conn.sendText(R"({"method":"HeapProfiler.addHeapSnapshotChunk","params":{"chunk":"{\"partial\":"}})");
            conn.sendText(R"({"id":2,"error":{"code":-32000,"message":"snapshot aborted"}})");
            return;
        }

        // Chunk 1 sent as fragmented WebSocket frames with an interleaved Ping frame.
        const std::string ev1 =
            R"({"method":"HeapProfiler.addHeapSnapshotChunk","params":{"chunk":"{\"strings\":[\"q:\\\"x\\\"\",\"bs:\\\\\",\"lt:\u003c\",\"emoji:\uD83D\uDE00\"],\n\t"}})";
        const size_t split = ev1.size() / 2;
        TEST_ASSERT(conn.sendFragmentedText(ev1.substr(0, split), ev1.substr(split), "hb"));

        // Verify client auto-Pong replies cleanly without corrupting message assembly.
        std::string pong_check;
        uint8_t op = 0;
        TEST_ASSERT(conn.readMessage(&pong_check, &op));
        TEST_ASSERT_EQ(op, uint8_t{0xA});
        TEST_ASSERT_EQ(pong_check, "hb");
        saw_pong.store(true);

        // Chunk 2 completes the JSON object.
        const std::string ev2 =
            R"({"method":"HeapProfiler.addHeapSnapshotChunk","params":{"chunk":"\"ok\":true}"}})";
        TEST_ASSERT(conn.sendText(ev2));
        TEST_ASSERT(conn.sendText(R"({"id":1,"result":{}})"));
        TEST_ASSERT(conn.sendText(R"({"id":2,"result":{}})"));
    });
    server.start();

    CaptureManager mgr;
    TEST_ASSERT(mgr.tryBeginHeapCapture());
    TEST_ASSERT(!mgr.tryBeginHeapCapture());

    const std::string ok_path = dir.child("sub/luker-heap-1.heapsnapshot");
    std::string err;
    TEST_ASSERT(mgr.captureHeapSnapshot(server.spec(), "https://example.com", ok_path, &err));
    TEST_ASSERT(err.empty());
    TEST_ASSERT(saw_pong.load());
    TEST_ASSERT(fileExists(ok_path));

    const std::string expected_json =
        "{\"strings\":[\"q:\\\"x\\\"\",\"bs:\\\\\",\"lt:<\",\"emoji:\xF0\x9F\x98\x80\"],\n\t\"ok\":true}";
    TEST_ASSERT_EQ(readFileText(ok_path), expected_json);

    // Failed capture deletes partial file and releases heapInFlight.
    TEST_ASSERT(mgr.tryBeginHeapCapture());
    fail_mode.store(true);
    const std::string fail_path = dir.child("luker-heap-fail.heapsnapshot");
    TEST_ASSERT(!mgr.captureHeapSnapshot(server.spec(), "https://example.com", fail_path, &err));
    TEST_ASSERT(!err.empty());
    TEST_ASSERT(!fileExists(fail_path));
    TEST_ASSERT(mgr.tryBeginHeapCapture());
    mgr.endHeapCapture();

    std::cout << "PASS: testHeapSnapshotStreamingAndFailureCleanup\n";
}

// ── Test 4: Browser target trace + exact categories + pruning ──
void testBrowserTraceAndPruning() {
    TempDir dir;
    const std::string trace_dir = dir.child("cdp");
    TEST_ASSERT(::mkdir(trace_dir.c_str(), 0700) == 0);

    const std::string heap_keep = trace_dir + "/luker-heap-20261201-000001.heapsnapshot";
    const std::string old1 = trace_dir + "/luker-trace-20261201-000001.json";
    const std::string old2 = trace_dir + "/luker-trace-20261201-000002.json";
    const std::string old3 = trace_dir + "/luker-trace-20261201-000003.json";
    writeFileText(heap_keep, "{}");
    writeFileText(old1, R"({"traceEvents":[]})");
    writeFileText(old2, R"({"traceEvents":[]})");
    writeFileText(old3, R"({"traceEvents":[]})");
    setFileMtimeSeconds(old1, 1000);
    setFileMtimeSeconds(old2, 2000);
    setFileMtimeSeconds(old3, 3000);

    FakeDevToolsServer server(dir.child("devtools.sock"));
    server.setListJson(
        R"([{"id":"page-1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
    server.setVersionJson(
        R"({"Browser":"Chrome/144.0.0.0","webSocketDebuggerUrl":"ws://x/devtools/browser/br-1"})");

    std::atomic<bool> saw_discover{false};
    std::atomic<bool> saw_page_enable{false};
    std::atomic<bool> saw_categories{false};
    std::atomic<bool> saw_report_events{false};

    server.setWsHandler([&](const std::string& path, FakeDevToolsServer::WsConn& conn) {
        TEST_ASSERT_EQ(path, "/devtools/browser/br-1");
        std::string msg;
        while (conn.readMessage(&msg)) {
            if (msg.find("Page.enable") != std::string::npos) {
                saw_page_enable.store(true);
            }
            if (msg.find("Target.setDiscoverTargets") != std::string::npos) {
                saw_discover.store(true);
                int id = extractJsonId(msg);
                conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
            } else if (msg.find("Tracing.start") != std::string::npos) {
                saw_categories.store(msg.find(kTraceCategories) != std::string::npos);
                saw_report_events.store(msg.find("\"ReportEvents\"") != std::string::npos);
                int id = extractJsonId(msg);
                conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                conn.sendText(
                    R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"e1","ph":"X","ts":1,"dur":2}]}})");
                conn.sendText(
                    R"({"method":"Tracing.dataCollected","params":{"value":[]}})");
                conn.sendText(
                    R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"e2","ph":"I","ts":5},{"name":"e3","ph":"I","ts":6}]}})");
            } else if (msg.find("Tracing.end") != std::string::npos) {
                conn.sendText(
                    R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"e4","ph":"I","ts":7}]}})");
                int id = extractJsonId(msg);
                conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
                break;
            }
        }
    });
    server.start();

    CaptureManager mgr;
    TEST_ASSERT(!mgr.isTraceRecording());

    const std::string trace_path = trace_dir + "/luker-trace-20261202-000004.json";
    bool cancelled = false;
    std::string err;
    TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));
    TEST_ASSERT(!cancelled);
    TEST_ASSERT(err.empty());
    TEST_ASSERT(mgr.isTraceRecording());
    TEST_ASSERT(saw_discover.load());
    TEST_ASSERT(!saw_page_enable.load());
    TEST_ASSERT(saw_categories.load());
    TEST_ASSERT(saw_report_events.load());

    // Pruned down to kRetainedTraceLimit - 1 = 1 old trace + new trace = 2 total.
    TEST_ASSERT(!fileExists(old1));
    TEST_ASSERT(!fileExists(old2));
    TEST_ASSERT(fileExists(old3));
    TEST_ASSERT(fileExists(heap_keep));

    std::string saved;
    TEST_ASSERT(mgr.stopTrace(&saved, &err));
    TEST_ASSERT(err.empty());
    TEST_ASSERT_EQ(saved, trace_path);
    TEST_ASSERT(!mgr.isTraceRecording());

    const std::string text = readFileText(trace_path);
    const std::string expected =
        R"({"traceEvents":[{"name":"e1","ph":"X","ts":1,"dur":2},{"name":"e2","ph":"I","ts":5},{"name":"e3","ph":"I","ts":6},{"name":"e4","ph":"I","ts":7}]})"
        "\n";
    TEST_ASSERT_EQ(text, expected);

    std::cout << "PASS: testBrowserTraceAndPruning\n";
}

// ── Test 5: Fallback to page target when /json/version misses or rejects Tracing.start ──
void testPageTargetFallback() {
    TempDir dir;

    // 5a: /json/version omits webSocketDebuggerUrl
    {
        FakeDevToolsServer server(dir.child("s1.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://192.168.1.5:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/P1"}])");
        server.setVersionJson(R"({"Browser":"Chrome/144.0.0.0"})");
        std::atomic<bool> used_page{false};
        server.setWsHandler([&](const std::string& path, FakeDevToolsServer::WsConn& conn) {
            TEST_ASSERT_EQ(path, "/devtools/page/P1");
            used_page.store(true);
            std::string msg;
            while (conn.readMessage(&msg)) {
                int id = extractJsonId(msg);
                if (msg.find("Tracing.start") != std::string::npos) {
                    conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                } else if (msg.find("Tracing.end") != std::string::npos) {
                    conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                    conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
                    break;
                }
            }
        });
        server.start();

        CaptureManager mgr;
        bool cancelled = false;
        std::string err;
        std::string out_path = dir.child("luker-trace-fb1.json");
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://192.168.1.5:8000", out_path, &cancelled, &err));
        TEST_ASSERT(!cancelled);
        TEST_ASSERT(used_page.load());

        std::string saved;
        TEST_ASSERT(mgr.stopTrace(&saved, &err));
        TEST_ASSERT_EQ(saved, out_path);
        TEST_ASSERT_EQ(readFileText(out_path), "{\"traceEvents\":[]}\n");
    }

    // 5b: browser target rejects Tracing.start -> falls back to page target
    {
        FakeDevToolsServer server(dir.child("s2.sock"));
        server.setListJson(
            R"([{"id":"p2","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/P2"}])");
        server.setVersionJson(
            R"({"Browser":"Chrome/144.0.0.0","webSocketDebuggerUrl":"ws://x/devtools/browser/BR"})");
        std::atomic<bool> browser_rejected{false};
        std::atomic<bool> page_succeeded{false};

        server.setWsHandler([&](const std::string& path, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            while (conn.readMessage(&msg)) {
                int id = extractJsonId(msg);
                if (path == "/devtools/browser/BR") {
                    if (msg.find("Target.setDiscoverTargets") != std::string::npos) {
                        conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                    } else if (msg.find("Tracing.start") != std::string::npos) {
                        browser_rejected.store(true);
                        conn.sendText("{\"id\":" + std::to_string(id) +
                                      R"(,"error":{"code":-32601,"message":"Tracing not available on browser"}})");
                        break;
                    }
                } else {
                    TEST_ASSERT_EQ(path, "/devtools/page/P2");
                    if (msg.find("Tracing.start") != std::string::npos) {
                        page_succeeded.store(true);
                        conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                        conn.sendText(
                            R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"page_ev","ph":"X","ts":2,"dur":3}]}})");
                    } else if (msg.find("Tracing.end") != std::string::npos) {
                        conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                        conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
                        break;
                    }
                }
            }
        });
        server.start();

        CaptureManager mgr;
        bool cancelled = false;
        std::string err;
        std::string out_path = dir.child("luker-trace-fb2.json");
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", out_path, &cancelled, &err));
        TEST_ASSERT(browser_rejected.load());
        TEST_ASSERT(page_succeeded.load());

        std::string saved;
        TEST_ASSERT(mgr.stopTrace(&saved, &err));
        TEST_ASSERT_EQ(saved, out_path);
        TEST_ASSERT_EQ(
            readFileText(out_path),
            R"({"traceEvents":[{"name":"page_ev","ph":"X","ts":2,"dur":3}]})"
            "\n");
    }

    std::cout << "PASS: testPageTargetFallback\n";
}

// ── Test 6: Concurrent finalizeTrace() join during Target.targetCrashed (Review Focus #3) ──
void testConcurrentFinalizeJoinOnTargetCrashed() {
    TempDir dir;
    FakeDevToolsServer server(dir.child("devtools.sock"));
    server.setListJson(
        R"([{"id":"target-1","type":"page","url":"https://example.com/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
    server.setVersionJson(
        R"({"Browser":"Chrome/144.0.0.0","webSocketDebuggerUrl":"ws://x/devtools/browser/1"})");

    std::mutex srv_mu;
    std::condition_variable srv_cv;
    bool end_received = false;
    bool allow_complete = false;

    server.setWsHandler([&](const std::string& path, FakeDevToolsServer::WsConn& conn) {
        TEST_ASSERT_EQ(path, "/devtools/browser/1");
        std::string msg;
        while (conn.readMessage(&msg)) {
            int id = extractJsonId(msg);
            if (msg.find("Target.setDiscoverTargets") != std::string::npos) {
                conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
            } else if (msg.find("Tracing.start") != std::string::npos) {
                conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                conn.sendText(
                    R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"before_crash","ph":"X","ts":10,"dur":4}]}})");
                conn.sendText(
                    R"({"method":"Target.targetCrashed","params":{"targetId":"target-1"}})");
            } else if (msg.find("Tracing.end") != std::string::npos) {
                {
                    std::lock_guard<std::mutex> lock(srv_mu);
                    end_received = true;
                    srv_cv.notify_all();
                }
                {
                    std::unique_lock<std::mutex> lock(srv_mu);
                    srv_cv.wait(lock, [&]() { return allow_complete; });
                }
                conn.sendText(
                    R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"trailing","ph":"I","ts":20}]}})");
                conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
                break;
            }
        }
    });
    server.start();

    CaptureManager mgr;
    std::mutex cb_mu;
    std::condition_variable cb_cv;
    std::vector<std::string> cb_paths;
    std::atomic<bool> cb_checked_non_deadlock{false};
    mgr.setOnUnexpectedFinalize([&](const std::string& path) {
        // Must NOT hold internal trace_mutex_ when invoking callback.
        cb_checked_non_deadlock.store(!mgr.isTraceRecording());
        std::lock_guard<std::mutex> lock(cb_mu);
        cb_paths.push_back(path);
        cb_cv.notify_all();
    });

    const std::string trace_path = dir.child("luker-trace-crash.json");
    bool cancelled = false;
    std::string err;
    TEST_ASSERT(mgr.startTrace(server.spec(), "https://example.com", trace_path, &cancelled, &err));

    // Wait until reader thread received Target.targetCrashed and sent Tracing.end.
    {
        std::unique_lock<std::mutex> lock(srv_mu);
        TEST_ASSERT(srv_cv.wait_for(lock, std::chrono::seconds(2), [&]() { return end_received; }));
    }
    TEST_ASSERT(!mgr.isTraceRecording());

    // Launch two concurrent callers of finalizeTrace() while tracingComplete is still delayed.
    std::atomic<bool> fin1_done{false};
    std::atomic<bool> fin2_done{false};
    std::string fin1_path, fin2_path;
    std::thread t1([&]() {
        fin1_path = mgr.finalizeTrace();
        fin1_done.store(true);
    });
    std::thread t2([&]() {
        fin2_path = mgr.finalizeTrace();
        fin2_done.store(true);
    });

    // Both finalizeTrace() calls must block until Tracing.tracingComplete seals the file.
    std::this_thread::sleep_for(std::chrono::milliseconds(80));
    TEST_ASSERT(!fin1_done.load());
    TEST_ASSERT(!fin2_done.load());

    {
        std::lock_guard<std::mutex> lock(srv_mu);
        allow_complete = true;
        srv_cv.notify_all();
    }

    t1.join();
    t2.join();

    TEST_ASSERT_EQ(fin1_path, trace_path);
    TEST_ASSERT_EQ(fin2_path, trace_path);
    TEST_ASSERT(!mgr.isTraceRecording());

    const std::string text = readFileText(trace_path);
    const std::string expected =
        R"({"traceEvents":[{"name":"before_crash","ph":"X","ts":10,"dur":4},{"name":"trailing","ph":"I","ts":20}]})"
        "\n";
    TEST_ASSERT_EQ(text, expected);

    {
        std::unique_lock<std::mutex> lock(cb_mu);
        TEST_ASSERT(cb_cv.wait_for(lock, std::chrono::seconds(2), [&]() { return !cb_paths.empty(); }));
        TEST_ASSERT_EQ(cb_paths.size(), size_t{1});
        TEST_ASSERT_EQ(cb_paths[0], trace_path);
    }
    TEST_ASSERT(cb_checked_non_deadlock.load());

    std::cout << "PASS: testConcurrentFinalizeJoinOnTargetCrashed\n";
}

// ── Test 7: Cooperative start cancellation & token isolation (Review Focus #4) ──
void testCooperativeStartCancelAndTokenIsolation() {
    TempDir dir;
    FakeDevToolsServer server(dir.child("devtools.sock"));
    server.setListJson(
        R"([{"id":"p1","type":"page","url":"https://example.com/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
    server.setVersionJson(
        R"({"Browser":"Chrome/144.0.0.0","webSocketDebuggerUrl":"ws://x/devtools/browser/1"})");

    std::mutex srv_mu;
    std::condition_variable srv_cv;
    bool attempt1_saw_start = false;
    bool allow_attempt1_unwind = false;
    bool allow_attempt2_ack = false;
    std::atomic<int> page_connections{0};
    std::atomic<int> browser_connections{0};

    server.setWsHandler([&](const std::string& path, FakeDevToolsServer::WsConn& conn) {
        if (path == "/devtools/browser/1") {
            int conn_idx = ++browser_connections;
            std::string msg;
            while (conn.readMessage(&msg)) {
                int id = extractJsonId(msg);
                if (msg.find("Target.setDiscoverTargets") != std::string::npos) {
                    conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                } else if (msg.find("Tracing.start") != std::string::npos) {
                    if (conn_idx == 1) {
                        {
                            std::lock_guard<std::mutex> lock(srv_mu);
                            attempt1_saw_start = true;
                            srv_cv.notify_all();
                        }
                        std::unique_lock<std::mutex> lock(srv_mu);
                        srv_cv.wait_for(lock, std::chrono::seconds(2),
                                        [&]() { return allow_attempt1_unwind; });
                        break;
                    } else {
                        {
                            std::unique_lock<std::mutex> lock(srv_mu);
                            srv_cv.wait_for(lock, std::chrono::seconds(2),
                                            [&]() { return allow_attempt2_ack; });
                        }
                        conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                        conn.sendText(
                            R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"attempt2","ph":"X","ts":1,"dur":1}]}})");
                    }
                } else if (msg.find("Tracing.end") != std::string::npos) {
                    conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                    conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
                    break;
                }
            }
        } else {
            ++page_connections;
        }
    });
    server.start();

    CaptureManager mgr;

    // 7a: Cooperative cancel during startTrace (without fallback to page target).
    const std::string cancelled_path = dir.child("luker-trace-cancelled.json");
    bool start1_ok = false;
    bool start1_cancelled = false;
    std::string start1_err;
    std::atomic<bool> start1_done{false};

    auto attempt1 = mgr.claimTraceStart();
    TEST_ASSERT(attempt1 != nullptr);
    TEST_ASSERT(mgr.claimTraceStart() == nullptr);
    TEST_ASSERT(mgr.isTraceRecording());

    std::thread t1([&]() {
        start1_ok = mgr.runTraceStart(attempt1, server.spec(), "https://example.com", cancelled_path,
                                      &start1_cancelled, &start1_err);
        start1_done.store(true);
    });

    {
        std::unique_lock<std::mutex> lock(srv_mu);
        TEST_ASSERT(srv_cv.wait_for(lock, std::chrono::seconds(2), [&]() { return attempt1_saw_start; }));
    }
    TEST_ASSERT(mgr.isTraceRecording());

    // Cancel attempt1 and immediately claim & start attempt2 before attempt1 finishes unwinding.
    std::string stop_saved = "non-empty";
    std::string stop_err;
    TEST_ASSERT(mgr.stopTrace(&stop_saved, &stop_err));
    TEST_ASSERT(stop_saved.empty());
    TEST_ASSERT(stop_err.empty());
    TEST_ASSERT(!mgr.isTraceRecording());

    auto attempt2 = mgr.claimTraceStart();
    TEST_ASSERT(attempt2 != nullptr);
    TEST_ASSERT(mgr.isTraceRecording());

    const std::string path2 = dir.child("luker-trace-attempt2.json");
    bool start2_ok = false;
    bool start2_cancelled = false;
    std::string start2_err;
    std::thread t2([&]() {
        start2_ok = mgr.runTraceStart(attempt2, server.spec(), "https://example.com", path2,
                                      &start2_cancelled, &start2_err);
    });

    // Unblock attempt1 unwind; stale cancel must not clobber attempt2.
    {
        std::lock_guard<std::mutex> lock(srv_mu);
        allow_attempt1_unwind = true;
        srv_cv.notify_all();
    }
    t1.join();

    TEST_ASSERT(start1_done.load());
    TEST_ASSERT(start1_ok);
    TEST_ASSERT(start1_cancelled);
    TEST_ASSERT(start1_err.empty());
    TEST_ASSERT(!fileExists(cancelled_path));
    TEST_ASSERT_EQ(page_connections.load(), 0);

    // Calling cancelPendingTraceStart with stale attempt1 token must not disturb attempt2.
    mgr.cancelPendingTraceStart(attempt1);
    TEST_ASSERT(mgr.isTraceRecording());

    {
        std::lock_guard<std::mutex> lock(srv_mu);
        allow_attempt2_ack = true;
        srv_cv.notify_all();
    }
    t2.join();

    TEST_ASSERT(start2_ok);
    TEST_ASSERT(!start2_cancelled);
    TEST_ASSERT(start2_err.empty());
    TEST_ASSERT(mgr.isTraceRecording());

    std::string final_saved;
    TEST_ASSERT(mgr.stopTrace(&final_saved, &stop_err));
    TEST_ASSERT_EQ(final_saved, path2);
    TEST_ASSERT(!mgr.isTraceRecording());
    TEST_ASSERT_EQ(
        readFileText(path2),
        R"({"traceEvents":[{"name":"attempt2","ph":"X","ts":1,"dur":1}]})"
        "\n");

    std::cout << "PASS: testCooperativeStartCancelAndTokenIsolation\n";
}

// ── Test 8: Unexpected WebSocket EOF fires onUnexpectedFinalize & seals/prunes empty ──
void testUnexpectedEof() {
    TempDir dir;

    // 8a: With events -> seals partial file and fires onUnexpectedFinalize with saved path
    {
        FakeDevToolsServer server(dir.child("eof1.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
        server.setWsHandler([](const std::string&, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            TEST_ASSERT(conn.readMessage(&msg));
            int id = extractJsonId(msg);
            conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
            conn.sendText(
                R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"partial_ev","ph":"X","ts":3,"dur":9}]}})");
            conn.close();
        });
        server.start();

        CaptureManager mgr;
        std::mutex mu;
        std::condition_variable cv;
        std::string cb_path;
        bool cb_called = false;
        mgr.setOnUnexpectedFinalize([&](const std::string& p) {
            std::lock_guard<std::mutex> lock(mu);
            cb_path = p;
            cb_called = true;
            cv.notify_all();
        });

        const std::string trace_path = dir.child("luker-trace-eof1.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        {
            std::unique_lock<std::mutex> lock(mu);
            TEST_ASSERT(cv.wait_for(lock, std::chrono::seconds(2), [&]() { return cb_called; }));
        }
        TEST_ASSERT_EQ(cb_path, trace_path);
        TEST_ASSERT(!mgr.isTraceRecording());
        TEST_ASSERT_EQ(
            readFileText(trace_path),
            R"({"traceEvents":[{"name":"partial_ev","ph":"X","ts":3,"dur":9}]})"
            "\n");
        TEST_ASSERT_EQ(mgr.finalizeTrace(), "");
    }

    // 8b: Zero events on unexpected EOF -> deletes file and notifies ""
    {
        FakeDevToolsServer server(dir.child("eof2.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
        server.setWsHandler([](const std::string&, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            TEST_ASSERT(conn.readMessage(&msg));
            int id = extractJsonId(msg);
            conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
            conn.close();
        });
        server.start();

        CaptureManager mgr;
        std::mutex mu;
        std::condition_variable cv;
        std::string cb_path = "sentinel";
        bool cb_called = false;
        mgr.setOnUnexpectedFinalize([&](const std::string& p) {
            std::lock_guard<std::mutex> lock(mu);
            cb_path = p;
            cb_called = true;
            cv.notify_all();
        });

        const std::string trace_path = dir.child("luker-trace-eof2.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        {
            std::unique_lock<std::mutex> lock(mu);
            TEST_ASSERT(cv.wait_for(lock, std::chrono::seconds(2), [&]() { return cb_called; }));
        }
        TEST_ASSERT(cb_path.empty());
        TEST_ASSERT(!fileExists(trace_path));
        TEST_ASSERT(!mgr.isTraceRecording());
    }

    std::cout << "PASS: testUnexpectedEof\n";
}

// ── Test 9: Bounded finalizeTrace timeout and clean destruction while recording ──
void testFinalizeTimeoutAndDestructorSafety() {
    TempDir dir;
    FakeDevToolsServer server(dir.child("timeout.sock"));
    server.setListJson(
        R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");

    std::mutex srv_mu;
    std::condition_variable srv_cv;
    bool hold_open = true;

    server.setWsHandler([&](const std::string&, FakeDevToolsServer::WsConn& conn) {
        std::string msg;
        while (conn.readMessage(&msg)) {
            int id = extractJsonId(msg);
            if (msg.find("Tracing.start") != std::string::npos) {
                conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                conn.sendText(
                    R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"kept","ph":"X","ts":1,"dur":2}]}})");
            } else if (msg.find("Tracing.end") != std::string::npos) {
                // Deliberately withhold Tracing.tracingComplete to exercise 2000ms bounded drain.
                std::unique_lock<std::mutex> lock(srv_mu);
                srv_cv.wait_for(lock, std::chrono::seconds(5), [&]() { return !hold_open; });
                break;
            }
        }
    });
    server.start();

    {
        CaptureManager mgr;
        const std::string trace_path = dir.child("luker-trace-timeout.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        auto t0 = std::chrono::steady_clock::now();
        std::string finalized = mgr.finalizeTrace();
        auto elapsed_ms =
            std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0).count();

        TEST_ASSERT_EQ(finalized, trace_path);
        TEST_ASSERT(!mgr.isTraceRecording());
        TEST_ASSERT(elapsed_ms >= 1800 && elapsed_ms < 3800);
        TEST_ASSERT_EQ(
            readFileText(trace_path),
            R"({"traceEvents":[{"name":"kept","ph":"X","ts":1,"dur":2}]})"
            "\n");
    }

    // Verify destroying CaptureManager while an active recording is open joins cleanly without UAF.
    {
        CaptureManager mgr;
        const std::string active_path = dir.child("luker-trace-dtor.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", active_path, &cancelled, &err));
        TEST_ASSERT(mgr.isTraceRecording());
    }

    {
        std::lock_guard<std::mutex> lock(srv_mu);
        hold_open = false;
        srv_cv.notify_all();
    }

    std::cout << "PASS: testFinalizeTimeoutAndDestructorSafety\n";
}

// ── Test 10 (Regression for Finding 1): Mid-fragmented / partial-frame finalizeTrace() wake ──
void testFinalizeWakeMidFragmentedFrameAndPartialRead() {
    TempDir dir;

    // 10a: finalizeTrace() wakes reader between WebSocket text fragments (after Ping/Pong).
    {
        FakeDevToolsServer server(dir.child("frag1.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");

        std::mutex srv_mu;
        std::condition_variable srv_cv;
        bool mid_frag_ready = false;

        server.setWsHandler([&](const std::string&, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            TEST_ASSERT(conn.readMessage(&msg));
            int id = extractJsonId(msg);
            conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");

            const std::string part1 = R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"frag_between",)";
            const std::string part2 = R"("ph":"X","ts":12,"dur":3}]}})";

            TEST_ASSERT(conn.sendFrame(0x1, false, part1));
            TEST_ASSERT(conn.sendPing("sync_between"));

            std::string pong;
            uint8_t op = 0;
            TEST_ASSERT(conn.readMessage(&pong, &op));
            TEST_ASSERT_EQ(op, uint8_t{0xA});
            TEST_ASSERT_EQ(pong, "sync_between");

            {
                std::lock_guard<std::mutex> lock(srv_mu);
                mid_frag_ready = true;
                srv_cv.notify_all();
            }

            std::string end_msg;
            TEST_ASSERT(conn.readMessage(&end_msg));
            TEST_ASSERT(end_msg.find("Tracing.end") != std::string::npos);

            TEST_ASSERT(conn.sendFrame(0x0, true, part2));
            int end_id = extractJsonId(end_msg);
            conn.sendText("{\"id\":" + std::to_string(end_id) + ",\"result\":{}}");
            conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
        });
        server.start();

        CaptureManager mgr;
        const std::string trace_path = dir.child("luker-trace-frag1.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        {
            std::unique_lock<std::mutex> lock(srv_mu);
            TEST_ASSERT(srv_cv.wait_for(lock, std::chrono::seconds(2), [&]() { return mid_frag_ready; }));
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(30));

        std::string finalized = mgr.finalizeTrace();
        TEST_ASSERT_EQ(finalized, trace_path);
        TEST_ASSERT(!mgr.isTraceRecording());
        TEST_ASSERT_EQ(
            readFileText(trace_path),
            R"({"traceEvents":[{"name":"frag_between","ph":"X","ts":12,"dur":3}]})"
            "\n");
    }

    // 10b: finalizeTrace() wakes reader after partial frame payload has already been read.
    {
        FakeDevToolsServer server(dir.child("frag2.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");

        std::mutex srv_mu;
        std::condition_variable srv_cv;
        bool partial_sent = false;

        server.setWsHandler([&](const std::string&, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            TEST_ASSERT(conn.readMessage(&msg));
            int id = extractJsonId(msg);
            conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");

            const std::string full_ev =
                R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"partial_frame","ph":"X","ts":44,"dur":5}]}})";
            std::vector<uint8_t> frame = conn.buildFrame(0x1, true, full_ev);
            const size_t split = 12;  // Includes frame header + initial bytes of payload.
            TEST_ASSERT(frame.size() > split);
            TEST_ASSERT(conn.sendFrameRawBytes(frame.data(), split));

            {
                std::lock_guard<std::mutex> lock(srv_mu);
                partial_sent = true;
                srv_cv.notify_all();
            }

            std::string end_msg;
            TEST_ASSERT(conn.readMessage(&end_msg));
            TEST_ASSERT(end_msg.find("Tracing.end") != std::string::npos);

            TEST_ASSERT(conn.sendFrameRawBytes(frame.data() + split, frame.size() - split));
            int end_id = extractJsonId(end_msg);
            conn.sendText("{\"id\":" + std::to_string(end_id) + ",\"result\":{}}");
            conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
        });
        server.start();

        CaptureManager mgr;
        const std::string trace_path = dir.child("luker-trace-frag2.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        {
            std::unique_lock<std::mutex> lock(srv_mu);
            TEST_ASSERT(srv_cv.wait_for(lock, std::chrono::seconds(2), [&]() { return partial_sent; }));
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(30));

        std::string finalized = mgr.finalizeTrace();
        TEST_ASSERT_EQ(finalized, trace_path);
        TEST_ASSERT(!mgr.isTraceRecording());
        TEST_ASSERT_EQ(
            readFileText(trace_path),
            R"({"traceEvents":[{"name":"partial_frame","ph":"X","ts":44,"dur":5}]})"
            "\n");
    }

    std::cout << "PASS: testFinalizeWakeMidFragmentedFrameAndPartialRead\n";
}

// ── Test 11 (Regression for Finding 2): Existing read-only ancestor & ENOTDIR handling ──
void testEnsureParentDirWithReadOnlyAncestor() {
    TempDir dir;
    const std::string ro_parent = dir.child("ro_parent");
    const std::string writable_child = ro_parent + "/writable_child";
    TEST_ASSERT(::mkdir(ro_parent.c_str(), 0755) == 0);
    TEST_ASSERT(::mkdir(writable_child.c_str(), 0755) == 0);
    TEST_ASSERT(::chmod(ro_parent.c_str(), 0555) == 0);

    FakeDevToolsServer server(dir.child("devtools.sock"));
    server.setListJson(
        R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
    server.setWsHandler([](const std::string&, FakeDevToolsServer::WsConn& conn) {
        std::string m1, m2;
        if (!conn.readMessage(&m1) || !conn.readMessage(&m2)) {
            return;
        }
        conn.sendText(R"({"method":"HeapProfiler.addHeapSnapshotChunk","params":{"chunk":"{\"ro\":1}"}})");
        conn.sendText(R"({"id":2,"result":{}})");
    });
    server.start();

    CaptureManager mgr;
    std::string err;
    const std::string ok_path = writable_child + "/cdp/luker-heap-ro.heapsnapshot";
    TEST_ASSERT(mgr.captureHeapSnapshot(server.spec(), "http://127.0.0.1:8000", ok_path, &err));
    TEST_ASSERT(err.empty());
    TEST_ASSERT_EQ(readFileText(ok_path), "{\"ro\":1}");

    // Existing non-directory ancestor component fails cleanly and releases heapInFlight.
    const std::string blocker_file = dir.child("not_a_dir");
    writeFileText(blocker_file, "x");
    const std::string bad_path = blocker_file + "/cdp/luker-heap-bad.heapsnapshot";
    TEST_ASSERT(!mgr.captureHeapSnapshot(server.spec(), "http://127.0.0.1:8000", bad_path, &err));
    TEST_ASSERT(!err.empty());
    TEST_ASSERT(mgr.tryBeginHeapCapture());
    mgr.endHeapCapture();

    ::chmod(ro_parent.c_str(), 0755);
    std::cout << "PASS: testEnsureParentDirWithReadOnlyAncestor\n";
}

// ── Test 12 (Regression for Finding 3): Cooperative cancel during /json/list HTTP stall ──
void testCooperativeCancelDuringHttpListStall() {
    TempDir dir;
    FakeDevToolsServer server(dir.child("http_stall.sock"));

    std::mutex srv_mu;
    std::condition_variable srv_cv;
    bool list_stalled = false;
    bool server_saw_disconnect = false;

    server.setHttpHandler([&](const std::string& path, int client_fd) -> bool {
        if (path != "/json/list") {
            return false;
        }
        // Send headers + partial body, then wait for client shutdown/close.
        const std::string partial = "HTTP/1.1 200 OK\r\nContent-Length: 120\r\n\r\n[{\"id\":";
        TEST_ASSERT(FakeDevToolsServer::sendString(client_fd, partial));
        {
            std::lock_guard<std::mutex> lock(srv_mu);
            list_stalled = true;
            srv_cv.notify_all();
        }
        struct pollfd pfd;
        pfd.fd = client_fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int prc = ::poll(&pfd, 1, 2000);
        if (prc > 0) {
            char sink[64];
            ssize_t r = ::recv(client_fd, sink, sizeof(sink), 0);
            if (r <= 0) {
                std::lock_guard<std::mutex> lock(srv_mu);
                server_saw_disconnect = true;
                srv_cv.notify_all();
            }
        }
        return true;
    });
    server.start();

    CaptureManager mgr;
    const std::string trace_path = dir.child("luker-trace-list-stall.json");
    auto attempt = mgr.claimTraceStart();
    TEST_ASSERT(attempt != nullptr);

    bool ok = false;
    bool cancelled = false;
    std::string start_err;
    std::thread start_thread([&]() {
        ok = mgr.runTraceStart(attempt, server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &start_err);
    });

    {
        std::unique_lock<std::mutex> lock(srv_mu);
        TEST_ASSERT(srv_cv.wait_for(lock, std::chrono::seconds(2), [&]() { return list_stalled; }));
    }
    TEST_ASSERT(mgr.isTraceRecording());

    std::string saved = "sentinel";
    std::string stop_err;
    TEST_ASSERT(mgr.stopTrace(&saved, &stop_err));
    TEST_ASSERT(saved.empty());
    TEST_ASSERT(stop_err.empty());
    TEST_ASSERT(!mgr.isTraceRecording());

    start_thread.join();
    TEST_ASSERT(ok);
    TEST_ASSERT(cancelled);
    TEST_ASSERT(start_err.empty());
    TEST_ASSERT(!fileExists(trace_path));

    {
        std::unique_lock<std::mutex> lock(srv_mu);
        TEST_ASSERT(srv_cv.wait_for(lock, std::chrono::seconds(2), [&]() { return server_saw_disconnect; }));
    }

    std::cout << "PASS: testCooperativeCancelDuringHttpListStall\n";
}

class ScopedFileSizeLimit {
public:
    explicit ScopedFileSizeLimit(rlim_t soft_limit) {
        TEST_ASSERT(::getrlimit(RLIMIT_FSIZE, &prev_limit_) == 0);
        prev_sigxfsz_ = ::signal(SIGXFSZ, SIG_IGN);
        struct rlimit next = prev_limit_;
        if (next.rlim_max == RLIM_INFINITY || soft_limit < next.rlim_max) {
            next.rlim_cur = soft_limit;
        } else {
            next.rlim_cur = next.rlim_max;
        }
        TEST_ASSERT(::setrlimit(RLIMIT_FSIZE, &next) == 0);
    }

    ~ScopedFileSizeLimit() {
        (void)::setrlimit(RLIMIT_FSIZE, &prev_limit_);
        if (prev_sigxfsz_ != SIG_ERR) {
            (void)::signal(SIGXFSZ, prev_sigxfsz_);
        }
    }

private:
    struct rlimit prev_limit_{};
    void (*prev_sigxfsz_)(int) = SIG_DFL;
};

// ── Test 13: Mid-trace disk write failure discards partial/malformed JSON file ──
void testDiskWriteFailureDiscardsMalformedTrace() {
    TempDir dir;

    const std::string big_pad(70 * 1024, 'x');
    const std::string big_event_msg =
        std::string(R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"big","ph":"I","ts":2,"args":{"pad":")") +
        big_pad + R"("}}]}})";

    // 13a: Write fails mid-event during unexpected path -> unlinks partial file and notifies "".
    {
        FakeDevToolsServer server(dir.child("disk_fail_unexp.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
        server.setWsHandler([&](const std::string&, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            if (!conn.readMessage(&msg)) {
                return;
            }
            int id = extractJsonId(msg);
            conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
            conn.sendText(
                R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"first","ph":"X","ts":1,"dur":2}]}})");
            conn.sendText(big_event_msg);
            conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
        });
        server.start();

        ScopedFileSizeLimit fsize_limit(1024);

        CaptureManager mgr;
        std::mutex mu;
        std::condition_variable cv;
        std::string cb_path = "sentinel";
        bool cb_called = false;
        mgr.setOnUnexpectedFinalize([&](const std::string& path) {
            std::lock_guard<std::mutex> lock(mu);
            cb_path = path;
            cb_called = true;
            cv.notify_all();
        });

        const std::string trace_path = dir.child("luker-trace-disk-fail-unexp.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        {
            std::unique_lock<std::mutex> lock(mu);
            TEST_ASSERT(cv.wait_for(lock, std::chrono::seconds(2), [&]() { return cb_called; }));
        }
        TEST_ASSERT(cb_path.empty());
        TEST_ASSERT(!fileExists(trace_path));
        TEST_ASSERT(!mgr.isTraceRecording());
    }

    // 13b: Write fails on trailing event during stopTrace() -> returns false and unlinks partial file.
    {
        FakeDevToolsServer server(dir.child("disk_fail_stop.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
        server.setWsHandler([&](const std::string&, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            while (conn.readMessage(&msg)) {
                int id = extractJsonId(msg);
                if (msg.find("Tracing.start") != std::string::npos) {
                    conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                    conn.sendText(
                        R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"first","ph":"X","ts":1,"dur":2}]}})");
                } else if (msg.find("Tracing.end") != std::string::npos) {
                    conn.sendText(big_event_msg);
                    conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
                    conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
                    break;
                }
            }
        });
        server.start();

        ScopedFileSizeLimit fsize_limit(1024);

        CaptureManager mgr;
        const std::string trace_path = dir.child("luker-trace-disk-fail-stop.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        std::string saved = "sentinel";
        std::string stop_err;
        TEST_ASSERT(!mgr.stopTrace(&saved, &stop_err));
        TEST_ASSERT(saved.empty());
        TEST_ASSERT(!stop_err.empty());
        TEST_ASSERT(!fileExists(trace_path));
        TEST_ASSERT(!mgr.isTraceRecording());
    }

    // 13c: Separator "," write triggers buffer flush failure at 64 KiB boundary -> discards file.
    {
        const std::string ev1 =
            std::string(R"({"name":"a","args":{"p":")") + std::string(60000 - 28, 'a') + R"("}})";
        const std::string ev2 =
            std::string(R"({"name":"b","args":{"p":")") + std::string(5535 - 28, 'b') + R"("}})";
        TEST_ASSERT_EQ(ev1.size(), size_t{60000});
        TEST_ASSERT_EQ(ev2.size(), size_t{5535});

        FakeDevToolsServer server(dir.child("disk_fail_comma.sock"));
        server.setListJson(
            R"([{"id":"p1","type":"page","url":"http://127.0.0.1:8000/","webSocketDebuggerUrl":"ws://x/devtools/page/1"}])");
        server.setWsHandler([&](const std::string&, FakeDevToolsServer::WsConn& conn) {
            std::string msg;
            if (!conn.readMessage(&msg)) {
                return;
            }
            int id = extractJsonId(msg);
            conn.sendText("{\"id\":" + std::to_string(id) + ",\"result\":{}}");
            conn.sendText(std::string(R"({"method":"Tracing.dataCollected","params":{"value":[)") + ev1 + "]}}");
            conn.sendText(std::string(R"({"method":"Tracing.dataCollected","params":{"value":[)") + ev2 + "]}}");
            conn.sendText(
                R"({"method":"Tracing.dataCollected","params":{"value":[{"name":"c","ph":"I","ts":3}]}})");
            conn.sendText(R"({"method":"Tracing.tracingComplete","params":{}})");
        });
        server.start();

        ScopedFileSizeLimit fsize_limit(1024);

        CaptureManager mgr;
        std::mutex mu;
        std::condition_variable cv;
        std::string cb_path = "sentinel";
        bool cb_called = false;
        mgr.setOnUnexpectedFinalize([&](const std::string& path) {
            std::lock_guard<std::mutex> lock(mu);
            cb_path = path;
            cb_called = true;
            cv.notify_all();
        });

        const std::string trace_path = dir.child("luker-trace-disk-fail-comma.json");
        bool cancelled = false;
        std::string err;
        TEST_ASSERT(mgr.startTrace(server.spec(), "http://127.0.0.1:8000", trace_path, &cancelled, &err));

        {
            std::unique_lock<std::mutex> lock(mu);
            TEST_ASSERT(cv.wait_for(lock, std::chrono::seconds(2), [&]() { return cb_called; }));
        }
        TEST_ASSERT(cb_path.empty());
        TEST_ASSERT(!fileExists(trace_path));
        TEST_ASSERT(!mgr.isTraceRecording());
    }

    std::cout << "PASS: testDiskWriteFailureDiscardsMalformedTrace\n";
}

}  // namespace

int main() {
    testOriginAndTargetSelection();
    testExtractDataCollectedEventsSlice();
    testHeapSnapshotStreamingAndFailureCleanup();
    testBrowserTraceAndPruning();
    testPageTargetFallback();
    testConcurrentFinalizeJoinOnTargetCrashed();
    testCooperativeStartCancelAndTokenIsolation();
    testUnexpectedEof();
    testFinalizeTimeoutAndDestructorSafety();
    testFinalizeWakeMidFragmentedFrameAndPartialRead();
    testEnsureParentDirWithReadOnlyAncestor();
    testCooperativeCancelDuringHttpListStall();
    testDiskWriteFailureDiscardsMalformedTrace();
    std::cout << "ALL TESTS PASSED\n";
    return 0;
}
