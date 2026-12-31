#include "git_odb.hpp"
#include "hash_zlib.hpp"
#include "luker_native/core_metadata.hpp"
#include "s3_verify_engine.hpp"
#include "test_harness.hpp"
#include "luker_native/platform_fs.hpp"

#include <atomic>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using namespace luker::native::sync_git;

namespace {

std::vector<uint8_t> to_bytes(std::string_view s) {
    return std::vector<uint8_t>(
        reinterpret_cast<const uint8_t*>(s.data()),
        reinterpret_cast<const uint8_t*>(s.data()) + s.size()
    );
}

std::string from_bytes(std::span<const uint8_t> b) {
    return std::string(reinterpret_cast<const char*>(b.data()), b.size());
}

struct TempDir {
    fs::path path;
    explicit TempDir(const char* prefix) {
        static std::atomic<uint64_t> counter{0};
        const uint64_t ts = static_cast<uint64_t>(
            std::chrono::steady_clock::now().time_since_epoch().count());
        const uint64_t id = counter.fetch_add(1, std::memory_order_relaxed);
        path = fs::temp_directory_path()
            / (std::string(prefix) + std::to_string(luker::native::platform::current_process_id())
               + "-" + std::to_string(ts) + "-" + std::to_string(id));
        std::error_code ec;
        fs::create_directories(path, ec);
        LUKER_EXPECT_TRUE(!ec);
    }
    ~TempDir() {
        std::error_code ec;
        fs::remove_all(path, ec);
    }
};

std::string write_loose_object_file(const fs::path& git_dir, std::string_view type, std::span<const uint8_t> body) {
    const std::string oid = git_object_oid_hex(type, body);
    const std::string header = std::string(type) + " " + std::to_string(body.size());
    std::vector<uint8_t> raw(header.begin(), header.end());
    raw.push_back(0);
    raw.insert(raw.end(), body.begin(), body.end());
    const auto compressed = zlib_deflate(raw);

    const fs::path obj_path = git_dir / "objects" / oid.substr(0, 2) / oid.substr(2);
    fs::create_directories(obj_path.parent_path());
    std::ofstream out(obj_path, std::ios::binary);
    out.write(reinterpret_cast<const char*>(compressed.data()), static_cast<std::streamsize>(compressed.size()));
    return oid;
}

void write_bytes_file(const fs::path& p, std::span<const uint8_t> bytes) {
    fs::create_directories(p.parent_path());
    std::ofstream out(p, std::ios::binary);
    out.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
}

std::vector<uint8_t> encode_pack_entry_header(uint8_t kind, uint64_t size) {
    std::vector<uint8_t> out;
    uint8_t b = static_cast<uint8_t>((kind << 4) | (size & 0x0fu));
    size >>= 4;
    if (size > 0) b |= 0x80u;
    out.push_back(b);
    while (size > 0) {
        uint8_t next = static_cast<uint8_t>(size & 0x7fu);
        size >>= 7;
        if (size > 0) next |= 0x80u;
        out.push_back(next);
    }
    return out;
}

std::vector<uint8_t> build_raw_pack(const std::vector<std::vector<uint8_t>>& entries) {
    std::vector<uint8_t> pack = {'P', 'A', 'C', 'K', 0, 0, 0, 2};
    const uint32_t count = static_cast<uint32_t>(entries.size());
    pack.push_back(static_cast<uint8_t>((count >> 24) & 0xffu));
    pack.push_back(static_cast<uint8_t>((count >> 16) & 0xffu));
    pack.push_back(static_cast<uint8_t>((count >> 8) & 0xffu));
    pack.push_back(static_cast<uint8_t>(count & 0xffu));
    for (const auto& e : entries) {
        pack.insert(pack.end(), e.begin(), e.end());
    }
    const auto sha = sha1_bytes(pack);
    pack.insert(pack.end(), sha.begin(), sha.end());
    return pack;
}

}  // namespace

LUKER_TEST(git_capability_is_enabled) {
    LUKER_EXPECT_TRUE(luker::native::git_engine_available());
    LUKER_EXPECT_TRUE(luker::native::get_engine_capabilities().git);
}

