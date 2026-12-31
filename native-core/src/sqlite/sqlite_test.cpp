#include "sqlite_engine.hpp"
#include "luker_native/core_metadata.hpp"
#include "test_harness.hpp"

#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using namespace luker::native::sqlite;

namespace {

struct TempDir {
    fs::path path;
    explicit TempDir(const char* prefix) {
        const auto base = fs::temp_directory_path();
        for (int attempt = 0; attempt < 1000; ++attempt) {
            auto candidate = base / (std::string(prefix) + std::to_string(attempt));
            std::error_code ec;
            if (fs::create_directory(candidate, ec)) {
                path = candidate;
                return;
            }
        }
        throw std::runtime_error("Failed to create temp directory");
    }
    ~TempDir() {
        std::error_code ec;
        fs::remove_all(path, ec);
    }
};

}  // namespace

LUKER_TEST(sqlite_engine_reports_available_and_version) {
    LUKER_EXPECT_TRUE(luker::native::sqlite_engine_available());
    const char* ver = library_version();
    LUKER_EXPECT_TRUE(ver != nullptr && std::strlen(ver) > 0);
}

LUKER_TEST(sqlite_crud_generated_columns_json1_and_fts5) {
    Database db(":memory:");
    LUKER_EXPECT_TRUE(db.is_open());
    LUKER_EXPECT_TRUE(db.is_memory());
    LUKER_EXPECT_FALSE(db.in_transaction());

    db.exec(R"sql(
        CREATE TABLE chats (
            handle TEXT NOT NULL,
            name TEXT NOT NULL,
            header_doc TEXT NOT NULL,
            integrity TEXT GENERATED ALWAYS AS (json_extract(header_doc, '$.chat_metadata.integrity')) STORED,
            PRIMARY KEY (handle, name)
        );
        CREATE VIRTUAL TABLE notes_fts USING fts5(body);
    )sql");

    auto ins = db.prepare("INSERT INTO chats (handle, name, header_doc) VALUES (?, ?, ?)");
    ins->bind_text(1, "u1", 2);
    ins->bind_text(2, "c1", 2);
    const std::string header = R"({"chat_metadata":{"integrity":"tok-42"}})";
    ins->bind_text(3, header.data(), header.size());
    const auto res = ins->run();
    LUKER_EXPECT_EQ(res.changes, 1);

    auto sel = db.prepare("SELECT integrity, octet_length(header_doc) FROM chats WHERE handle = ? AND name = ?");
    sel->bind_text(1, "u1", 2);
    sel->bind_text(2, "c1", 2);
    std::vector<Value> row;
    LUKER_EXPECT_TRUE(sel->step_row(row));
    LUKER_EXPECT_EQ(std::get<std::string>(row[0]), std::string("tok-42"));
    LUKER_EXPECT_EQ(std::get<int64_t>(row[1]), static_cast<int64_t>(header.size()));
    LUKER_EXPECT_FALSE(sel->step_row(row));

    db.exec("INSERT INTO notes_fts(body) VALUES ('hello native sqlite fts5 engine')");
    auto fts = db.prepare("SELECT body FROM notes_fts WHERE notes_fts MATCH 'fts5'");
    LUKER_EXPECT_TRUE(fts->step_row(row));
    LUKER_EXPECT_EQ(std::get<std::string>(row[0]), std::string("hello native sqlite fts5 engine"));

    db.close();
    LUKER_EXPECT_FALSE(db.is_open());
    // Idempotent close
    db.close();
}

