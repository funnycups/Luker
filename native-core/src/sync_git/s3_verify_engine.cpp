#include "s3_verify_engine.hpp"
#include "git_odb.hpp"
#include "hash_zlib.hpp"
#include "luker_native/platform_fs.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <mutex>
#include <unordered_map>
#include <unordered_set>

namespace fs = std::filesystem;

namespace luker::native::sync_git {

namespace {

[[noreturn]] void fail_pack() {
    throw SyncGitError("S3_PACK_INVALID", "Invalid installed S3 pack");
}

std::string normalize_abs_path(const std::string& raw) {
    fs::path p = platform::utf8_to_fs_path(raw);
    std::error_code ec;
    fs::path abs_p = fs::absolute(p, ec);
    if (!ec) {
        p = std::move(abs_p);
    } else if (p.is_relative()) {
        p = fs::current_path() / p;
    }
    p = p.lexically_normal();
    std::string s = platform::fs_path_to_generic_utf8(p);
#if defined(_WIN32)
    if (s.size() >= 2 && s[1] == ':' && s[0] >= 'a' && s[0] <= 'z') {
        s[0] = static_cast<char>(s[0] - 'a' + 'A');
    }
#endif
    while (s.size() > 1 && s.back() == '/') {
        if (s.size() == 3 && s[1] == ':') break;
        s.pop_back();
    }
    return s;
}

bool paths_equal(std::string_view a, std::string_view b) noexcept {
#if defined(_WIN32)
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        unsigned char ca = static_cast<unsigned char>(a[i]);
        unsigned char cb = static_cast<unsigned char>(b[i]);
        if (ca >= 'A' && ca <= 'Z') ca = static_cast<unsigned char>(ca - 'A' + 'a');
        if (cb >= 'A' && cb <= 'Z') cb = static_cast<unsigned char>(cb - 'A' + 'a');
        if (ca != cb) return false;
    }
    return true;
#else
    return a == b;
#endif
}

bool is_within_or_equal(const std::string& parent, const std::string& child) {
    if (paths_equal(child, parent)) return true;
    if (parent == "/") return !child.empty() && child[0] == '/';
    if (!parent.empty() && parent.back() == '/') {
        return child.size() > parent.size()
            && paths_equal(std::string_view(child).substr(0, parent.size()), parent);
    }
    return child.size() > parent.size()
        && paths_equal(std::string_view(child).substr(0, parent.size()), parent)
        && child[parent.size()] == '/';
}

std::string cache_key_for_git_dir(const std::string& raw_git_dir) {
    std::string key = normalize_abs_path(raw_git_dir);
#if defined(_WIN32)
    for (char& ch : key) {
        if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
    }
#endif
    return key;
}

std::string format_stat_signature(const platform::FileStatInfo& st) {
    std::string sig;
    sig.reserve(64);
    sig += std::to_string(st.size);
    sig.push_back('\0');
    sig += std::to_string(st.mtime_ns);
    sig.push_back('\0');
    sig += std::to_string(st.ctime_ns);
    sig.push_back('\0');
    sig += std::to_string(st.inode);
    return sig;
}

bool is_valid_pack_filename(std::string_view name) noexcept {
    // Matches /^pack-[a-f0-9]{40}\.pack$/
    if (name.size() != 5 + 40 + 5) return false;
    if (name.substr(0, 5) != "pack-") return false;
    if (name.substr(45, 5) != ".pack") return false;
    return is_valid_oid_hex(name.substr(5, 40));
}

std::vector<uint8_t> read_safe_bytes(const S3ShadowPaths& paths, const std::string& file_path) {
    assert_s3_safe_path(paths, file_path);
    platform::FileStatInfo st{};
    int err = 0;
    if (!platform::lstat_utf8(file_path, &st, &err)) {
        throw SyncGitError(err == ENOENT ? "ENOENT" : "EIO",
                           "Failed to lstat " + file_path + ": " + std::strerror(err));
    }
    if (!st.is_regular) fail_pack();

    std::FILE* fp = platform::fopen_utf8(file_path, "rb");
    if (fp == nullptr) {
        const int open_err = errno;
        throw SyncGitError("EIO", "Failed to open " + file_path + ": " + std::strerror(open_err));
    }
    std::vector<uint8_t> out;
    if (st.size > 0) out.reserve(static_cast<size_t>(st.size));
    std::array<uint8_t, 65536> buf{};
    while (true) {
        const size_t n = std::fread(buf.data(), 1, buf.size(), fp);
        if (n > 0) out.insert(out.end(), buf.begin(), buf.begin() + static_cast<std::ptrdiff_t>(n));
        if (n < buf.size()) {
            if (std::ferror(fp)) {
                const int read_err = errno;
                std::fclose(fp);
                throw SyncGitError("EIO", "Failed reading " + file_path + ": " + std::strerror(read_err));
            }
            break;
        }
    }
    std::fclose(fp);
    return out;
}

struct LooseWithStat {
    GitObject object;
    std::string stat_sig;
};

std::optional<LooseWithStat> read_safe_loose_object(const S3ShadowPaths& paths, std::string_view oid) {
    if (!is_valid_oid_hex(oid)) fail_pack();
    const std::string file = platform::fs_path_to_utf8(
        platform::utf8_to_fs_path(paths.git_dir) / "objects" / std::string(oid.substr(0, 2)) / std::string(oid.substr(2)));
    assert_s3_safe_path(paths, file);

    platform::FileStatInfo st{};
    int err = 0;
    if (!platform::lstat_utf8(file, &st, &err)) {
        if (err == ENOENT) return std::nullopt;
        throw SyncGitError("EIO", "Failed to lstat loose object " + file + ": " + std::strerror(err));
    }
    if (!st.is_regular) fail_pack();

    std::FILE* fp = platform::fopen_utf8(file, "rb");
    if (fp == nullptr) {
        throw SyncGitError("EIO", "Failed to open loose object " + file + ": " + std::strerror(errno));
    }
    std::vector<uint8_t> compressed;
    if (st.size > 0) compressed.reserve(static_cast<size_t>(st.size));
    std::array<uint8_t, 65536> buf{};
    while (true) {
        const size_t n = std::fread(buf.data(), 1, buf.size(), fp);
        if (n > 0) compressed.insert(compressed.end(), buf.begin(), buf.begin() + static_cast<std::ptrdiff_t>(n));
        if (n < buf.size()) {
            if (std::ferror(fp)) {
                std::fclose(fp);
                throw SyncGitError("EIO", "Failed reading loose object " + file);
            }
            break;
        }
    }
    std::fclose(fp);

    GitObject obj = parse_loose_object_bytes(compressed, oid);
    return LooseWithStat{std::move(obj), format_stat_signature(st)};
}

void write_file_atomic_mode600(const std::string& target_path, std::span<const uint8_t> data) {
    std::string err;
    if (!platform::write_file_atomic_utf8(target_path, data, true, &err)) {
        throw SyncGitError("EIO", err);
    }
}

struct ClosureCacheEntry {
    int64_t generation = 0;
    std::unordered_map<std::string, std::string> verified;
};

std::mutex g_closure_cache_mutex;
std::unordered_map<std::string, ClosureCacheEntry> g_closure_caches;

}  // namespace

