#pragma once

#include <cstdint>
#include <span>
#include <string>
#include <utility>
#include <vector>

namespace luker::native::sync_git {

struct S3ShadowPaths {
    std::string sync_root;
    std::string peer_dir;
    std::string git_dir;
    std::string workdir;
};

struct S3KnownObject {
    std::string oid;
    std::string pack_file;
    uint64_t offset = 0;
};

struct S3PendingPackPair {
    std::string name;
    std::string pack_file;
    std::string index_file;
    std::string pack_stat_sig;
    std::string index_stat_sig;
};

struct S3VerifiedPack {
    std::string name;
    std::string filename;
    std::string pack_file;
    std::string index_file;
    std::string pack_stat_sig;
    std::string index_stat_sig;
    uint64_t pack_size = 0;
    std::string checksum;
    std::vector<std::pair<std::string, uint64_t>> objects;
    std::vector<std::string> external_pack_deps;
    std::vector<std::pair<std::string, std::string>> external_loose_deps;
};

struct S3FailedPack {
    std::string name;
    std::string index_file;
    std::string pack_file;
    std::string error_name;
    std::string error_message;
    std::string error_code;
};

struct S3InspectPacksResult {
    std::vector<S3VerifiedPack> verified;
    std::vector<S3FailedPack> failed;
};

struct S3PreparePackResult {
    std::string filename;
    std::string checksum;
    uint64_t pack_size = 0;
    std::vector<std::pair<std::string, uint64_t>> objects;
    std::vector<std::string> external_pack_deps;
    std::vector<std::pair<std::string, std::string>> external_loose_deps;
    std::string candidate_pack_path;
    std::string candidate_index_path;
};

struct S3VerifyClosuresResult {
    bool ok = false;
    std::vector<std::string> newly_verified_commits;
    std::vector<std::pair<std::string, std::string>> new_loose_stats;
};

struct S3PackObjectsResult {
    bool empty = true;
    std::vector<uint8_t> packfile;
};

// Validates path confinement matching `assertConfinedPath` + `assertSafePath`
// in verify-worker.js. Throws UNSAFE_WORKDIR_PATH on symlinks / escape outside
// syncRoot's parent boundary and S3_PACK_INVALID on structural path mismatches.
void assert_s3_safe_path(const S3ShadowPaths& paths, const std::string& target);

// Inspects pending pack/index pairs in a shadow store, resolving cross-pack
// REF_DELTA and external loose object bases on demand.
S3InspectPacksResult s3_inspect_packs(
    const S3ShadowPaths& paths,
    const std::vector<S3KnownObject>& known_objects,
    const std::vector<S3PendingPackPair>& pending_pairs
);

// Validates decrypted incoming pack bytes, builds and cross-verifies its v2 IDX,
// and writes candidate pack + idx files under `<q_root>/repo.git/objects/pack/`.
S3PreparePackResult s3_prepare_incoming_pack_bytes(
    const S3ShadowPaths& paths,
    const std::string& q_root,
    std::span<const uint8_t> pack_bytes,
    const std::vector<S3KnownObject>& known_objects
);

// Incrementally verifies full object closure for commit OIDs using a
// thread-safe per-gitdir generation-keyed cache.
S3VerifyClosuresResult s3_verify_closures(
    const std::string& git_dir,
    const std::vector<std::string>& oids,
    int64_t generation
);

// Evicts cached closure entries for `git_dir`.
void s3_evict_closure_cache(const std::string& git_dir);

// Packs objects reachable from `oid` minus those reachable from `remote_oid`
// (when non-empty) into a Git PACK v2 buffer.
S3PackObjectsResult s3_pack_objects_for_s3(
    const std::string& git_dir,
    const std::string& oid,
    const std::string& remote_oid
);

}  // namespace luker::native::sync_git
