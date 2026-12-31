#include "jsonl_engine.hpp"
#include "luker_native/core_metadata.hpp"
#include "luker_native/platform_fs.hpp"
#include "test_harness.hpp"

#include <cstdio>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

namespace {

using namespace luker::native::json;

struct TempDirGuard {
    std::filesystem::path dir;
    TempDirGuard() {
        auto base = std::filesystem::temp_directory_path();
        for (int i = 0; i < 1000; ++i) {
            auto candidate = base / ("luker-json-test-" + std::to_string(std::rand()) + "-" + std::to_string(i));
            std::error_code ec;
            if (std::filesystem::create_directory(candidate, ec)) {
                dir = candidate;
                return;
            }
        }
        throw std::runtime_error("Failed to create temp dir");
    }
    ~TempDirGuard() {
        std::error_code ec;
        std::filesystem::remove_all(dir, ec);
    }
    std::string write_file(const std::string& name, const std::string& content) const {
        auto p = dir / name;
        std::ofstream out(p, std::ios::binary);
        out.write(content.data(), static_cast<std::streamsize>(content.size()));
        out.close();
        return p.string();
    }
};

}  // namespace

LUKER_TEST(json_engine_reports_available) {
    LUKER_EXPECT_TRUE(luker::native::json_engine_available());
    LUKER_EXPECT_TRUE(luker::native::get_engine_capabilities().json);
}

LUKER_TEST(inspect_handles_bom_crlf_blank_lines_and_unicode) {
    const std::string content =
        "\xEF\xBB\xBF{\"user_name\":\"用户\",\"character_name\":\"Alice\",\"chat_metadata\":{\"integrity\":\"abc\"}}\r\n"
        "\r\n"
        "{\"name\":\"User\",\"mes\":\"Hello 世界 🌍\",\"send_date\":\"2026-01-01T00:00:00Z\",\"swipes\":[\"a\",\"b\"]}\r\n"
        "\n"
        "\xEF\xBB\xBF{\"name\":\"Alice\",\"mes\":\"Reply \\\"quoted\\\" \\n line\",\"send_date\":\"2026-01-02T00:00:00Z\",\"extra\":{\"gen_id\":\"g1\"}}\r\n";

    JsonlInspectResult res;
    JsonlError err;
    LUKER_EXPECT_TRUE(inspect_jsonl_buffer(content.data(), content.size(), &res, &err));
    LUKER_EXPECT_EQ(res.message_count, static_cast<size_t>(2));
    LUKER_EXPECT_TRUE(res.has_last_message);
    LUKER_EXPECT_EQ(res.byte_size, content.size());
    LUKER_EXPECT_TRUE(res.header_json.find("\"integrity\":\"abc\"") != std::string::npos);
    LUKER_EXPECT_TRUE(res.last_message_json.find("\"gen_id\":\"g1\"") != std::string::npos);
    LUKER_EXPECT_EQ(res.first_line_bytes, res.header_json.size());
    LUKER_EXPECT_EQ(res.serialized_bytes, res.first_line_bytes + res.body_bytes + 2);
}

LUKER_TEST(inspect_header_only_chat) {
    const std::string content = "{\"chat_metadata\":{\"note\":\"only header\"}}\n";
    JsonlInspectResult res;
    JsonlError err;
    LUKER_EXPECT_TRUE(inspect_jsonl_buffer(content.data(), content.size(), &res, &err));
    LUKER_EXPECT_EQ(res.message_count, static_cast<size_t>(0));
    LUKER_EXPECT_FALSE(res.has_last_message);
    LUKER_EXPECT_EQ(res.last_message_json, std::string(""));
    LUKER_EXPECT_EQ(res.serialized_bytes, res.first_line_bytes);
}