void assert_s3_safe_path(const S3ShadowPaths& paths, const std::string& target) {
    const std::string sync_root = normalize_abs_path(paths.sync_root);
    const std::string peer_dir = normalize_abs_path(paths.peer_dir);
    const std::string git_dir = normalize_abs_path(paths.git_dir);
    const std::string workdir = normalize_abs_path(paths.workdir);
    const std::string boundary = normalize_abs_path(
        platform::fs_path_to_utf8(platform::utf8_to_fs_path(sync_root).parent_path()));

    const std::string peer_parent = normalize_abs_path(
        platform::fs_path_to_utf8(platform::utf8_to_fs_path(peer_dir).parent_path()));
    const std::string expected_git_dir = normalize_abs_path(
        platform::fs_path_to_utf8(platform::utf8_to_fs_path(peer_dir) / "repo.git"));
    const std::string expected_workdir = normalize_abs_path(
        platform::fs_path_to_utf8(platform::utf8_to_fs_path(peer_dir) / "workdir"));

    if (!paths_equal(peer_parent, sync_root)
        || !paths_equal(git_dir, expected_git_dir)
        || !paths_equal(workdir, expected_workdir)) {
        fail_pack();
    }

    const std::string abs_target = normalize_abs_path(target);
    if (!is_within_or_equal(boundary, abs_target)) {
        throw SyncGitError("UNSAFE_WORKDIR_PATH",
                           "Unsafe live path at " + abs_target + ": the path must remain inside "
                               + boundary + " without symbolic links");
    }

    // Check boundary and every segment below it for symlinks.
    auto check_no_symlink = [&](const std::string& p) -> bool {
        platform::FileStatInfo st{};
        int err = 0;
        if (!platform::lstat_utf8(p, &st, &err)) {
            if (err == ENOENT || err == ENOTDIR) return false;
            throw SyncGitError("EIO", "Failed to lstat " + p + ": " + std::strerror(err));
        }
        if (st.is_symlink) {
            throw SyncGitError("UNSAFE_WORKDIR_PATH",
                               "Unsafe live path at " + p + ": the path must remain inside "
                                   + boundary + " without symbolic links");
        }
        return true;
    };

    if (check_no_symlink(boundary) && !paths_equal(abs_target, boundary)) {
        const size_t rel_start = (!boundary.empty() && boundary.back() == '/') ? boundary.size() : (boundary.size() + 1);
        std::string rel = abs_target.substr(rel_start);
        std::string current = boundary;
        size_t pos = 0;
        while (pos < rel.size()) {
            const size_t slash = rel.find('/', pos);
            const std::string seg = (slash == std::string::npos) ? rel.substr(pos) : rel.substr(pos, slash - pos);
            if (!seg.empty()) {
                current = (!current.empty() && current.back() == '/') ? (current + seg) : (current + "/" + seg);
                if (!check_no_symlink(current)) break;
            }
            if (slash == std::string::npos) break;
            pos = slash + 1;
        }
    }

    if (!is_within_or_equal(peer_dir, abs_target)) {
        fail_pack();
    }
}

