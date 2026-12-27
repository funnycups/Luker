#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace luker::native::json {

enum class JsonlErrorCode {
    Ok = 0,
    IoError,
    NotFound,
    NotRegularFile,
    EmptyFile,
    HeaderNotObject,
    ParseError,
    InvalidArgument,
};

struct JsonlError {
    JsonlErrorCode code = JsonlErrorCode::Ok;
    int errno_value = 0;
    size_t line = 0;  // 1-based line number when applicable
    std::string message;
};

const char* jsonl_error_code_name(JsonlErrorCode code) noexcept;

struct JsonlInspectResult {
    std::string header_json;
    size_t message_count = 0;
    bool has_last_message = false;
    std::string last_message_json;
    size_t byte_size = 0;
    size_t first_line_bytes = 0;
    size_t body_bytes = 0;
    size_t serialized_bytes = 0;
};

struct JsonlSeqMessage {
    size_t seq = 0;
    std::string json;
};

struct JsonlGenIdMatchResult {
    std::vector<std::string> matched_gen_ids;
    std::vector<std::string> matched_luker_gen_ids;
};

struct JsonlSearchOptions {
    bool include_swipes = false;
    bool include_name = false;
    bool match_all_fragments = false;
    std::vector<std::string> fragments;
};

struct JsonlSearchMatch {
    size_t seq = 0;
    std::string mes;
    std::string name;
    std::string send_date;
    std::string matched_field;
    int64_t swipe_index = -1;
};

struct JsonlSearchResult {
    std::string file_path;
    size_t message_count = 0;
    size_t byte_size = 0;
    size_t serialized_bytes = 0;
    bool has_last_message = false;
    std::string last_message_mes;
    bool last_message_send_date_is_number = false;
    double last_message_send_date_number = 0.0;
    std::string last_message_send_date;
    bool all_fragments_matched = false;
    int64_t completing_seq = -1;
    std::string completing_message;
    std::vector<JsonlSearchMatch> matches;
};

struct JsonlBatchSearchEntry {
    bool ok = false;
    std::string file_path;
    JsonlError error;
    JsonlSearchResult result;
};

struct JsonlParseOptions {
    bool skip_whitespace_lines = false;
    bool require_header_object = false;
};

bool inspect_jsonl_buffer(
    const char* data,
    size_t len,
    JsonlInspectResult* out,
    JsonlError* err);

bool inspect_jsonl_file(
    const std::string& file_path,
    JsonlInspectResult* out,
    JsonlError* err);

bool read_jsonl_range_buffer(
    const char* data,
    size_t len,
    int64_t from_seq,
    bool has_count,
    int64_t count,
    std::vector<std::string>* out,
    JsonlError* err);

bool read_jsonl_range_file(
    const std::string& file_path,
    int64_t from_seq,
    bool has_count,
    int64_t count,
    std::vector<std::string>* out,
    JsonlError* err);

bool read_jsonl_by_seq_buffer(
    const char* data,
    size_t len,
    const std::vector<size_t>& seqs,
    std::vector<JsonlSeqMessage>* out,
    JsonlError* err);

bool read_jsonl_by_seq_file(
    const std::string& file_path,
    const std::vector<size_t>& seqs,
    std::vector<JsonlSeqMessage>* out,
    JsonlError* err);

bool find_gen_ids_buffer(
    const char* data,
    size_t len,
    const std::vector<std::string>& gen_ids,
    const std::vector<std::string>& luker_gen_ids,
    JsonlGenIdMatchResult* out,
    JsonlError* err);

bool search_jsonl_buffer(
    const char* data,
    size_t len,
    std::string_view query,
    const JsonlSearchOptions& options,
    JsonlSearchResult* out,
    JsonlError* err);

bool search_jsonl_file(
    const std::string& file_path,
    std::string_view query,
    const JsonlSearchOptions& options,
    JsonlSearchResult* out,
    JsonlError* err);

std::vector<JsonlBatchSearchEntry> search_jsonl_files(
    const std::vector<std::string>& file_paths,
    std::string_view query,
    const JsonlSearchOptions& options);

bool parse_jsonl_lines(
    const char* data,
    size_t len,
    const JsonlParseOptions& options,
    std::vector<std::string>* out,
    JsonlError* err);

}  // namespace luker::native::json