LUKER_TEST(inspect_rejects_empty_non_object_header_and_corrupt_lines_with_line_number) {
    JsonlInspectResult res;
    JsonlError err;

    const std::string empty = "";
    LUKER_EXPECT_FALSE(inspect_jsonl_buffer(empty.data(), empty.size(), &res, &err));
    LUKER_EXPECT_EQ(static_cast<int>(err.code), static_cast<int>(JsonlErrorCode::EmptyFile));

    const std::string arr_header = "[1,2,3]\n";
    LUKER_EXPECT_FALSE(inspect_jsonl_buffer(arr_header.data(), arr_header.size(), &res, &err));
    LUKER_EXPECT_EQ(static_cast<int>(err.code), static_cast<int>(JsonlErrorCode::HeaderNotObject));
    LUKER_EXPECT_EQ(err.line, static_cast<size_t>(1));

    const std::string bad_line3 =
        "{\"chat_metadata\":{}}\n"
        "{\"mes\":\"ok\"}\n"
        "{\"mes\": broken}\n";
    LUKER_EXPECT_FALSE(inspect_jsonl_buffer(bad_line3.data(), bad_line3.size(), &res, &err));
    LUKER_EXPECT_EQ(static_cast<int>(err.code), static_cast<int>(JsonlErrorCode::ParseError));
    LUKER_EXPECT_EQ(err.line, static_cast<size_t>(3));
    LUKER_EXPECT_TRUE(err.message.find("line 3") != std::string::npos);

    // Trailing garbage after a valid object must also fail strictly.
    const std::string trailing = "{\"chat_metadata\":{}} {\"extra\":1}\n";
    LUKER_EXPECT_FALSE(inspect_jsonl_buffer(trailing.data(), trailing.size(), &res, &err));
    LUKER_EXPECT_EQ(static_cast<int>(err.code), static_cast<int>(JsonlErrorCode::ParseError));
    LUKER_EXPECT_EQ(err.line, static_cast<size_t>(1));
}

LUKER_TEST(read_range_supports_positive_negative_and_count_slices) {
    std::string content = "{\"chat_metadata\":{}}\n";
    for (int i = 0; i < 10; ++i) {
        content += "{\"seq\":" + std::to_string(i) + ",\"mes\":\"msg-" + std::to_string(i) + "\"}\n";
    }

    std::vector<std::string> out;
    JsonlError err;

    LUKER_EXPECT_TRUE(read_jsonl_range_buffer(content.data(), content.size(), 7, false, 0, &out, &err));
    LUKER_EXPECT_EQ(out.size(), static_cast<size_t>(3));
    LUKER_EXPECT_TRUE(out[0].find("msg-7") != std::string::npos);
    LUKER_EXPECT_TRUE(out[2].find("msg-9") != std::string::npos);

    LUKER_EXPECT_TRUE(read_jsonl_range_buffer(content.data(), content.size(), -3, false, 0, &out, &err));
    LUKER_EXPECT_EQ(out.size(), static_cast<size_t>(3));
    LUKER_EXPECT_TRUE(out[0].find("msg-7") != std::string::npos);

    LUKER_EXPECT_TRUE(read_jsonl_range_buffer(content.data(), content.size(), 2, true, 3, &out, &err));
    LUKER_EXPECT_EQ(out.size(), static_cast<size_t>(3));
    LUKER_EXPECT_TRUE(out[0].find("msg-2") != std::string::npos);
    LUKER_EXPECT_TRUE(out[2].find("msg-4") != std::string::npos);

    LUKER_EXPECT_TRUE(read_jsonl_range_buffer(content.data(), content.size(), -100, true, 2, &out, &err));
    LUKER_EXPECT_EQ(out.size(), static_cast<size_t>(2));
    LUKER_EXPECT_TRUE(out[0].find("msg-0") != std::string::npos);

    LUKER_EXPECT_TRUE(read_jsonl_range_buffer(content.data(), content.size(), 50, false, 0, &out, &err));
    LUKER_EXPECT_EQ(out.size(), static_cast<size_t>(0));
}