S3InspectPacksResult s3_inspect_packs(
    const S3ShadowPaths& paths,
    const std::vector<S3KnownObject>& known_objects,
    const std::vector<S3PendingPackPair>& pending_pairs
) {
    struct ObjectLoc {
        std::string pack_file;
        uint64_t offset = 0;
    };
    std::unordered_map<std::string, ObjectLoc> lookup;
    lookup.reserve(known_objects.size() + pending_pairs.size() * 16);
    for (const auto& k : known_objects) {
        lookup.emplace(k.oid, ObjectLoc{k.pack_file, k.offset});
    }

    struct PendingState {
        S3PendingPackPair pair;
        bool done = false;
        std::string error_name;
        std::string error_message;
        std::string error_code;
    };
    std::vector<PendingState> states;
    states.reserve(pending_pairs.size());
    for (const auto& p : pending_pairs) {
        states.push_back(PendingState{p, false, {}, {}, {}});
    }

    S3InspectPacksResult result;

    while (true) {
        bool progress = false;
        size_t remaining = 0;

        for (auto& st : states) {
            if (st.done) continue;
            ++remaining;

            std::unordered_set<std::string> external_pack_deps;
            std::unordered_map<std::string, std::string> external_loose_deps;

            ExternalObjectReader read_external = [&](const std::string& oid) -> std::optional<GitObject> {
                const auto loc_it = lookup.find(oid);
                if (loc_it != lookup.end()) {
                    const auto base_pack = read_safe_bytes(paths, loc_it->second.pack_file);
                    GitObject obj = read_pack_object_at_offset(base_pack, loc_it->second.offset, read_external);
                    if (git_object_oid_hex(obj.type, obj.body) != oid) fail_pack();
                    external_pack_deps.insert(platform::fs_path_to_utf8(platform::utf8_to_fs_path(loc_it->second.pack_file).filename()));
                    return obj;
                }
                auto loose = read_safe_loose_object(paths, oid);
                if (!loose.has_value()) fail_pack();
                external_loose_deps[oid] = std::move(loose->stat_sig);
                return std::move(loose->object);
            };

            try {
                const auto pack = read_safe_bytes(paths, st.pair.pack_file);
                const auto index = read_safe_bytes(paths, st.pair.index_file);
                const PackInspection inspection = inspect_pack_buffer(pack, false, read_external);
                validate_pack_index(pack, index, inspection, true);

                const std::string filename =
                    platform::fs_path_to_utf8(platform::utf8_to_fs_path(st.pair.pack_file).filename());
                if (!is_valid_pack_filename(filename) || filename != "pack-" + inspection.checksum + ".pack") {
                    fail_pack();
                }

                S3VerifiedPack verified;
                verified.name = st.pair.name;
                verified.filename = filename;
                verified.pack_file = st.pair.pack_file;
                verified.index_file = st.pair.index_file;
                verified.pack_stat_sig = st.pair.pack_stat_sig;
                verified.index_stat_sig = st.pair.index_stat_sig;
                verified.pack_size = static_cast<uint64_t>(pack.size());
                verified.checksum = inspection.checksum;
                verified.objects.reserve(inspection.objects.size());
                for (const auto& obj : inspection.objects) {
                    verified.objects.emplace_back(obj.oid, obj.offset);
                    lookup[obj.oid] = ObjectLoc{st.pair.pack_file, obj.offset};
                }
                verified.external_pack_deps.assign(external_pack_deps.begin(), external_pack_deps.end());
                for (auto& [k, v] : external_loose_deps) {
                    verified.external_loose_deps.emplace_back(k, std::move(v));
                }

                result.verified.push_back(std::move(verified));
                st.done = true;
                progress = true;
            } catch (const SyncGitError& err) {
                st.error_name = "Error";
                st.error_message = err.what();
                st.error_code = err.code;
            } catch (const std::exception& err) {
                st.error_name = "Error";
                st.error_message = err.what();
                st.error_code = "S3_PACK_INVALID";
            }
        }

        if (remaining == 0 || !progress) break;
    }

    for (const auto& st : states) {
        if (st.done) continue;
        result.failed.push_back(S3FailedPack{
            st.pair.name,
            st.pair.index_file,
            st.pair.pack_file,
            st.error_name.empty() ? "Error" : st.error_name,
            st.error_message.empty() ? "Invalid installed S3 pack" : st.error_message,
            st.error_code.empty() ? "S3_PACK_INVALID" : st.error_code,
        });
    }

    return result;
}