LUKER_TEST(sqlite_extended_error_codes_and_readonly_file_must_exist) {
    TempDir tmp("luker-sqlite-test-");
    const auto missing_path = (tmp.path / "missing.sqlite").string();

    bool caught_missing = false;
    try {
        Database db(missing_path, OpenOptions{.readonly = false, .file_must_exist = true});
    } catch (const SqliteError& err) {
        caught_missing = true;
        LUKER_EXPECT_EQ(err.code(), std::string("SQLITE_CANTOPEN"));
    }
    LUKER_EXPECT_TRUE(caught_missing);

    const auto corrupt_path = (tmp.path / "corrupt.sqlite").string();
    {
        std::ofstream f(corrupt_path, std::ios::binary);
        f << "not a valid sqlite file payload";
    }

    bool caught_notadb = false;
    try {
        Database db(corrupt_path, OpenOptions{.readonly = true, .file_must_exist = true});
        db.exec("PRAGMA integrity_check;");
    } catch (const SqliteError& err) {
        caught_notadb = true;
        LUKER_EXPECT_EQ(err.code(), std::string("SQLITE_NOTADB"));
    }
    LUKER_EXPECT_TRUE(caught_notadb);

    Database mem(":memory:");
    mem.exec(R"sql(
        CREATE TABLE parents (id INTEGER PRIMARY KEY);
        CREATE TABLE children (
            id INTEGER PRIMARY KEY,
            parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
            slug TEXT UNIQUE
        );
        INSERT INTO parents (id) VALUES (1);
        INSERT INTO children (id, parent_id, slug) VALUES (10, 1, 'alpha');
    )sql");

    bool caught_unique = false;
    try {
        mem.exec("INSERT INTO children (id, parent_id, slug) VALUES (11, 1, 'alpha');");
    } catch (const SqliteError& err) {
        caught_unique = true;
        LUKER_EXPECT_EQ(err.code(), std::string("SQLITE_CONSTRAINT_UNIQUE"));
    }
    LUKER_EXPECT_TRUE(caught_unique);

    bool caught_fk = false;
    try {
        mem.exec("INSERT INTO children (id, parent_id, slug) VALUES (12, 999, 'beta');");
    } catch (const SqliteError& err) {
        caught_fk = true;
        LUKER_EXPECT_EQ(err.code(), std::string("SQLITE_CONSTRAINT_FOREIGNKEY"));
    }
    LUKER_EXPECT_TRUE(caught_fk);
}

LUKER_TEST(sqlite_transactions_and_online_backup) {
    TempDir tmp("luker-sqlite-backup-");
    const auto src_path = (tmp.path / "src.sqlite").string();
    const auto dst_path = (tmp.path / "dst.sqlite").string();

    {
        Database src(src_path);
        src.exec("PRAGMA journal_mode = WAL;");
        src.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v BLOB);");

        src.exec("BEGIN IMMEDIATE;");
        LUKER_EXPECT_TRUE(src.in_transaction());
        auto ins = src.prepare("INSERT INTO kv (k, v) VALUES (?, ?)");
        const std::vector<uint8_t> payload = {0x00, 0x01, 0xfe, 0xff};
        ins->bind_text(1, "bin", 3);
        ins->bind_blob(2, payload.data(), payload.size());
        ins->run();
        src.exec("COMMIT;");
        LUKER_EXPECT_FALSE(src.in_transaction());

        const auto backup = src.backup_to(dst_path, 4);
        LUKER_EXPECT_TRUE(backup.total_pages > 0);
        LUKER_EXPECT_EQ(backup.remaining_pages, 0);
        src.close();
    }

    {
        Database dst(dst_path, OpenOptions{.readonly = true, .file_must_exist = true});
        auto sel = dst.prepare("SELECT v FROM kv WHERE k = ?");
        sel->bind_text(1, "bin", 3);
        std::vector<Value> row;
        LUKER_EXPECT_TRUE(sel->step_row(row));
        const auto& blob = std::get<std::vector<uint8_t>>(row[0]);
        LUKER_EXPECT_EQ(blob.size(), static_cast<size_t>(4));
        LUKER_EXPECT_EQ(blob[0], static_cast<uint8_t>(0x00));
        LUKER_EXPECT_EQ(blob[3], static_cast<uint8_t>(0xff));
    }
}

LUKER_TEST(sqlite_rejects_embedded_nul_and_busy_close) {
    Database db(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t (id) VALUES (1);");

    const std::string nul_sql("SELECT 1;\0DROP TABLE t;", 23);
    bool caught_exec_nul = false;
    try {
        db.exec(nul_sql);
    } catch (const SqliteError&) {
        caught_exec_nul = true;
    }
    LUKER_EXPECT_TRUE(caught_exec_nul);

    bool caught_prep_nul = false;
    try {
        db.prepare(nul_sql);
    } catch (const SqliteError&) {
        caught_prep_nul = true;
    }
    LUKER_EXPECT_TRUE(caught_prep_nul);

    auto stmt = db.prepare("SELECT id FROM t");
    stmt->set_busy(true);
    bool caught_busy_close = false;
    try {
        db.close();
    } catch (const std::logic_error&) {
        caught_busy_close = true;
    }
    LUKER_EXPECT_TRUE(caught_busy_close);
    LUKER_EXPECT_TRUE(db.is_open());

    stmt->set_busy(false);
    db.close();
    LUKER_EXPECT_FALSE(db.is_open());
}

int main() {
    return luker::test::run_all();
}