LUKER_TEST(read_by_seq_and_find_gen_ids) {
    const std::string content =
        "{\"chat_metadata\":{}}\n"
        "{\"mes\":\"m0\",\"extra\":{\"gen_id\":\"g0\",\"luker_generation_id\":\" lg0 \"}}\n"
        "{\"mes\":\"m1\",\"extra\":{\"gen_id\":\"g1\"}}\n"
        "{\"mes\":\"m2\",\"extra\":{\"luker_generation_id\":\"lg2\"}}\n";

    std::vector<JsonlSeqMessage> seq_out;
    JsonlError err;
    LUKER_EXPECT_TRUE(read_jsonl_by_seq_buffer(content.data(), content.size(), {2, 0, 99}, &seq_out, &err));
    LUKER_EXPECT_EQ(seq_out.size(), static_cast<size_t>(2));
    LUKER_EXPECT_EQ(seq_out[0].seq, static_cast<size_t>(0));
    LUKER_EXPECT_EQ(seq_out[1].seq, static_cast<size_t>(2));

    JsonlGenIdMatchResult gen_out;
    LUKER_EXPECT_TRUE(find_gen_ids_buffer(
        content.data(),
        content.size(),
        {"g1", "missing"},
        {"lg0", "lg2", "nope"},
        &gen_out,
        &err));
    LUKER_EXPECT_EQ(gen_out.matched_gen_ids.size(), static_cast<size_t>(1));
    LUKER_EXPECT_EQ(gen_out.matched_gen_ids[0], std::string("g1"));
    LUKER_EXPECT_EQ(gen_out.matched_luker_gen_ids.size(), static_cast<size_t>(2));
}

LUKER_TEST(search_single_file_and_batch_async_with_unicode_swipes_and_fragments) {
    TempDirGuard tmp;
    const std::string f1 = tmp.write_file("chat1.jsonl",
        "{\"chat_metadata\":{}}\n"
        "{\"name\":\"User\",\"mes\":\"Do you like ELEPHANTS and Привет?\",\"send_date\":\"2026-01-01\"}\n"
        "{\"name\":\"Alice\",\"mes\":\"Yes, 大象 are wonderful!\",\"send_date\":\"2026-01-02\",\"swipes\":[\"alt\",\"hidden DRAGON swipe\"]}\n");
    const std::string f2 = tmp.write_file("chat2.jsonl",
        "{\"chat_metadata\":{}}\n"
        "{\"name\":\"Bob\",\"mes\":\"No match here\",\"send_date\":\"2026-01-03\"}\n");
    const std::string f3 = tmp.write_file("corrupt.jsonl",
        "{\"chat_metadata\":{}}\n"
        "{bad json\n");

    JsonlSearchResult r1;
    JsonlError err;
    JsonlSearchOptions opts;
    opts.include_swipes = true;
    opts.include_name = true;

    // Case-insensitive Cyrillic + ASCII
    LUKER_EXPECT_TRUE(search_jsonl_file(f1, "привет", opts, &r1, &err));
    LUKER_EXPECT_EQ(r1.matches.size(), static_cast<size_t>(1));
    LUKER_EXPECT_EQ(r1.matches[0].seq, static_cast<size_t>(0));
    LUKER_EXPECT_EQ(r1.matches[0].matched_field, std::string("mes"));

    // Swipe search
    LUKER_EXPECT_TRUE(search_jsonl_file(f1, "dragon", opts, &r1, &err));
    LUKER_EXPECT_EQ(r1.matches.size(), static_cast<size_t>(1));
    LUKER_EXPECT_EQ(r1.matches[0].matched_field, std::string("swipe"));
    LUKER_EXPECT_EQ(r1.matches[0].swipe_index, static_cast<int64_t>(1));

    // Cross-message fragment search (matchAllFragments)
    JsonlSearchOptions frag_opts;
    frag_opts.match_all_fragments = true;
    LUKER_EXPECT_TRUE(search_jsonl_file(f1, "elephants 大象", frag_opts, &r1, &err));
    LUKER_EXPECT_TRUE(r1.all_fragments_matched);
    LUKER_EXPECT_EQ(r1.completing_seq, static_cast<int64_t>(1));
    LUKER_EXPECT_EQ(r1.last_message_send_date, std::string("2026-01-02"));

    // Batch search reports per-file structured errors without aborting others
    auto batch = search_jsonl_files({f1, f2, f3}, "elephants", frag_opts);
    LUKER_EXPECT_EQ(batch.size(), static_cast<size_t>(3));
    LUKER_EXPECT_TRUE(batch[0].ok);
    LUKER_EXPECT_TRUE(batch[0].result.all_fragments_matched);
    LUKER_EXPECT_TRUE(batch[1].ok);
    LUKER_EXPECT_FALSE(batch[1].result.all_fragments_matched);
    LUKER_EXPECT_FALSE(batch[2].ok);
    LUKER_EXPECT_EQ(static_cast<int>(batch[2].error.code), static_cast<int>(JsonlErrorCode::ParseError));
    LUKER_EXPECT_EQ(batch[2].error.line, static_cast<size_t>(2));
}

