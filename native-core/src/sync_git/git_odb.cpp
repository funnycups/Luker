#include "git_odb.hpp"
#include "hash_zlib.hpp"
#include "luker_native/platform_fs.hpp"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <queue>
#include <unordered_map>
#include <unordered_set>

namespace fs = std::filesystem;

namespace luker::native::sync_git {

namespace {

constexpr uint32_t kPackMagic = 0x5041434bu;  // "PACK"
constexpr uint32_t kIdxMagic = 0xff744f63u;   // "\377tOc"

[[noreturn]] void throw_invalid_pack(const std::string& msg = "Invalid Git pack or index") {
    throw SyncGitError("S3_PACK_INVALID", msg);
}

inline uint32_t read_be32(std::span<const uint8_t> buf, size_t pos) noexcept {
    return (static_cast<uint32_t>(buf[pos]) << 24)
        | (static_cast<uint32_t>(buf[pos + 1]) << 16)
        | (static_cast<uint32_t>(buf[pos + 2]) << 8)
        | static_cast<uint32_t>(buf[pos + 3]);
}

inline uint64_t read_be64(std::span<const uint8_t> buf, size_t pos) noexcept {
    uint64_t v = 0;
    for (size_t i = 0; i < 8; ++i) {
        v = (v << 8) | static_cast<uint64_t>(buf[pos + i]);
    }
    return v;
}

inline void append_be32(std::vector<uint8_t>& out, uint32_t v) {
    out.push_back(static_cast<uint8_t>((v >> 24) & 0xffu));
    out.push_back(static_cast<uint8_t>((v >> 16) & 0xffu));
    out.push_back(static_cast<uint8_t>((v >> 8) & 0xffu));
    out.push_back(static_cast<uint8_t>(v & 0xffu));
}

const char* pack_kind_to_type(uint8_t kind) noexcept {
    switch (kind) {
        case 1: return "commit";
        case 2: return "tree";
        case 3: return "blob";
        case 4: return "tag";
        default: return nullptr;
    }
}

uint8_t type_to_pack_kind(std::string_view type) {
    if (type == "commit") return 1;
    if (type == "tree") return 2;
    if (type == "blob") return 3;
    if (type == "tag") return 4;
    throw SyncGitError("GIT_INVALID_OBJECT", "Unsupported git object type: " + std::string(type));
}

bool is_valid_object_type(std::string_view type) noexcept {
    return type == "commit" || type == "tree" || type == "blob" || type == "tag";
}

std::vector<uint8_t> read_file_bytes_raw(const std::string& file_path, bool* not_found = nullptr) {
    if (not_found != nullptr) *not_found = false;
    std::FILE* fp = platform::fopen_utf8(file_path, "rb");
    if (fp == nullptr) {
        const int err = errno;
        if (err == ENOENT && not_found != nullptr) {
            *not_found = true;
            return {};
        }
        throw SyncGitError(err == ENOENT ? "ENOENT" : "EIO",
                           "Failed to open file " + file_path + ": " + std::strerror(err));
    }

    std::vector<uint8_t> out;
    const int64_t fsz = platform::file_size_of_fp(fp);
    if (fsz > 0) {
        out.reserve(static_cast<size_t>(fsz));
    }
    std::array<uint8_t, 65536> buf{};
    while (true) {
        const size_t n = std::fread(buf.data(), 1, buf.size(), fp);
        if (n > 0) {
            out.insert(out.end(), buf.begin(), buf.begin() + static_cast<std::ptrdiff_t>(n));
        }
        if (n < buf.size()) {
            if (std::ferror(fp)) {
                const int err = errno;
                std::fclose(fp);
                throw SyncGitError("EIO", "Failed reading file " + file_path + ": " + std::strerror(err));
            }
            break;
        }
    }
    std::fclose(fp);
    return out;
}

bool parse_canonical_decimal(std::string_view text, uint64_t* out) noexcept {
    if (text.empty()) return false;
    if (text.size() > 1 && text[0] == '0') return false;
    uint64_t val = 0;
    for (char ch : text) {
        if (ch < '0' || ch > '9') return false;
        const uint64_t digit = static_cast<uint64_t>(ch - '0');
        if (val > (std::numeric_limits<uint64_t>::max() - digit) / 10u) return false;
        val = val * 10u + digit;
    }
    *out = val;
    return true;
}

std::string trim_ascii(std::string_view s) {
    size_t start = 0;
    while (start < s.size() && (s[start] == ' ' || s[start] == '\t' || s[start] == '\r' || s[start] == '\n')) {
        ++start;
    }
    size_t end = s.size();
    while (end > start && (s[end - 1] == ' ' || s[end - 1] == '\t' || s[end - 1] == '\r' || s[end - 1] == '\n')) {
        --end;
    }
    return std::string(s.substr(start, end - start));
}

// Fast lookup of an OID inside a v2 .idx buffer (supports 64-bit large offset table).
std::optional<uint64_t> lookup_oid_in_idx_v2(std::span<const uint8_t> idx, const std::array<uint8_t, 20>& oid_bytes) {
    if (idx.size() < 1072) return std::nullopt;
    if (read_be32(idx, 0) != kIdxMagic || read_be32(idx, 4) != 2u) return std::nullopt;
    const uint32_t total = read_be32(idx, 8 + 255 * 4);
    const size_t oid_start = 1032;
    const size_t crc_start = oid_start + static_cast<size_t>(total) * 20;
    const size_t off_start = crc_start + static_cast<size_t>(total) * 4;
    if (off_start + static_cast<size_t>(total) * 4 + 40 > idx.size()) return std::nullopt;

    const uint8_t first = oid_bytes[0];
    uint32_t lo = (first == 0) ? 0 : read_be32(idx, 8 + static_cast<size_t>(first - 1) * 4);
    uint32_t hi = read_be32(idx, 8 + static_cast<size_t>(first) * 4);
    if (hi > total || lo > hi) return std::nullopt;

    while (lo < hi) {
        const uint32_t mid = lo + (hi - lo) / 2;
        const int cmp = std::memcmp(idx.data() + oid_start + static_cast<size_t>(mid) * 20, oid_bytes.data(), 20);
        if (cmp == 0) {
            const uint32_t off32 = read_be32(idx, off_start + static_cast<size_t>(mid) * 4);
            if ((off32 & 0x80000000u) == 0) {
                return static_cast<uint64_t>(off32);
            }
            const size_t large_idx = static_cast<size_t>(off32 & 0x7fffffffu);
            const size_t large_start = off_start + static_cast<size_t>(total) * 4;
            const size_t large_pos = large_start + large_idx * 8;
            if (large_pos + 8 + 40 > idx.size()) {
                throw_invalid_pack("Truncated 64-bit large offset table in IDX");
            }
            return read_be64(idx, large_pos);
        }
        if (cmp < 0) lo = mid + 1;
        else hi = mid;
    }
    return std::nullopt;
}

GitObject read_pack_object_at_offset_impl(
    std::span<const uint8_t> pack,
    uint64_t offset,
    const ExternalObjectReader& read_external,
    std::unordered_set<uint64_t>& visited_offsets
) {
    if (pack.size() < 32 || offset < 12 || offset >= pack.size() - 20) {
        throw_invalid_pack();
    }
    if (!visited_offsets.insert(offset).second) {
        throw_invalid_pack("Cycle detected in OFS_DELTA chain");
    }

    const size_t limit = pack.size() - 20;
    size_t p = static_cast<size_t>(offset);
    auto read_byte = [&]() -> uint8_t {
        if (p >= limit) throw_invalid_pack();
        return pack[p++];
    };

    uint8_t b = read_byte();
    const uint8_t kind = static_cast<uint8_t>((b >> 4) & 7u);
    uint64_t expected_len = static_cast<uint64_t>(b & 15u);
    unsigned shift = 4;
    while ((b & 128u) != 0) {
        if (shift >= 64) throw_invalid_pack();
        b = read_byte();
        const uint64_t part = static_cast<uint64_t>(b & 127u);
        if (part > (std::numeric_limits<uint64_t>::max() >> shift)) throw_invalid_pack();
        const uint64_t term = part << shift;
        if (expected_len > std::numeric_limits<uint64_t>::max() - term) throw_invalid_pack();
        expected_len += term;
        shift += 7;
    }

    uint64_t ofs_base_offset = 0;
    std::string ref_base_oid;
    if (kind == 6) {
        b = read_byte();
        uint64_t distance = static_cast<uint64_t>(b & 127u);
        while ((b & 128u) != 0) {
            b = read_byte();
            if (distance >= (std::numeric_limits<uint64_t>::max() / 128u) - 1u) throw_invalid_pack();
            distance = (distance + 1u) * 128u + static_cast<uint64_t>(b & 127u);
        }
        if (distance == 0 || distance > offset || (offset - distance) < 12) {
            throw_invalid_pack();
        }
        ofs_base_offset = offset - distance;
    } else if (kind == 7) {
        if (p + 20 > limit) throw_invalid_pack();
        ref_base_oid = bytes_to_hex(pack.subspan(p, 20));
        p += 20;
    } else if (pack_kind_to_type(kind) == nullptr) {
        throw_invalid_pack();
    }

    size_t consumed = 0;
    std::vector<uint8_t> inflated;
    try {
        inflated = zlib_inflate_exact(pack.subspan(p, limit - p), &consumed);
    } catch (const SyncGitError&) {
        throw_invalid_pack();
    }
    if (consumed == 0 || p + consumed > limit || inflated.size() != expected_len) {
        throw_invalid_pack();
    }

    if (const char* direct_type = pack_kind_to_type(kind)) {
        return GitObject{direct_type, std::move(inflated)};
    }

    GitObject base;
    if (kind == 6) {
        base = read_pack_object_at_offset_impl(pack, ofs_base_offset, read_external, visited_offsets);
    } else {
        if (!read_external) throw_invalid_pack();
        auto maybe_base = read_external(ref_base_oid);
        if (!maybe_base.has_value()) throw_invalid_pack();
        if (!is_valid_object_type(maybe_base->type)
            || git_object_oid_hex(maybe_base->type, maybe_base->body) != ref_base_oid) {
            throw_invalid_pack();
        }
        base = std::move(*maybe_base);
    }

    return GitObject{std::move(base.type), apply_git_delta(base.body, inflated)};
}

// Helper for reading objects inside a gitdir with in-memory pack index caching.
struct PackPair {
    std::string idx_path;
    std::string pack_path;
    std::vector<uint8_t> idx_bytes;
    std::optional<std::vector<uint8_t>> pack_bytes;
};

class ScopedOdbCache {
public:
    explicit ScopedOdbCache(const std::string& git_dir) : git_dir_(git_dir) {}

