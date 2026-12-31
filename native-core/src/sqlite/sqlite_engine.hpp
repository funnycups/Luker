#pragma once

#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace luker::native::sqlite {

using Value = std::variant<std::monostate, int64_t, double, std::string, std::vector<uint8_t>>;

struct OpenOptions {
    bool readonly = false;
    bool file_must_exist = false;
    int timeout_ms = 5000;
};

struct RunResult {
    int64_t changes = 0;
    int64_t last_insert_rowid = 0;
};

struct BackupResult {
    int total_pages = 0;
    int remaining_pages = 0;
};

class SqliteError : public std::runtime_error {
public:
    SqliteError(int rc, std::string code, std::string message)
        : std::runtime_error(std::move(message)), rc_(rc), code_(std::move(code)) {}

    int rc() const noexcept { return rc_; }
    const std::string& code() const noexcept { return code_; }

private:
    int rc_;
    std::string code_;
};

std::string error_code_name(int extended_rc);
const char* library_version() noexcept;

struct DatabaseState;
class Statement;

class Database {
public:
    Database(std::string filename, OpenOptions options = {});
    ~Database();

    Database(const Database&) = delete;
    Database& operator=(const Database&) = delete;
    Database(Database&&) noexcept = default;
    Database& operator=(Database&&) noexcept = default;

    bool is_open() const noexcept;
    bool is_readonly() const noexcept;
    bool is_memory() const noexcept;
    bool in_transaction() const noexcept;
    const std::string& name() const noexcept;

    void exec(std::string_view sql);
    std::shared_ptr<Statement> prepare(std::string_view sql);
    void sync_timeout_from_db() noexcept;
    BackupResult backup_to(const std::string& dest_path, int pages_per_step = 100);
    void close();

    // Shared state accessor for asynchronous operations (e.g. off-thread backup).
    std::shared_ptr<DatabaseState> state() const noexcept { return state_; }

private:
    std::shared_ptr<DatabaseState> state_;
};

class Statement {
public:
    Statement(std::shared_ptr<DatabaseState> db_state, void* raw_stmt, std::string source);
    ~Statement();

    Statement(const Statement&) = delete;
    Statement& operator=(const Statement&) = delete;

    bool is_open() const noexcept;
    bool returns_data() const noexcept;
    bool is_readonly() const noexcept;
    bool is_busy() const noexcept { return busy_; }
    void set_busy(bool busy) noexcept { busy_ = busy; }
    const std::string& source() const noexcept { return source_; }

    int bind_parameter_count() const;
    const char* bind_parameter_name(int index_1based) const;
    int bind_parameter_index(const char* name) const;
    int column_count() const;
    std::vector<std::string> column_names() const;

    void clear_bindings();
    void reset();
    void bind_null(int index_1based);
    void bind_int64(int index_1based, int64_t value);
    void bind_double(int index_1based, double value);
    void bind_text(int index_1based, const char* data, size_t len);
    void bind_blob(int index_1based, const void* data, size_t len);
    void bind_value(int index_1based, const Value& value);

    RunResult run();
    bool step_row(std::vector<Value>& out_values);

    // Invoked by DatabaseState::close() while holding lifecycle_mutex.
    void detach_and_finalize_locked() noexcept;

private:
    void assert_open() const;

    std::shared_ptr<DatabaseState> db_state_;
    void* raw_stmt_;
    std::string source_;
    bool busy_ = false;
};

BackupResult backup_database_state(
    const std::shared_ptr<DatabaseState>& state,
    const std::string& dest_path,
    int pages_per_step = 100
);

}  // namespace luker::native::sqlite