S3PreparePackResult s3_prepare_incoming_pack_bytes(
    const S3ShadowPaths& paths,
    const std::string& q_root,
    std::span<const uint8_t> pack_bytes,
    const std::vector<S3KnownObject>& known_objects
) {
    struct ObjectLoc {
        std::string pack_file;
        uint64_t offset = 0;
    };
    std::unordered_map<std::string, ObjectLoc> lookup;
    lookup.reserve(known_objects.size());
    for (const auto& k : known_objects) {
        lookup.emplace(k.oid, ObjectLoc{k.pack_file, k.offset});
    }

    std::unordered_set<std::string> external_pack_deps;
    std::unordered_map<std::string, std::string> external_loose_deps;

    ExternalObjectReader read_external = [&](const std::string& oid) -> std::optional<GitObject> {
        const auto loc_it = lookup.find(oid);
        if (loc_it != lookup.end()) {
            const auto base_pack = read_safe_bytes(paths, loc_it->second.pack_file);
            GitObject obj = read_pack_object_at_offset(base_pack, loc_it->second.offset, read_external);
            if (git_object_oid_hex(obj.type, obj.body) != oid) fail_pack();
            external_pack_deps.insert(platform::fs_path_to_utf8(platform::utf8_to_fs_path(loc_it->second.pack_file).filename()));
            return obj;
        }
        auto loose = read_safe_loose_object(paths, oid);
        if (!loose.has_value()) fail_pack();
        external_loose_deps[oid] = std::move(loose->stat_sig);
        return std::move(loose->object);
    };

    const PackInspection inspection = inspect_pack_buffer(pack_bytes, false, read_external);
    const std::vector<uint8_t> idx_bytes = build_pack_index_v2(inspection);
    validate_pack_index(pack_bytes, idx_bytes, inspection, true);

    const fs::path q_git_pack_dir = platform::utf8_to_fs_path(q_root) / "repo.git" / "objects" / "pack";
    assert_s3_safe_path(paths, platform::fs_path_to_utf8(q_git_pack_dir));
    std::error_code ec;
    fs::create_directories(q_git_pack_dir, ec);
    if (ec) {
        throw SyncGitError("EIO", "Failed to create pack staging directory: " + ec.message());
    }

    const std::string filename = "pack-" + inspection.checksum + ".pack";
    const std::string idx_filename = "pack-" + inspection.checksum + ".idx";
    const std::string candidate_pack = platform::fs_path_to_utf8(q_git_pack_dir / filename);
    const std::string candidate_idx = platform::fs_path_to_utf8(q_git_pack_dir / idx_filename);
    assert_s3_safe_path(paths, candidate_pack);
    assert_s3_safe_path(paths, candidate_idx);

    write_file_atomic_mode600(candidate_pack, pack_bytes);
    write_file_atomic_mode600(candidate_idx, idx_bytes);

    S3PreparePackResult res;
    res.filename = filename;
    res.checksum = inspection.checksum;
    res.pack_size = static_cast<uint64_t>(pack_bytes.size());
    res.objects.reserve(inspection.objects.size());
    for (const auto& obj : inspection.objects) {
        res.objects.emplace_back(obj.oid, obj.offset);
    }
    res.external_pack_deps.assign(external_pack_deps.begin(), external_pack_deps.end());
    for (auto& [k, v] : external_loose_deps) {
        res.external_loose_deps.emplace_back(k, std::move(v));
    }
    res.candidate_pack_path = candidate_pack;
    res.candidate_index_path = candidate_idx;
    return res;
}