    std::optional<GitObject> read_object(std::string_view oid) {
        if (!is_valid_oid_hex(oid)) return std::nullopt;
        if (auto loose = read_loose_object(git_dir_, oid); loose.has_value()) {
            return loose;
        }
        if (auto packed = read_packed(oid); packed.has_value()) {
            return packed;
        }
        // Git defines 4b825dc642cb6eb9a060e54bf8d69288fbee4904 (SHA-1 of
        // "tree 0\0") as the canonical empty tree even when not materialized
        // on disk as a loose or packed object.
        if (oid == "4b825dc642cb6eb9a060e54bf8d69288fbee4904") {
            return GitObject{"tree", {}};
        }
        return std::nullopt;
    }

    std::optional<GitObject> read_packed(std::string_view oid) {
        std::array<uint8_t, 20> oid_bytes{};
        if (!hex_to_bytes_20(oid, &oid_bytes)) return std::nullopt;
        ensure_packs_loaded();
        for (auto& pair : packs_) {
            const auto maybe_offset = lookup_oid_in_idx_v2(pair.idx_bytes, oid_bytes);
            if (!maybe_offset.has_value()) continue;
            if (!pair.pack_bytes.has_value()) {
                pair.pack_bytes = read_file_bytes_raw(pair.pack_path);
            }
            ExternalObjectReader ext = [this](const std::string& base_oid) -> std::optional<GitObject> {
                return this->read_object(base_oid);
            };
            std::unordered_set<uint64_t> visited;
            GitObject obj = read_pack_object_at_offset_impl(*pair.pack_bytes, *maybe_offset, ext, visited);
            if (git_object_oid_hex(obj.type, obj.body) != oid) {
                throw SyncGitError("GIT_CORRUPT_OBJECT", "Packed object OID mismatch for " + std::string(oid));
            }
            return obj;
        }
        return std::nullopt;
    }

private:
    void ensure_packs_loaded() {
        if (packs_loaded_) return;
        packs_loaded_ = true;
        const fs::path pack_dir = platform::utf8_to_fs_path(git_dir_) / "objects" / "pack";
        std::error_code ec;
        if (!fs::exists(pack_dir, ec) || !fs::is_directory(pack_dir, ec)) return;
        std::vector<std::string> idx_files;
        for (const auto& entry : fs::directory_iterator(pack_dir, ec)) {
            if (ec) break;
            if (entry.path().extension() == ".idx") {
                idx_files.push_back(platform::fs_path_to_utf8(entry.path()));
            }
        }
        std::sort(idx_files.begin(), idx_files.end());
        for (const auto& idx_path : idx_files) {
            std::string pack_path = idx_path.substr(0, idx_path.size() - 4) + ".pack";
            if (!fs::exists(platform::utf8_to_fs_path(pack_path), ec)) continue;
            bool nf = false;
            auto idx_bytes = read_file_bytes_raw(idx_path, &nf);
            if (nf || idx_bytes.size() < 1072) continue;
            packs_.push_back(PackPair{idx_path, std::move(pack_path), std::move(idx_bytes), std::nullopt});
        }
    }