LUKER_TEST(parse_jsonl_lines_validates_and_normalizes) {
    const std::string raw = "\xEF\xBB\xBF{\"a\":1}\r\n   \r\n{\"b\":2}\n";
    std::vector<std::string> lines;
    JsonlError err;

    // Default strict mode rejects whitespace-only line
    JsonlParseOptions strict_opts;
    LUKER_EXPECT_FALSE(parse_jsonl_lines(raw.data(), raw.size(), strict_opts, &lines, &err));
    LUKER_EXPECT_EQ(err.line, static_cast<size_t>(2));

    // With skip_whitespace_lines=true, parses cleanly
    JsonlParseOptions skip_opts;
    skip_opts.skip_whitespace_lines = true;
    LUKER_EXPECT_TRUE(parse_jsonl_lines(raw.data(), raw.size(), skip_opts, &lines, &err));
    LUKER_EXPECT_EQ(lines.size(), static_cast<size_t>(2));
    LUKER_EXPECT_EQ(lines[0], std::string("{\"a\":1}"));
    LUKER_EXPECT_EQ(lines[1], std::string("{\"b\":2}"));
}

LUKER_TEST(inspect_rejects_non_regular_files_and_supports_unicode_paths_and_casefolding) {
    TempDirGuard tmp;
    const auto dir_utf8 = luker::native::platform::fs_path_to_utf8(tmp.dir);
    JsonlInspectResult res;
    JsonlError err;

    // Direct directory read must be rejected on every OS (including Windows).
    LUKER_EXPECT_FALSE(inspect_jsonl_file(dir_utf8, &res, &err));
    LUKER_EXPECT_EQ(static_cast<int>(err.code), static_cast<int>(JsonlErrorCode::NotRegularFile));
    LUKER_EXPECT_EQ(
        std::string(jsonl_error_code_name(err.code)),
        std::string("LUKER_JSONL_NOT_REGULAR_FILE"));

    // Non-ASCII UTF-8 file path + Vietnamese & Greek final-sigma case-folding
    const auto unicode_path = tmp.dir / luker::native::platform::utf8_to_fs_path("对话-TiếngViệt.jsonl");
    const std::string payload =
        "{\"chat_metadata\":{}}\n"
        "{\"name\":\"User\",\"mes\":\"TIẾNG VIỆT and ὈΔΥΣΣΕΎΣ\",\"send_date\":\"2026-01-01\"}\n";
    {
        std::ofstream out(unicode_path, std::ios::binary);
        out.write(payload.data(), static_cast<std::streamsize>(payload.size()));
    }
    const std::string unicode_path_utf8 = luker::native::platform::fs_path_to_utf8(unicode_path);
    LUKER_EXPECT_TRUE(inspect_jsonl_file(unicode_path_utf8, &res, &err));
    LUKER_EXPECT_EQ(res.message_count, static_cast<size_t>(1));

    JsonlSearchOptions frag_opts;
    frag_opts.match_all_fragments = true;
    frag_opts.fragments = {"tiếng", "việt", "ὀδυσσεύς"};
    JsonlSearchResult sres;
    LUKER_EXPECT_TRUE(search_jsonl_file(unicode_path_utf8, "tiếng việt ὀδυσσεύς", frag_opts, &sres, &err));
    LUKER_EXPECT_TRUE(sres.all_fragments_matched);

#if !defined(_WIN32)
    const auto symlink_path = tmp.dir / "link.jsonl";
    std::filesystem::create_symlink(unicode_path, symlink_path);
    err = JsonlError{};
    LUKER_EXPECT_FALSE(inspect_jsonl_file(symlink_path.string(), &res, &err));
    LUKER_EXPECT_EQ(static_cast<int>(err.code), static_cast<int>(JsonlErrorCode::NotRegularFile));
#endif
}

int main() {
    return luker::test::run_all();
}
