#pragma once

#include <cstdint>
#include <cstdio>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace luker::native::sync_git {

inline constexpr size_t kMaxDeltaChainDepth = 64;

struct GitObject {
    std::string type;  // "commit" | "tree" | "blob" | "tag"
    std::vector<uint8_t> body;
};

struct ChildEntry {
    std::string oid;
    std::string kind;  // "commit" | "tree" | "blob"
};

struct ParsedCommit {
    std::string oid;
    std::string tree;
    std::vector<std::string> parents;
    std::string author_name;
    std::string author_email;
    int64_t author_timestamp = 0;
    int64_t committer_timestamp = 0;
    std::string message;
};

struct PackObjectEntry {
    std::string oid;
    std::string type;
    std::vector<uint8_t> body;  // populated only when include_bodies == true
    uint64_t offset = 0;
    uint64_t end = 0;
    uint32_t crc = 0;
};

struct PackInspection {
    std::string checksum;
    std::vector<PackObjectEntry> objects;
};

struct HeadResolution {
    std::optional<std::string> oid;
    std::optional<std::string> ref;
    std::optional<std::string> branch;
    bool detached = false;
};

struct LocalRepoInspection {
    bool is_repo = false;
    std::optional<std::string> git_dir;
    std::optional<std::string> head_oid;
    std::optional<std::string> ref;
    std::optional<std::string> branch;
    bool detached = false;
    std::optional<ParsedCommit> head_commit;
};

using ExternalObjectReader = std::function<std::optional<GitObject>(
    const std::string& oid,
    size_t depth,
    std::unordered_set<std::string>& visited_oids
)>;

// Scoped Git ODB reader that caches pack `.idx` tables and streams individual
// pack object slices on demand without buffering entire multi-hundred-MB `.pack`
// files into memory.
class ScopedOdbCache {
public:
    explicit ScopedOdbCache(std::string git_dir);
    ~ScopedOdbCache();

    ScopedOdbCache(const ScopedOdbCache&) = delete;
    ScopedOdbCache& operator=(const ScopedOdbCache&) = delete;

    std::optional<GitObject> read_object(std::string_view oid);
    std::optional<GitObject> read_packed(std::string_view oid);

    std::optional<GitObject> read_object_bounded(
        std::string_view oid,
        size_t depth,
        std::unordered_set<std::string>& visited_oids
    );

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

// Parses raw loose object bytes (zlib-compressed `<type> <size>\0<body>`) and
// strictly validates no trailing compressed bytes, canonical ASCII header,
// exact size, and SHA-1 oid match.
GitObject parse_loose_object_bytes(std::span<const uint8_t> compressed, std::string_view expected_oid);

// Reads a loose object directly from `<git_dir>/objects/<xx>/<yyyy...>`.
// Returns std::nullopt when ENOENT; throws SyncGitError on corruption or I/O failure.
std::optional<GitObject> read_loose_object(const std::string& git_dir, std::string_view oid);

// Reads an object from `<git_dir>/objects/pack/*.{idx,pack}`.
std::optional<GitObject> read_pack_object(const std::string& git_dir, std::string_view oid);

// Reads an object from loose storage first, then packfiles, then Git's canonical empty tree.
std::optional<GitObject> read_git_object(const std::string& git_dir, std::string_view oid);

// Git binary delta application matching S3 pack integrity rules.
std::vector<uint8_t> apply_git_delta(std::span<const uint8_t> base, std::span<const uint8_t> delta);

// Independent PACK v2 parser and integrity verifier.
PackInspection inspect_pack_buffer(
    std::span<const uint8_t> pack,
    bool include_bodies,
    const ExternalObjectReader& read_external = nullptr
);

// Decodes a single object at a known byte offset inside a PACK buffer with
// bounded delta chain depth and cross-pack cycle tracking.
GitObject read_pack_object_at_offset(
    std::span<const uint8_t> pack,
    uint64_t offset,
    const ExternalObjectReader& read_external = nullptr,
    size_t depth = 0,
    std::unordered_set<std::string>* visited_oids = nullptr
);

// Validates a v2 IDX buffer against a PACK buffer and its independent inspection.
// Throws S3_GIT_FORMAT_UNSUPPORTED on 64-bit IDX offsets and S3_PACK_INVALID on corruption.
void validate_pack_index(
    std::span<const uint8_t> pack,
    std::span<const uint8_t> index,
    const PackInspection& inspection,
    bool pack_checksum_verified = false
);

// Builds a standard v2 IDX file from an inspected PACK buffer.
std::vector<uint8_t> build_pack_index_v2(const PackInspection& inspection);

// Child OIDs referenced by a commit or tree object.
std::vector<ChildEntry> child_entries_of_wire_object(std::string_view type, std::span<const uint8_t> body);

// Parses commit header/author/committer/message metadata.
ParsedCommit parse_commit_object(std::string_view oid, std::span<const uint8_t> body);

// Lists objects reachable from `head_oid` and not in `skip`, children before parents.
std::vector<std::string> list_objects_children_first(
    const std::string& git_dir,
    const std::string& head_oid,
    const std::unordered_set<std::string>& skip
);

// Builds a valid PACK v2 buffer containing the requested OIDs from `git_dir`.
std::vector<uint8_t> build_pack_v2_from_oids(
    const std::string& git_dir,
    const std::vector<std::string>& oids
);

// Resolves the git directory for a repository path (handles `.git` dir, `.git`
// gitdir pointer file, and bare repositories with `HEAD` + `objects`).
std::optional<std::string> locate_git_dir(const std::string& repo_or_git_dir);

// Resolves HEAD (loose refs + packed-refs). Throws SyncGitError on corrupt refs.
HeadResolution resolve_head(const std::string& repo_or_git_dir);

// Inspects a local repository's HEAD, branch, and HEAD commit metadata.
LocalRepoInspection inspect_local_repo(const std::string& repo_dir);

// Walks commit history from HEAD ordered by committer timestamp up to `max_count`
// commits, honoring `<git_dir>/shallow` boundaries.
std::vector<ParsedCommit> read_commit_log(const std::string& repo_dir, size_t max_count);

}  // namespace luker::native::sync_git