    std::string git_dir_;
    bool packs_loaded_ = false;
    std::vector<PackPair> packs_;
};

std::optional<std::string> resolve_ref_in_git_dir(const std::string& git_dir, const std::string& ref_name, int depth = 0) {
    if (depth > 16) return std::nullopt;
    if (is_valid_oid_hex(ref_name)) return ref_name;

    // Loose ref file
    const fs::path loose = platform::utf8_to_fs_path(git_dir) / platform::utf8_to_fs_path(ref_name);
    std::error_code ec;
    if (fs::is_regular_file(loose, ec)) {
        std::ifstream in(loose);
        std::string line;
        if (std::getline(in, line)) {
            const std::string trimmed = trim_ascii(line);
            if (trimmed.rfind("ref:", 0) == 0) {
                return resolve_ref_in_git_dir(git_dir, trim_ascii(trimmed.substr(4)), depth + 1);
            }
            if (is_valid_oid_hex(trimmed)) return trimmed;
        }
    }

    // packed-refs
    const fs::path packed = platform::utf8_to_fs_path(git_dir) / "packed-refs";
    if (fs::is_regular_file(packed, ec)) {
        std::ifstream in(packed);
        std::string line;
        while (std::getline(in, line)) {
            if (line.empty() || line[0] == '#' || line[0] == '^') continue;
            const size_t sp = line.find(' ');
            if (sp == std::string::npos || sp != 40) continue;
            const std::string oid = line.substr(0, 40);
            const std::string ref = trim_ascii(line.substr(sp + 1));
            if (ref == ref_name && is_valid_oid_hex(oid)) {
                return oid;
            }
        }
    }
    return std::nullopt;
}

}  // namespace

// ---------------------------------------------------------------------------
// Public API implementations
// ---------------------------------------------------------------------------

GitObject parse_loose_object_bytes(std::span<const uint8_t> compressed, std::string_view expected_oid) {
    if (!is_valid_oid_hex(expected_oid)) {
        throw_invalid_pack("Invalid loose object OID");
    }
    size_t consumed = 0;
    std::vector<uint8_t> inflated;
    try {
        inflated = zlib_inflate_exact(compressed, &consumed);
    } catch (const SyncGitError&) {
        throw_invalid_pack("Corrupt zlib stream in loose object");
    }
    if (consumed != compressed.size()) {
        throw_invalid_pack("Trailing bytes after loose object zlib stream");
    }

    const auto nul_it = std::find(inflated.begin(), inflated.end(), uint8_t{0});
    if (nul_it == inflated.end()) {
        throw_invalid_pack("Missing NUL terminator in loose object header");
    }
    const size_t nul = static_cast<size_t>(nul_it - inflated.begin());

    // Reject any high-bit or non-ASCII characters in the header.
    for (size_t i = 0; i < nul; ++i) {
        if (inflated[i] >= 0x80u) {
            throw_invalid_pack("High-bit byte in loose object header");
        }
    }

    const std::string_view header(reinterpret_cast<const char*>(inflated.data()), nul);
    const size_t space = header.find(' ');
    if (space == std::string_view::npos || header.find(' ', space + 1) != std::string_view::npos) {
        throw_invalid_pack("Malformed loose object header");
    }
    const std::string_view type = header.substr(0, space);
    const std::string_view size_str = header.substr(space + 1);
    uint64_t declared_size = 0;
    if (!is_valid_object_type(type) || !parse_canonical_decimal(size_str, &declared_size)) {
        throw_invalid_pack("Invalid type or size in loose object header");
    }

    std::vector<uint8_t> body(inflated.begin() + static_cast<std::ptrdiff_t>(nul + 1), inflated.end());
    if (body.size() != declared_size) {
        throw_invalid_pack("Loose object size mismatch");
    }
    if (git_object_oid_hex(type, body) != expected_oid) {
        throw_invalid_pack("Loose object OID mismatch");
    }
    return GitObject{std::string(type), std::move(body)};
}

std::optional<GitObject> read_loose_object(const std::string& git_dir, std::string_view oid) {
    if (!is_valid_oid_hex(oid)) {
        throw_invalid_pack("Invalid git object OID");
    }
    const std::string file_path = platform::fs_path_to_utf8(
        platform::utf8_to_fs_path(git_dir) / "objects" / std::string(oid.substr(0, 2)) / std::string(oid.substr(2)));
    bool not_found = false;
    const auto compressed = read_file_bytes_raw(file_path, &not_found);
    if (not_found) {
        return std::nullopt;
    }
    return parse_loose_object_bytes(compressed, oid);
}

std::optional<GitObject> read_pack_object(const std::string& git_dir, std::string_view oid) {
    ScopedOdbCache cache(git_dir);
    return cache.read_packed(oid);
}

std::optional<GitObject> read_git_object(const std::string& git_dir, std::string_view oid) {
    ScopedOdbCache cache(git_dir);
    return cache.read_object(oid);
}

std::vector<uint8_t> apply_git_delta(std::span<const uint8_t> base, std::span<const uint8_t> delta) {
    size_t p = 0;
    auto read_byte = [&]() -> uint8_t {
        if (p >= delta.size()) throw_invalid_pack();
        return delta[p++];
    };
    auto read_size = [&]() -> uint64_t {
        uint64_t value = 0;
        unsigned shift = 0;
        uint8_t b = 0;
        do {
            if (shift >= 64) throw_invalid_pack();
            b = read_byte();
            const uint64_t part = static_cast<uint64_t>(b & 127u);
            if (part > (std::numeric_limits<uint64_t>::max() >> shift)) throw_invalid_pack();
            const uint64_t term = part << shift;
            if (value > std::numeric_limits<uint64_t>::max() - term) throw_invalid_pack();
            value += term;
            shift += 7;
        } while ((b & 128u) != 0);
        return value;
    };

    const uint64_t base_len = read_size();
    if (base_len != base.size()) throw_invalid_pack();
    const uint64_t target_len = read_size();
    if (target_len > static_cast<uint64_t>(std::numeric_limits<size_t>::max())) throw_invalid_pack();

    std::vector<uint8_t> out;
    out.reserve(static_cast<size_t>(target_len));

    while (p < delta.size()) {
        const uint8_t op = read_byte();
        if ((op & 128u) != 0) {
            uint64_t offset = 0;
            uint64_t count = 0;
            for (unsigned i = 0; i < 4; ++i) {
                if ((op & (1u << i)) != 0) offset |= static_cast<uint64_t>(read_byte()) << (8u * i);
            }
            for (unsigned i = 0; i < 3; ++i) {
                if ((op & (16u << i)) != 0) count |= static_cast<uint64_t>(read_byte()) << (8u * i);
            }
            // Git delta copy length zero encodes 64 KiB, not an empty copy.
            if (count == 0) count = 0x10000u;
            if (offset > base.size() || count > base.size() - offset) throw_invalid_pack();
            if (count > target_len - out.size()) throw_invalid_pack();
            out.insert(
                out.end(),
                base.begin() + static_cast<std::ptrdiff_t>(offset),
                base.begin() + static_cast<std::ptrdiff_t>(offset + count)
            );
        } else {
            if (op == 0 || p + op > delta.size()) throw_invalid_pack();
            if (static_cast<uint64_t>(op) > target_len - out.size()) throw_invalid_pack();
            out.insert(
                out.end(),
                delta.begin() + static_cast<std::ptrdiff_t>(p),
                delta.begin() + static_cast<std::ptrdiff_t>(p + op)
            );
            p += op;
        }
    }

    if (out.size() != target_len) throw_invalid_pack();
    return out;
}

PackInspection inspect_pack_buffer(
    std::span<const uint8_t> pack,
    bool include_bodies,
    const ExternalObjectReader& read_external
) {
    if (pack.size() < 32 || read_be32(pack, 0) != kPackMagic || read_be32(pack, 4) != 2u) {
        throw_invalid_pack();
    }
    const size_t limit = pack.size() - 20;
    const auto checksum = sha1_bytes(pack.subspan(0, limit));
    if (std::memcmp(checksum.data(), pack.data() + limit, 20) != 0) {
        throw_invalid_pack();
    }

    const uint32_t count = read_be32(pack, 8);
    struct RawEntry {
        uint64_t offset = 0;
        uint64_t end = 0;
        uint32_t crc = 0;
        uint8_t kind = 0;
        int64_t base_index = -1;
        std::string ref_base_oid;
        std::vector<uint8_t> data;
        std::string type;
        std::vector<uint8_t> body;
        std::string oid;
    };

    std::vector<RawEntry> entries;
    entries.reserve(count);
    std::unordered_map<uint64_t, size_t> boundaries;
    boundaries.reserve(count);

    struct ResolvedRef {
        std::string type;
        std::vector<uint8_t> body;
        bool owned = false;
        size_t entry_index = 0;
    };
    std::unordered_map<std::string, ResolvedRef> resolved;
    resolved.reserve(count);

    size_t p = 12;
    auto read_byte = [&]() -> uint8_t {
        if (p >= limit) throw_invalid_pack();
        return pack[p++];
    };

    for (uint32_t i = 0; i < count; ++i) {
        const uint64_t offset = static_cast<uint64_t>(p);
        uint8_t b = read_byte();
        const uint8_t kind = static_cast<uint8_t>((b >> 4) & 7u);
        uint64_t expected_len = static_cast<uint64_t>(b & 15u);
        unsigned shift = 4;
        while ((b & 128u) != 0) {
            if (shift >= 64) throw_invalid_pack();
            b = read_byte();
            const uint64_t part = static_cast<uint64_t>(b & 127u);
            if (part > (std::numeric_limits<uint64_t>::max() >> shift)) throw_invalid_pack();
            const uint64_t term = part << shift;
            if (expected_len > std::numeric_limits<uint64_t>::max() - term) throw_invalid_pack();
            expected_len += term;
            shift += 7;
        }

        int64_t base_idx = -1;
        std::string ref_base;
        if (kind == 6) {
            b = read_byte();
            uint64_t distance = static_cast<uint64_t>(b & 127u);
            while ((b & 128u) != 0) {
                b = read_byte();
                if (distance >= (std::numeric_limits<uint64_t>::max() / 128u) - 1u) throw_invalid_pack();
                distance = (distance + 1u) * 128u + static_cast<uint64_t>(b & 127u);
            }
            if (distance == 0 || distance > offset) throw_invalid_pack();
            const auto it = boundaries.find(offset - distance);
            if (it == boundaries.end()) throw_invalid_pack();
            base_idx = static_cast<int64_t>(it->second);
        } else if (kind == 7) {
            if (p + 20 > limit) throw_invalid_pack();
            ref_base = bytes_to_hex(pack.subspan(p, 20));
            p += 20;
        } else if (pack_kind_to_type(kind) == nullptr) {
            throw_invalid_pack();
        }

        size_t consumed = 0;
        std::vector<uint8_t> inflated;
        try {
            inflated = zlib_inflate_exact(pack.subspan(p, limit - p), &consumed);
        } catch (const SyncGitError&) {
            throw_invalid_pack();
        }
        if (consumed == 0 || p + consumed > limit || inflated.size() != expected_len) {
            throw_invalid_pack();
        }
        p += consumed;

        RawEntry entry;
        entry.offset = offset;
        entry.end = static_cast<uint64_t>(p);
        entry.crc = ieee_crc32(pack.subspan(static_cast<size_t>(offset), static_cast<size_t>(entry.end - offset)));
        entry.kind = kind;
        entry.base_index = base_idx;
        entry.ref_base_oid = std::move(ref_base);

        const size_t idx = entries.size();
        if (const char* direct_type = pack_kind_to_type(kind)) {
            entry.type = direct_type;
            entry.body = std::move(inflated);
            entry.oid = git_object_oid_hex(entry.type, entry.body);
            resolved.emplace(entry.oid, ResolvedRef{{}, {}, false, idx});
        } else {
            entry.data = std::move(inflated);
        }

        entries.push_back(std::move(entry));
        boundaries.emplace(offset, idx);
    }

    if (p != limit) throw_invalid_pack();

    std::vector<size_t> pending;
    for (size_t i = 0; i < entries.size(); ++i) {
        if (entries[i].oid.empty()) pending.push_back(i);
    }

    std::unordered_set<std::string> unavailable;
    while (!pending.empty()) {
        bool progress = false;
        std::vector<size_t> next_pending;
        next_pending.reserve(pending.size());

        for (size_t idx : pending) {
            RawEntry& entry = entries[idx];
            std::string base_type;
            std::span<const uint8_t> base_body;
            bool ready = false;

            if (entry.kind == 6) {
                const RawEntry& base = entries[static_cast<size_t>(entry.base_index)];
                if (!base.oid.empty()) {
                    base_type = base.type;
                    base_body = base.body;
                    ready = true;
                }
            } else {
                const auto it = resolved.find(entry.ref_base_oid);
                if (it != resolved.end()) {
                    if (it->second.owned) {
                        base_type = it->second.type;
                        base_body = it->second.body;
                    } else {
                        const RawEntry& base = entries[it->second.entry_index];
                        base_type = base.type;
                        base_body = base.body;
                    }
                    ready = true;
                }
            }

            if (!ready) {
                next_pending.push_back(idx);
                continue;
            }

            entry.type = std::move(base_type);
            entry.body = apply_git_delta(base_body, entry.data);
            entry.data.clear();
            entry.data.shrink_to_fit();
            entry.oid = git_object_oid_hex(entry.type, entry.body);
            resolved.emplace(entry.oid, ResolvedRef{{}, {}, false, idx});
            progress = true;
        }

        pending = std::move(next_pending);
        if (progress || pending.empty()) continue;

        if (!read_external) throw_invalid_pack();

        for (size_t idx : pending) {
            const RawEntry& entry = entries[idx];
            if (entry.kind != 7) continue;
            if (resolved.contains(entry.ref_base_oid) || unavailable.contains(entry.ref_base_oid)) continue;

            std::optional<GitObject> ext;
            try {
                ext = read_external(entry.ref_base_oid);
            } catch (const SyncGitError& err) {
                if (err.code == "UNSAFE_WORKDIR_PATH") throw;
                unavailable.insert(entry.ref_base_oid);
                continue;
            } catch (...) {
                unavailable.insert(entry.ref_base_oid);
                continue;
            }

            if (!ext.has_value()) {
                unavailable.insert(entry.ref_base_oid);
                continue;
            }
            if (!is_valid_object_type(ext->type)
                || git_object_oid_hex(ext->type, ext->body) != entry.ref_base_oid) {
                throw_invalid_pack();
            }
            resolved.emplace(entry.ref_base_oid, ResolvedRef{std::move(ext->type), std::move(ext->body), true, 0});
            progress = true;
        }

        if (!progress) throw_invalid_pack();
    }

    PackInspection result;
    result.checksum = bytes_to_hex(checksum);
    result.objects.reserve(entries.size());
    for (auto& entry : entries) {
        PackObjectEntry out_entry;
        out_entry.oid = std::move(entry.oid);
        out_entry.type = std::move(entry.type);
        if (include_bodies) {
            out_entry.body = std::move(entry.body);
        }
        out_entry.offset = entry.offset;
        out_entry.end = entry.end;
        out_entry.crc = entry.crc;
        result.objects.push_back(std::move(out_entry));
    }
    return result;
}

GitObject read_pack_object_at_offset(
    std::span<const uint8_t> pack,
    uint64_t offset,
    const ExternalObjectReader& read_external
) {
    std::unordered_set<uint64_t> visited;
    return read_pack_object_at_offset_impl(pack, offset, read_external, visited);
}

void validate_pack_index(
    std::span<const uint8_t> pack,
    std::span<const uint8_t> index,
    const PackInspection& inspection,
    bool pack_checksum_verified
) {
    if (index.size() < 1072 || read_be32(index, 0) != kIdxMagic || read_be32(index, 4) != 2u) {
        throw_invalid_pack();
    }
    if (pack.size() < 32) throw_invalid_pack();
    const uint32_t count = read_be32(index, 1028);
    if (count != read_be32(pack, 8) || count != inspection.objects.size()) {
        throw_invalid_pack();
    }

    const size_t oid_start = 1032;
    const size_t crc_start = oid_start + static_cast<size_t>(count) * 20;
    const size_t offset_start = crc_start + static_cast<size_t>(count) * 4;
    if (index.size() < offset_start + static_cast<size_t>(count) * 4 + 40) {
        throw_invalid_pack();
    }

    for (uint32_t i = 0; i < count; ++i) {
        if (read_be32(index, offset_start + static_cast<size_t>(i) * 4) >= 0x80000000u) {
            throw SyncGitError("S3_GIT_FORMAT_UNSUPPORTED",
                               "IDX 64-bit offset tables are unsupported by S3 pack validator");
        }
    }

    if (index.size() != offset_start + static_cast<size_t>(count) * 4 + 40) {
        throw_invalid_pack();
    }

    const auto idx_sha = sha1_bytes(index.subspan(0, index.size() - 20));
    if (std::memcmp(idx_sha.data(), index.data() + index.size() - 20, 20) != 0) {
        throw_invalid_pack();
    }

    const std::string idx_pack_checksum = bytes_to_hex(index.subspan(index.size() - 40, 20));
    if (idx_pack_checksum != inspection.checksum) throw_invalid_pack();

    if (!pack_checksum_verified) {
        const auto pack_sha = sha1_bytes(pack.subspan(0, pack.size() - 20));
        if (std::memcmp(pack_sha.data(), pack.data() + pack.size() - 20, 20) != 0) {
            throw_invalid_pack();
        }
    }
    if (bytes_to_hex(pack.subspan(pack.size() - 20, 20)) != inspection.checksum) {
        throw_invalid_pack();
    }

    std::unordered_map<uint64_t, const PackObjectEntry*> by_offset;
    by_offset.reserve(inspection.objects.size());
    for (const auto& obj : inspection.objects) {
        by_offset.emplace(obj.offset, &obj);
    }

    std::array<uint32_t, 256> distribution{};
    std::string previous;
    for (uint32_t i = 0; i < count; ++i) {
        const auto oid_span = index.subspan(oid_start + static_cast<size_t>(i) * 20, 20);
        const std::string oid = bytes_to_hex(oid_span);
        if (!previous.empty() && oid <= previous) throw_invalid_pack();
        previous = oid;
        distribution[oid_span[0]]++;

        const uint64_t offset = static_cast<uint64_t>(read_be32(index, offset_start + static_cast<size_t>(i) * 4));
        const auto it = by_offset.find(offset);
        if (it == by_offset.end()) throw_invalid_pack();
        const uint32_t expected_crc = read_be32(index, crc_start + static_cast<size_t>(i) * 4);
        if (it->second->oid != oid || it->second->crc != expected_crc) throw_invalid_pack();
        by_offset.erase(it);
    }

    uint32_t cumulative = 0;
    for (size_t i = 0; i < 256; ++i) {
        cumulative += distribution[i];
        if (read_be32(index, 8 + i * 4) != cumulative) throw_invalid_pack();
    }

    if (!by_offset.empty()) throw_invalid_pack();
}

std::vector<uint8_t> build_pack_index_v2(const PackInspection& inspection) {
    struct Row {
        std::array<uint8_t, 20> oid_bytes;
        uint32_t crc;
        uint64_t offset;
    };

    std::vector<Row> rows;
    rows.reserve(inspection.objects.size());
    for (const auto& obj : inspection.objects) {
        if (obj.offset >= 0x80000000ull) {
            throw SyncGitError("S3_GIT_FORMAT_UNSUPPORTED",
                               "Pack offset exceeds 31-bit IDX v2 table range");
        }
        std::array<uint8_t, 20> oid_bytes{};
        if (!hex_to_bytes_20(obj.oid, &oid_bytes)) throw_invalid_pack();
        rows.push_back(Row{oid_bytes, obj.crc, obj.offset});
    }

    std::sort(rows.begin(), rows.end(), [](const Row& a, const Row& b) {
        return std::memcmp(a.oid_bytes.data(), b.oid_bytes.data(), 20) < 0;
    });

    // Reject duplicate OIDs inside a single pack.
    for (size_t i = 1; i < rows.size(); ++i) {
        if (rows[i].oid_bytes == rows[i - 1].oid_bytes) {
            throw_invalid_pack("Duplicate object OID in pack");
        }
    }

    std::array<uint32_t, 256> fanout{};
    for (const auto& row : rows) {
        fanout[row.oid_bytes[0]]++;
    }
    uint32_t cumulative = 0;
    for (auto& bucket : fanout) {
        cumulative += bucket;
        bucket = cumulative;
    }

    const size_t count = rows.size();
    std::vector<uint8_t> out;
    out.reserve(8 + 1024 + count * 28 + 40);

    append_be32(out, kIdxMagic);
    append_be32(out, 2u);
    for (uint32_t v : fanout) append_be32(out, v);
    for (const auto& row : rows) {
        out.insert(out.end(), row.oid_bytes.begin(), row.oid_bytes.end());
    }
    for (const auto& row : rows) {
        append_be32(out, row.crc);
    }
    for (const auto& row : rows) {
        append_be32(out, static_cast<uint32_t>(row.offset));
    }

    std::array<uint8_t, 20> pack_sha{};
    if (!hex_to_bytes_20(inspection.checksum, &pack_sha)) throw_invalid_pack();
    out.insert(out.end(), pack_sha.begin(), pack_sha.end());

    const auto idx_sha = sha1_bytes(out);
    out.insert(out.end(), idx_sha.begin(), idx_sha.end());
    return out;
}

std::vector<ChildEntry> child_entries_of_wire_object(std::string_view type, std::span<const uint8_t> body) {
    std::vector<ChildEntry> children;
    if (type == "commit") {
        const std::string_view text(reinterpret_cast<const char*>(body.data()), body.size());
        const size_t header_end = text.find("\n\n");
        const std::string_view header = header_end == std::string_view::npos ? text : text.substr(0, header_end);
        size_t pos = 0;
        while (pos <= header.size()) {
            const size_t nl = header.find('\n', pos);
            const std::string_view line = (nl == std::string_view::npos)
                ? header.substr(pos)
                : header.substr(pos, nl - pos);
            if (line.rfind("tree ", 0) == 0) {
                children.push_back(ChildEntry{trim_ascii(line.substr(5)), "tree"});
            } else if (line.rfind("parent ", 0) == 0) {
                children.push_back(ChildEntry{trim_ascii(line.substr(7)), "commit"});
            }
            if (nl == std::string_view::npos) break;
            pos = nl + 1;
        }
        return children;
    }

    if (type == "tree") {
        size_t offset = 0;
        while (offset < body.size()) {
            size_t space = offset;
            while (space < body.size() && body[space] != 0x20u && body[space] != 0x00u) ++space;
            if (space == offset || space >= body.size() || body[space] != 0x20u) {
                throw SyncGitError("GIT_MALFORMED_TREE", "malformed tree object");
            }
            size_t nul = space + 1;
            while (nul < body.size() && body[nul] != 0x00u) ++nul;
            if (nul >= body.size() || nul + 21 > body.size()) {
                throw SyncGitError("GIT_MALFORMED_TREE", "malformed tree object");
            }
            const std::string_view mode(reinterpret_cast<const char*>(body.data() + offset), space - offset);
            const std::string oid = bytes_to_hex(body.subspan(nul + 1, 20));
            if (mode == "40000" || mode == "040000") {
                children.push_back(ChildEntry{oid, "tree"});
            } else if (mode != "160000") {
                children.push_back(ChildEntry{oid, "blob"});
            }
            offset = nul + 21;
        }
        return children;
    }

    return children;
}

ParsedCommit parse_commit_object(std::string_view oid, std::span<const uint8_t> body) {
    ParsedCommit commit;
    commit.oid = std::string(oid);
    const std::string_view text(reinterpret_cast<const char*>(body.data()), body.size());
    const size_t sep = text.find("\n\n");
    const std::string_view header = sep == std::string_view::npos ? text : text.substr(0, sep);
    if (sep != std::string_view::npos) {
        commit.message = std::string(text.substr(sep + 2));
    }

    size_t pos = 0;
    while (pos <= header.size()) {
        const size_t nl = header.find('\n', pos);
        const std::string_view line = (nl == std::string_view::npos)
            ? header.substr(pos)
            : header.substr(pos, nl - pos);
        if (line.rfind("tree ", 0) == 0) {
            commit.tree = trim_ascii(line.substr(5));
        } else if (line.rfind("parent ", 0) == 0) {
            commit.parents.push_back(trim_ascii(line.substr(7)));
        } else if (line.rfind("author ", 0) == 0) {
            const std::string_view rest = line.substr(7);
            const size_t lt = rest.find('<');
            const size_t gt = rest.find('>', lt == std::string_view::npos ? 0 : lt);
            if (lt != std::string_view::npos && gt != std::string_view::npos && gt > lt) {
                commit.author_name = trim_ascii(rest.substr(0, lt));
                commit.author_email = std::string(rest.substr(lt + 1, gt - lt - 1));
                const std::string_view tail = rest.substr(gt + 1);
                size_t ts_start = 0;
                while (ts_start < tail.size() && tail[ts_start] == ' ') ++ts_start;
                size_t ts_end = ts_start;
                if (ts_end < tail.size() && (tail[ts_end] == '-' || tail[ts_end] == '+')) ++ts_end;
                while (ts_end < tail.size() && tail[ts_end] >= '0' && tail[ts_end] <= '9') ++ts_end;
                if (ts_end > ts_start) {
                    try {
                        commit.author_timestamp = std::stoll(std::string(tail.substr(ts_start, ts_end - ts_start)));
                    } catch (...) {
                        commit.author_timestamp = 0;
                    }
                }
            }
        }
        if (nl == std::string_view::npos) break;
        pos = nl + 1;
    }
    return commit;
}

std::vector<std::string> list_objects_children_first(
    const std::string& git_dir,
    const std::string& head_oid,
    const std::unordered_set<std::string>& skip
) {
    ScopedOdbCache odb(git_dir);
    std::vector<std::string> ordered;
    std::unordered_set<std::string> seen;

    struct Frame {
        std::string oid;
        std::string kind;
        bool loaded = false;
        std::vector<ChildEntry> children;
        size_t next = 0;
    };

    std::vector<Frame> stack;
    stack.push_back(Frame{head_oid, {}, false, {}, 0});

    while (!stack.empty()) {
        Frame& frame = stack.back();
        if (!frame.loaded) {
            if (seen.contains(frame.oid) || skip.contains(frame.oid)) {
                stack.pop_back();
                continue;
            }
            seen.insert(frame.oid);
            if (frame.kind == "blob") {
                ordered.push_back(std::move(frame.oid));
                stack.pop_back();
                continue;
            }
            auto obj = odb.read_object(frame.oid);
            if (!obj.has_value()) {
                throw SyncGitError("NotFoundError", "Could not find git object " + frame.oid);
            }
            frame.children = child_entries_of_wire_object(obj->type, obj->body);
            frame.loaded = true;
            continue;
        }

        if (frame.next < frame.children.size()) {
            const ChildEntry child = frame.children[frame.next++];
            if (!seen.contains(child.oid) && !skip.contains(child.oid)) {
                stack.push_back(Frame{child.oid, child.kind, false, {}, 0});
            }
            continue;
        }

        ordered.push_back(std::move(frame.oid));
        stack.pop_back();
    }

    return ordered;
}

std::vector<uint8_t> build_pack_v2_from_oids(
    const std::string& git_dir,
    const std::vector<std::string>& oids
) {
    ScopedOdbCache odb(git_dir);
    std::vector<uint8_t> pack;
    pack.reserve(32 + oids.size() * 64);

    append_be32(pack, kPackMagic);
    append_be32(pack, 2u);
    append_be32(pack, static_cast<uint32_t>(oids.size()));

    for (const auto& oid : oids) {
        auto obj = odb.read_object(oid);
        if (!obj.has_value()) {
            throw SyncGitError("NotFoundError", "Could not find git object " + oid);
        }
        const uint8_t kind = type_to_pack_kind(obj->type);
        uint64_t size = static_cast<uint64_t>(obj->body.size());
        uint8_t first = static_cast<uint8_t>((kind << 4) | (size & 0x0fu));
        size >>= 4;
        if (size > 0) first |= 0x80u;
        pack.push_back(first);
        while (size > 0) {
            uint8_t b = static_cast<uint8_t>(size & 0x7fu);
            size >>= 7;
            if (size > 0) b |= 0x80u;
            pack.push_back(b);
        }
        const auto compressed = zlib_deflate(obj->body);
        pack.insert(pack.end(), compressed.begin(), compressed.end());
    }

    const auto trailer = sha1_bytes(pack);
    pack.insert(pack.end(), trailer.begin(), trailer.end());
    return pack;
}

std::optional<std::string> locate_git_dir(const std::string& repo_or_git_dir) {
    std::error_code ec;
    const fs::path base = platform::utf8_to_fs_path(repo_or_git_dir);
    if (!fs::exists(base, ec)) return std::nullopt;

    const fs::path dot_git = base / ".git";
    if (fs::is_directory(dot_git, ec)) {
        return platform::fs_path_to_utf8(dot_git);
    }
    if (fs::is_regular_file(dot_git, ec)) {
        std::ifstream in(dot_git);
        std::string line;
        if (std::getline(in, line)) {
            const std::string trimmed = trim_ascii(line);
            if (trimmed.rfind("gitdir:", 0) == 0) {
                const std::string target = trim_ascii(trimmed.substr(7));
                fs::path resolved = platform::utf8_to_fs_path(target);
                if (resolved.is_relative()) {
                    resolved = (base / resolved).lexically_normal();
                }
                if (fs::is_directory(resolved, ec)) {
                    return platform::fs_path_to_utf8(resolved);
                }
            }
        }
    }

    // Bare repository or direct gitdir path
    if (fs::is_regular_file(base / "HEAD", ec) && fs::is_directory(base / "objects", ec)) {
        return platform::fs_path_to_utf8(base);
    }
    return std::nullopt;
}

HeadResolution resolve_head(const std::string& repo_or_git_dir) {
    HeadResolution res;
    const auto git_dir = locate_git_dir(repo_or_git_dir);
    if (!git_dir.has_value()) return res;

    const fs::path head_file = platform::utf8_to_fs_path(*git_dir) / "HEAD";
    std::ifstream in(head_file);
    std::string line;
    if (!std::getline(in, line)) return res;

    const std::string trimmed = trim_ascii(line);
    if (trimmed.rfind("ref:", 0) == 0) {
        const std::string target_ref = trim_ascii(trimmed.substr(4));
        res.ref = target_ref;
        res.detached = false;
        static constexpr std::string_view kHeadsPrefix = "refs/heads/";
        if (target_ref.rfind(kHeadsPrefix, 0) == 0) {
            res.branch = target_ref.substr(kHeadsPrefix.size());
        }
        res.oid = resolve_ref_in_git_dir(*git_dir, target_ref);
    } else if (is_valid_oid_hex(trimmed)) {
        res.oid = trimmed;
        res.detached = true;
    }
    return res;
}

LocalRepoInspection inspect_local_repo(const std::string& repo_dir) {
    LocalRepoInspection info;
    const auto git_dir = locate_git_dir(repo_dir);
    if (!git_dir.has_value()) return info;

    info.is_repo = true;
    info.git_dir = *git_dir;
    const auto head = resolve_head(*git_dir);
    info.head_oid = head.oid;
    info.ref = head.ref;
    info.branch = head.branch;
    info.detached = head.detached;

    if (head.oid.has_value()) {
        const auto obj = read_git_object(*git_dir, *head.oid);
        if (obj.has_value() && obj->type == "commit") {
            info.head_commit = parse_commit_object(*head.oid, obj->body);
        }
    }
    return info;
}

std::vector<ParsedCommit> read_commit_log(const std::string& repo_dir, size_t max_count) {
    std::vector<ParsedCommit> result;
    const auto git_dir = locate_git_dir(repo_dir);
    if (!git_dir.has_value()) return result;

    const auto head = resolve_head(*git_dir);
    if (!head.oid.has_value()) return result;

    ScopedOdbCache odb(*git_dir);
    struct QueueItem {
        int64_t timestamp;
        uint64_t seq;
        ParsedCommit commit;
    };
    struct Cmp {
        bool operator()(const QueueItem& a, const QueueItem& b) const noexcept {
            if (a.timestamp != b.timestamp) return a.timestamp < b.timestamp;
            return a.seq > b.seq;
        }
    };

    std::priority_queue<QueueItem, std::vector<QueueItem>, Cmp> pq;
    std::unordered_set<std::string> visited;
    uint64_t seq = 0;

    auto enqueue = [&](const std::string& oid) {
        if (!visited.insert(oid).second) return;
        const auto obj = odb.read_object(oid);
        if (!obj.has_value() || obj->type != "commit") return;
        ParsedCommit c = parse_commit_object(oid, obj->body);
        pq.push(QueueItem{c.author_timestamp, seq++, std::move(c)});
    };

    enqueue(*head.oid);
    while (!pq.empty()) {
        if (max_count > 0 && result.size() >= max_count) break;
        QueueItem top = std::move(const_cast<QueueItem&>(pq.top()));
        pq.pop();
        for (const auto& parent : top.commit.parents) {
            enqueue(parent);
        }
        result.push_back(std::move(top.commit));
    }
    return result;
}

}  // namespace luker::native::sync_git