LUKER_TEST(sha256_and_sha1_match_nist_vectors) {
    LUKER_EXPECT_EQ(sha256_hex(to_bytes("")),
                    std::string("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
    LUKER_EXPECT_EQ(sha256_hex(to_bytes("abc")),
                    std::string("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    LUKER_EXPECT_EQ(sha256_hex(to_bytes("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
                    std::string("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"));

    LUKER_EXPECT_EQ(sha1_hex(to_bytes("")),
                    std::string("da39a3ee5e6b4b0d3255bfef95601890afd80709"));
    LUKER_EXPECT_EQ(sha1_hex(to_bytes("abc")),
                    std::string("a9993e364706816aba3e25717850c26c9cd0d89d"));
    LUKER_EXPECT_EQ(git_object_oid_hex("blob", to_bytes("hello")),
                    std::string("b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0"));
}

LUKER_TEST(sha256_file_streams_large_files_accurately) {
    TempDir tmp("luker-sha256-");
    std::vector<uint8_t> data(200000);
    for (size_t i = 0; i < data.size(); ++i) {
        data[i] = static_cast<uint8_t>((i * 31 + 7) & 0xffu);
    }
    const fs::path f = tmp.path / "blob.bin";
    write_bytes_file(f, data);
    LUKER_EXPECT_EQ(sha256_file(luker::native::platform::fs_path_to_utf8(f)), sha256_hex(data));
}

LUKER_TEST(zlib_and_gzip_round_trip) {
    std::string payload;
    for (int i = 0; i < 400; ++i) payload += "Luker native C++20 sync engine payload line.\n";
    const auto raw = to_bytes(payload);

    const auto z_comp = zlib_deflate(raw);
    size_t consumed = 0;
    const auto z_back = zlib_inflate_exact(z_comp, &consumed);
    LUKER_EXPECT_EQ(consumed, z_comp.size());
    LUKER_EXPECT_EQ(from_bytes(z_back), payload);

    const auto g_comp = gzip_deflate(raw);
    const auto g_back = gzip_inflate(g_comp);
    LUKER_EXPECT_EQ(from_bytes(g_back), payload);
}

LUKER_TEST(loose_object_rejects_high_bit_header_and_trailing_bytes) {
    const auto body = to_bytes("hello");
    const std::string oid = git_object_oid_hex("blob", body);

    std::vector<uint8_t> good_raw = to_bytes("blob 5");
    good_raw.push_back(0);
    good_raw.insert(good_raw.end(), body.begin(), body.end());
    auto compressed = zlib_deflate(good_raw);

    const auto parsed = parse_loose_object_bytes(compressed, oid);
    LUKER_EXPECT_EQ(parsed.type, std::string("blob"));
    LUKER_EXPECT_EQ(from_bytes(parsed.body), std::string("hello"));

    // Trailing byte must fail.
    auto with_trailing = compressed;
    with_trailing.push_back(0x00);
    bool threw = false;
    try {
        (void)parse_loose_object_bytes(with_trailing, oid);
    } catch (const SyncGitError& err) {
        threw = (err.code == "S3_PACK_INVALID");
    }
    LUKER_EXPECT_TRUE(threw);

    // High-bit header byte must fail.
    auto bad_hdr = good_raw;
    bad_hdr[0] |= 0x80u;
    const auto bad_compressed = zlib_deflate(bad_hdr);
    threw = false;
    try {
        (void)parse_loose_object_bytes(bad_compressed, oid);
    } catch (const SyncGitError& err) {
        threw = (err.code == "S3_PACK_INVALID");
    }
    LUKER_EXPECT_TRUE(threw);
}

LUKER_TEST(pack_inspection_handles_ofs_delta_ref_delta_and_idx_validation) {
    const auto base_body = to_bytes("hello");
    const std::string base_oid = git_object_oid_hex("blob", base_body);
    // Delta: base_len=5, target_len=6, copy 5 from offset 0 (0x90, 5), insert 1 byte '!' (1, 33)
    const std::vector<uint8_t> delta = {5, 6, 0x90, 5, 1, 33};

    // Build pack with base + OFS_DELTA
    auto base_entry = encode_pack_entry_header(3, base_body.size());
    const auto base_z = zlib_deflate(base_body);
    base_entry.insert(base_entry.end(), base_z.begin(), base_z.end());

    auto ofs_entry = encode_pack_entry_header(6, delta.size());
    ofs_entry.push_back(static_cast<uint8_t>(base_entry.size()));
    const auto delta_z = zlib_deflate(delta);
    ofs_entry.insert(ofs_entry.end(), delta_z.begin(), delta_z.end());

    const auto pack = build_raw_pack({base_entry, ofs_entry});
    const auto inspection = inspect_pack_buffer(pack, true);
    LUKER_EXPECT_EQ(inspection.objects.size(), size_t{2});
    LUKER_EXPECT_EQ(inspection.objects[0].oid, base_oid);
    LUKER_EXPECT_EQ(from_bytes(inspection.objects[1].body), std::string("hello!"));

    const auto idx = build_pack_index_v2(inspection);
    validate_pack_index(pack, idx, inspection, true);

    // Corrupting high-bit offset in IDX must throw S3_GIT_FORMAT_UNSUPPORTED
    auto large_idx = idx;
    const size_t off_start = 1032 + inspection.objects.size() * 24;
    large_idx[off_start] |= 0x80u;
    bool got_unsupported = false;
    try {
        validate_pack_index(pack, large_idx, inspection, true);
    } catch (const SyncGitError& err) {
        got_unsupported = (err.code == "S3_GIT_FORMAT_UNSUPPORTED");
    }
    LUKER_EXPECT_TRUE(got_unsupported);

    // REF_DELTA resolved via external callback
    auto ref_entry = encode_pack_entry_header(7, delta.size());
    std::array<uint8_t, 20> base_oid_bytes{};
    LUKER_EXPECT_TRUE(hex_to_bytes_20(base_oid, &base_oid_bytes));
    ref_entry.insert(ref_entry.end(), base_oid_bytes.begin(), base_oid_bytes.end());
    ref_entry.insert(ref_entry.end(), delta_z.begin(), delta_z.end());
    const auto ref_pack = build_raw_pack({ref_entry});

    const auto ref_insp = inspect_pack_buffer(
        ref_pack,
        true,
        [&](const std::string& requested, size_t /* depth */, std::unordered_set<std::string>& /* visited */) -> std::optional<GitObject> {
            if (requested == base_oid) return GitObject{"blob", base_body};
            return std::nullopt;
        }
    );
    LUKER_EXPECT_EQ(ref_insp.objects.size(), size_t{1});
    LUKER_EXPECT_EQ(from_bytes(ref_insp.objects[0].body), std::string("hello!"));
}

LUKER_TEST(local_repo_head_log_pack_and_s3_closures_round_trip) {
    TempDir tmp("luker-s3-repo-");
    const fs::path sync_root = tmp.path / ".sync";
    const fs::path peer_dir = sync_root / "s3-peer";
    const fs::path git_dir = peer_dir / "repo.git";
    const fs::path workdir = peer_dir / "workdir";
    fs::create_directories(git_dir / "objects" / "pack");
    fs::create_directories(git_dir / "refs" / "heads");
    fs::create_directories(workdir);

    const std::string blob_oid = write_loose_object_file(git_dir, "blob", to_bytes("content-v1"));
    std::array<uint8_t, 20> blob_bytes{};
    LUKER_EXPECT_TRUE(hex_to_bytes_20(blob_oid, &blob_bytes));

    std::vector<uint8_t> tree_body = to_bytes("100644 hello.txt");
    tree_body.push_back(0);
    tree_body.insert(tree_body.end(), blob_bytes.begin(), blob_bytes.end());
    const std::string tree_oid = write_loose_object_file(git_dir, "tree", tree_body);

    const std::string commit_body =
        "tree " + tree_oid + "\n"
        "author Alice <alice@example.invalid> 1700000100 +0000\n"
        "committer Alice <alice@example.invalid> 1700000100 +0000\n\n"
        "initial commit\n";
    const std::string commit_oid = write_loose_object_file(git_dir, "commit", to_bytes(commit_body));

    write_bytes_file(git_dir / "HEAD", to_bytes("ref: refs/heads/main\n"));
    write_bytes_file(git_dir / "refs" / "heads" / "main", to_bytes(commit_oid + "\n"));

    const std::string git_dir_u8 = luker::native::platform::fs_path_to_utf8(git_dir);
    const auto head = resolve_head(git_dir_u8);
    LUKER_EXPECT_TRUE(head.oid.has_value());
    LUKER_EXPECT_EQ(*head.oid, commit_oid);
    LUKER_EXPECT_TRUE(head.branch.has_value());
    LUKER_EXPECT_EQ(*head.branch, std::string("main"));
    LUKER_EXPECT_FALSE(head.detached);

    const auto log = read_commit_log(git_dir_u8, 10);
    LUKER_EXPECT_EQ(log.size(), size_t{1});
    LUKER_EXPECT_EQ(log[0].oid, commit_oid);
    LUKER_EXPECT_EQ(log[0].tree, tree_oid);
    LUKER_EXPECT_EQ(log[0].author_timestamp, int64_t{1700000100});

    // Verify closure on loose objects
    const auto closure = s3_verify_closures(git_dir_u8, {commit_oid}, 1);
    LUKER_EXPECT_TRUE(closure.ok);
    LUKER_EXPECT_EQ(closure.newly_verified_commits.size(), size_t{1});
    LUKER_EXPECT_EQ(closure.new_loose_stats.size(), size_t{3});

    // Pack all objects into PACK v2, install pack+idx via prepare, delete loose, verify closure from pack!
    const auto packed = s3_pack_objects_for_s3(git_dir_u8, commit_oid, "");
    LUKER_EXPECT_FALSE(packed.empty);

    const S3ShadowPaths paths{
        luker::native::platform::fs_path_to_utf8(sync_root),
        luker::native::platform::fs_path_to_utf8(peer_dir),
        git_dir_u8,
        luker::native::platform::fs_path_to_utf8(workdir),
    };
    const fs::path q_root = peer_dir / ".staging-test";
    fs::create_directories(q_root);
    const auto prepared = s3_prepare_incoming_pack_bytes(
        paths, luker::native::platform::fs_path_to_utf8(q_root), packed.packfile, {});
    LUKER_EXPECT_EQ(prepared.objects.size(), size_t{3});

    const fs::path installed_pack = git_dir / "objects" / "pack" / prepared.filename;
    const fs::path installed_idx =
        git_dir / "objects" / "pack" / (prepared.filename.substr(0, prepared.filename.size() - 5) + ".idx");
    fs::rename(luker::native::platform::utf8_to_fs_path(prepared.candidate_pack_path), installed_pack);
    fs::rename(luker::native::platform::utf8_to_fs_path(prepared.candidate_index_path), installed_idx);

    // Delete loose objects so reads must go through packfile
    for (const auto& o : {blob_oid, tree_oid, commit_oid}) {
        fs::remove(git_dir / "objects" / o.substr(0, 2) / o.substr(2));
    }

    s3_evict_closure_cache(git_dir_u8);
    const auto pack_closure = s3_verify_closures(git_dir_u8, {commit_oid}, 2);
    LUKER_EXPECT_TRUE(pack_closure.ok);
    LUKER_EXPECT_EQ(pack_closure.new_loose_stats.size(), size_t{0});

    const auto blob_from_pack = read_pack_object(git_dir_u8, blob_oid);
    LUKER_EXPECT_TRUE(blob_from_pack.has_value());
    LUKER_EXPECT_EQ(from_bytes(blob_from_pack->body), std::string("content-v1"));

    // Symlink / junction confinement must throw UNSAFE_WORKDIR_PATH
    TempDir outside("luker-outside-");
    const fs::path bad_link = peer_dir / "escape";
    std::error_code sym_ec;
    fs::create_directory_symlink(outside.path, bad_link, sym_ec);
    bool link_created = !sym_ec;
#if defined(_WIN32)
    if (!link_created) {
        const std::wstring cmd = L"cmd.exe /C mklink /J \"" + bad_link.wstring() + L"\" \"" + outside.path.wstring() + L"\" >NUL 2>&1";
        link_created = (_wsystem(cmd.c_str()) == 0);
    }
#endif
    if (link_created) {
        bool got_unsafe = false;
        try {
            assert_s3_safe_path(paths, luker::native::platform::fs_path_to_utf8(bad_link / "file"));
        } catch (const SyncGitError& err) {
            got_unsafe = (err.code == "UNSAFE_WORKDIR_PATH");
        }
        LUKER_EXPECT_TRUE(got_unsafe);
    }

    // Git canonical empty tree OID resolves even when not written on disk,
    // including inside S3 commit closure verification.
    const auto empty_tree = read_git_object(git_dir_u8, "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    LUKER_EXPECT_TRUE(empty_tree.has_value());
    LUKER_EXPECT_EQ(empty_tree->type, std::string("tree"));
    LUKER_EXPECT_EQ(empty_tree->body.size(), size_t{0});

    const std::string empty_commit_body =
        "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n"
        "author Alice <alice@example.invalid> 1700000200 +0000\n"
        "committer Alice <alice@example.invalid> 1700000200 +0000\n\n"
        "empty tree commit\n";
    const std::string empty_commit_oid = write_loose_object_file(git_dir, "commit", to_bytes(empty_commit_body));
    const auto empty_tree_closure = s3_verify_closures(git_dir_u8, {empty_commit_oid}, 3);
    LUKER_EXPECT_TRUE(empty_tree_closure.ok);

    // Corrupt loose ref must throw GIT_INVALID_REF instead of silently returning nullopt.
    write_bytes_file(git_dir / "refs" / "heads" / "main", to_bytes("not-a-valid-oid\n"));
    bool caught_corrupt_ref = false;
    try {
        (void)resolve_head(git_dir_u8);
    } catch (const SyncGitError& err) {
        caught_corrupt_ref = (err.code == "GIT_INVALID_REF");
    }
    LUKER_EXPECT_TRUE(caught_corrupt_ref);

    // Symbolic ref cycle must throw GIT_INVALID_REF instead of silently returning nullopt.
    write_bytes_file(git_dir / "refs" / "heads" / "main", to_bytes("ref: refs/heads/loop\n"));
    write_bytes_file(git_dir / "refs" / "heads" / "loop", to_bytes("ref: refs/heads/main\n"));
    bool caught_ref_loop = false;
    try {
        (void)resolve_head(git_dir_u8);
    } catch (const SyncGitError& err) {
        caught_ref_loop = (err.code == "GIT_INVALID_REF");
    }
    LUKER_EXPECT_TRUE(caught_ref_loop);
}

int main() {
    return luker::test::run_all();
}