S3VerifyClosuresResult s3_verify_closures(
    const std::string& git_dir,
    const std::vector<std::string>& oids,
    int64_t generation
) {
    const std::string resolved_git_dir = normalize_abs_path(git_dir);
    const std::string cache_key = cache_key_for_git_dir(git_dir);

    // Snapshot already-verified map for this generation so disk I/O runs lock-free.
    std::unordered_map<std::string, std::string> cached_verified;
    {
        std::lock_guard<std::mutex> lock(g_closure_cache_mutex);
        auto it = g_closure_caches.find(cache_key);
        if (it == g_closure_caches.end() || it->second.generation != generation) {
            g_closure_caches[cache_key] = ClosureCacheEntry{generation, {}};
        } else {
            cached_verified = it->second.verified;
        }
    }

    S3VerifyClosuresResult result;
    result.ok = false;

    std::unordered_map<std::string, std::string> seen_in_run;
    std::unordered_map<std::string, std::string> new_loose_stats;

    // Cache pack index/pack reads locally during this verification pass.
    struct LoadedPack {
        std::vector<uint8_t> idx;
        std::string pack_path;
        std::optional<std::vector<uint8_t>> pack;
    };
    std::vector<LoadedPack> loaded_packs;
    bool packs_enumerated = false;

    auto ensure_packs = [&]() {
        if (packs_enumerated) return;
        packs_enumerated = true;
        const fs::path pack_dir = platform::utf8_to_fs_path(resolved_git_dir) / "objects" / "pack";
        std::error_code ec;
        if (!fs::exists(pack_dir, ec) || !fs::is_directory(pack_dir, ec)) return;
        std::vector<std::string> idx_paths;
        for (const auto& entry : fs::directory_iterator(pack_dir, ec)) {
            if (ec) break;
            if (entry.path().extension() == ".idx") {
                idx_paths.push_back(platform::fs_path_to_utf8(entry.path()));
            }
        }
        std::sort(idx_paths.begin(), idx_paths.end());
        for (const auto& ip : idx_paths) {
            std::string pp = ip.substr(0, ip.size() - 4) + ".pack";
            if (!fs::exists(platform::utf8_to_fs_path(pp), ec)) continue;
            std::FILE* fp = platform::fopen_utf8(ip, "rb");
            if (fp == nullptr) continue;
            std::vector<uint8_t> idx_bytes;
            std::array<uint8_t, 65536> buf{};
            while (true) {
                const size_t n = std::fread(buf.data(), 1, buf.size(), fp);
                if (n > 0) idx_bytes.insert(idx_bytes.end(), buf.begin(), buf.begin() + static_cast<std::ptrdiff_t>(n));
                if (n < buf.size()) break;
            }
            std::fclose(fp);
            if (idx_bytes.size() >= 1072) {
                loaded_packs.push_back(LoadedPack{std::move(idx_bytes), std::move(pp), std::nullopt});
            }
        }
    };

    auto lookup_in_idx = [](std::span<const uint8_t> idx, const std::array<uint8_t, 20>& oid_bytes) -> std::optional<uint64_t> {
        if (idx.size() < 1072) return std::nullopt;
        auto be32 = [&](size_t pos) -> uint32_t {
            return (static_cast<uint32_t>(idx[pos]) << 24)
                | (static_cast<uint32_t>(idx[pos + 1]) << 16)
                | (static_cast<uint32_t>(idx[pos + 2]) << 8)
                | static_cast<uint32_t>(idx[pos + 3]);
        };
        if (be32(0) != 0xff744f63u || be32(4) != 2u) return std::nullopt;
        const uint32_t total = be32(8 + 255 * 4);
        const size_t oid_start = 1032;
        const size_t off_start = oid_start + static_cast<size_t>(total) * 24;
        if (off_start + static_cast<size_t>(total) * 4 + 40 > idx.size()) return std::nullopt;
        const uint8_t first = oid_bytes[0];
        uint32_t lo = (first == 0) ? 0 : be32(8 + static_cast<size_t>(first - 1) * 4);
        uint32_t hi = be32(8 + static_cast<size_t>(first) * 4);
        if (hi > total || lo > hi) return std::nullopt;
        while (lo < hi) {
            const uint32_t mid = lo + (hi - lo) / 2;
            const int cmp = std::memcmp(idx.data() + oid_start + static_cast<size_t>(mid) * 20, oid_bytes.data(), 20);
            if (cmp == 0) {
                const uint32_t off32 = be32(off_start + static_cast<size_t>(mid) * 4);
                if ((off32 & 0x80000000u) == 0) return static_cast<uint64_t>(off32);
                const size_t large_idx = static_cast<size_t>(off32 & 0x7fffffffu);
                const size_t large_pos = off_start + static_cast<size_t>(total) * 4 + large_idx * 8;
                if (large_pos + 8 + 40 > idx.size()) return std::nullopt;
                uint64_t off64 = 0;
                for (size_t i = 0; i < 8; ++i) off64 = (off64 << 8) | idx[large_pos + i];
                return off64;
            }
            if (cmp < 0) lo = mid + 1;
            else hi = mid;
        }
        return std::nullopt;
    };

    std::function<std::optional<GitObject>(const std::string&)> read_any_object =
        [&](const std::string& oid) -> std::optional<GitObject> {
        if (auto loose = read_loose_object(resolved_git_dir, oid); loose.has_value()) {
            return loose;
        }
        std::array<uint8_t, 20> oid_bytes{};
        if (!hex_to_bytes_20(oid, &oid_bytes)) return std::nullopt;
        ensure_packs();
        for (auto& lp : loaded_packs) {
            const auto off = lookup_in_idx(lp.idx, oid_bytes);
            if (!off.has_value()) continue;
            if (!lp.pack.has_value()) {
                std::FILE* fp = platform::fopen_utf8(lp.pack_path, "rb");
                if (fp == nullptr) return std::nullopt;
                std::vector<uint8_t> bytes;
                const int64_t fsz = platform::file_size_of_fp(fp);
                if (fsz > 0) bytes.reserve(static_cast<size_t>(fsz));
                std::array<uint8_t, 65536> buf{};
                while (true) {
                    const size_t n = std::fread(buf.data(), 1, buf.size(), fp);
                    if (n > 0) bytes.insert(bytes.end(), buf.begin(), buf.begin() + static_cast<std::ptrdiff_t>(n));
                    if (n < buf.size()) break;
                }
                std::fclose(fp);
                lp.pack = std::move(bytes);
            }
            return read_pack_object_at_offset(*lp.pack, *off, read_any_object);
        }
        return std::nullopt;
    };

    try {
        for (const auto& root_oid : oids) {
            const auto root_cached = cached_verified.find(root_oid);
            if (root_cached != cached_verified.end() && root_cached->second == "commit") {
                continue;
            }

            std::vector<ChildEntry> stack;
            stack.push_back(ChildEntry{root_oid, "commit"});

            while (!stack.empty()) {
                ChildEntry next = std::move(stack.back());
                stack.pop_back();

                if (!is_valid_oid_hex(next.oid)) {
                    return S3VerifyClosuresResult{false, {}, {}};
                }
                if (const auto cit = cached_verified.find(next.oid); cit != cached_verified.end()) {
                    if (cit->second != next.kind) return S3VerifyClosuresResult{false, {}, {}};
                    continue;
                }
                if (const auto sit = seen_in_run.find(next.oid); sit != seen_in_run.end()) {
                    if (sit->second != next.kind) return S3VerifyClosuresResult{false, {}, {}};
                    continue;
                }

                const auto obj = read_any_object(next.oid);
                if (!obj.has_value()) return S3VerifyClosuresResult{false, {}, {}};
                if (obj->type != next.kind || git_object_oid_hex(obj->type, obj->body) != next.oid) {
                    return S3VerifyClosuresResult{false, {}, {}};
                }

                const auto children = child_entries_of_wire_object(obj->type, obj->body);
                if (obj->type == "commit") {
                    size_t tree_count = 0;
                    for (const auto& ch : children) {
                        if (ch.kind == "tree") ++tree_count;
                    }
                    if (tree_count != 1) return S3VerifyClosuresResult{false, {}, {}};
                }

                // Check whether a loose file exists for this object and capture its stat signature.
                const std::string loose_file = platform::fs_path_to_utf8(
                    platform::utf8_to_fs_path(resolved_git_dir) / "objects" / next.oid.substr(0, 2) / next.oid.substr(2));
                platform::FileStatInfo st{};
                int st_err = 0;
                if (platform::lstat_utf8(loose_file, &st, &st_err)) {
                    if (!st.is_regular) return S3VerifyClosuresResult{false, {}, {}};
                    new_loose_stats[next.oid] = format_stat_signature(st);
                } else if (st_err != ENOENT) {
                    return S3VerifyClosuresResult{false, {}, {}};
                }

                seen_in_run.emplace(next.oid, obj->type);
                if (obj->type == "commit") {
                    result.newly_verified_commits.push_back(next.oid);
                }
                for (const auto& ch : children) {
                    stack.push_back(ch);
                }
            }
        }
    } catch (...) {
        return S3VerifyClosuresResult{false, {}, {}};
    }

    {
        std::lock_guard<std::mutex> lock(g_closure_cache_mutex);
        auto& entry = g_closure_caches[cache_key];
        if (entry.generation == generation) {
            for (const auto& [k, v] : seen_in_run) {
                entry.verified[k] = v;
            }
        }
    }

    result.ok = true;
    result.new_loose_stats.reserve(new_loose_stats.size());
    for (auto& [k, v] : new_loose_stats) {
        result.new_loose_stats.emplace_back(k, std::move(v));
    }
    return result;
}

void s3_evict_closure_cache(const std::string& git_dir) {
    const std::string key = cache_key_for_git_dir(git_dir);
    std::lock_guard<std::mutex> lock(g_closure_cache_mutex);
    g_closure_caches.erase(key);
}

S3PackObjectsResult s3_pack_objects_for_s3(
    const std::string& git_dir,
    const std::string& oid,
    const std::string& remote_oid
) {
    std::unordered_set<std::string> skip;
    if (!remote_oid.empty()) {
        const auto remote_list = list_objects_children_first(git_dir, remote_oid, skip);
        skip.insert(remote_list.begin(), remote_list.end());
    }
    const auto oids = list_objects_children_first(git_dir, oid, skip);
    if (oids.empty()) {
        return S3PackObjectsResult{true, {}};
    }
    return S3PackObjectsResult{false, build_pack_v2_from_oids(git_dir, oids)};
}

}  // namespace luker::native::sync_git
