#include "sqlite_engine.hpp"
#include "luker_native/core_metadata.hpp"

#include "sqlite3.h"

#include <chrono>
#include <condition_variable>
#include <cstring>
#include <mutex>
#include <unordered_set>

namespace luker::native {

bool sqlite_engine_available() noexcept {
    return true;
}

}  // namespace luker::native

namespace luker::native::sqlite {

struct DatabaseState {
    std::mutex lifecycle_mutex;
    std::condition_variable backup_cv;
    sqlite3* db = nullptr;
    int active_backups = 0;
    std::unordered_set<Statement*> statements;
    std::string name;
    bool readonly = false;
    bool memory = false;
    int timeout_ms = 5000;

    ~DatabaseState() {
        close_internal(true);
    }

    void close_internal(bool suppress_errors) {
        std::unique_lock<std::mutex> lock(lifecycle_mutex);
        backup_cv.wait(lock, [this]() { return active_backups == 0; });
        if (db == nullptr) {
            return;
        }
        if (!suppress_errors) {
            for (Statement* stmt : statements) {
                if (stmt->is_busy()) {
                    throw std::logic_error("This database connection is busy executing a query");
                }
            }
        }
        for (Statement* stmt : statements) {
            stmt->detach_and_finalize_locked();
        }
        statements.clear();

        sqlite3* handle = db;
        int rc = sqlite3_close(handle);
        if (rc != SQLITE_OK) {
            if (suppress_errors) {
                sqlite3_close_v2(handle);
                db = nullptr;
                return;
            }
            const int err_rc = sqlite3_extended_errcode(handle);
            std::string msg = sqlite3_errmsg(handle);
            throw SqliteError(err_rc != SQLITE_OK ? err_rc : rc, error_code_name(err_rc != SQLITE_OK ? err_rc : rc), std::move(msg));
        }
        db = nullptr;
    }
};

namespace {

SqliteError make_db_error(sqlite3* db, int fallback_rc) {
    int rc = fallback_rc;
    std::string msg;
    if (db != nullptr) {
        const int ext = sqlite3_extended_errcode(db);
        if (ext != SQLITE_OK) {
            rc = ext;
        }
        const char* raw_msg = sqlite3_errmsg(db);
        if (raw_msg != nullptr && raw_msg[0] != '\0') {
            msg = raw_msg;
        }
    }
    if (msg.empty()) {
        const char* errstr = sqlite3_errstr(rc);
        msg = errstr != nullptr ? errstr : "SQLite error";
    }
    return SqliteError(rc, error_code_name(rc), std::move(msg));
}

// Advances past ASCII whitespace and SQL comments (`-- ...` and `/* ... */`).
const char* skip_sql_trivia(const char* ptr, const char* end) {
    while (ptr < end) {
        const unsigned char ch = static_cast<unsigned char>(*ptr);
        if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' || ch == '\f' || ch == '\v') {
            ++ptr;
            continue;
        }
        if (ch == '-' && (ptr + 1) < end && ptr[1] == '-') {
            ptr += 2;
            while (ptr < end && *ptr != '\n') {
                ++ptr;
            }
            continue;
        }
        if (ch == '/' && (ptr + 1) < end && ptr[1] == '*') {
            ptr += 2;
            while ((ptr + 1) < end && !(ptr[0] == '*' && ptr[1] == '/')) {
                ++ptr;
            }
            if ((ptr + 1) < end) {
                ptr += 2;
            } else {
                ptr = end;
            }
            continue;
        }
        break;
    }
    return ptr;
}

Value read_column_value(sqlite3_stmt* stmt, int col) {
    switch (sqlite3_column_type(stmt, col)) {
        case SQLITE_NULL:
            return std::monostate{};
        case SQLITE_INTEGER:
            return static_cast<int64_t>(sqlite3_column_int64(stmt, col));
        case SQLITE_FLOAT:
            return sqlite3_column_double(stmt, col);
        case SQLITE_TEXT: {
            const unsigned char* text = sqlite3_column_text(stmt, col);
            const int bytes = sqlite3_column_bytes(stmt, col);
            if (text == nullptr || bytes <= 0) {
                return std::string{};
            }
            return std::string(reinterpret_cast<const char*>(text), static_cast<size_t>(bytes));
        }
        case SQLITE_BLOB: {
            const void* blob = sqlite3_column_blob(stmt, col);
            const int bytes = sqlite3_column_bytes(stmt, col);
            if (blob == nullptr || bytes <= 0) {
                return std::vector<uint8_t>{};
            }
            const auto* begin = static_cast<const uint8_t*>(blob);
            return std::vector<uint8_t>(begin, begin + bytes);
        }
        default:
            return std::monostate{};
    }
}

}  // namespace

const char* library_version() noexcept {
    return sqlite3_libversion();
}

std::string error_code_name(int extended_rc) {
    switch (extended_rc) {
        case SQLITE_ERROR: return "SQLITE_ERROR";
        case SQLITE_ERROR_MISSING_COLLSEQ: return "SQLITE_ERROR_MISSING_COLLSEQ";
        case SQLITE_ERROR_RETRY: return "SQLITE_ERROR_RETRY";
        case SQLITE_ERROR_SNAPSHOT: return "SQLITE_ERROR_SNAPSHOT";
        case SQLITE_INTERNAL: return "SQLITE_INTERNAL";
        case SQLITE_PERM: return "SQLITE_PERM";
        case SQLITE_ABORT: return "SQLITE_ABORT";
        case SQLITE_ABORT_ROLLBACK: return "SQLITE_ABORT_ROLLBACK";
        case SQLITE_BUSY: return "SQLITE_BUSY";
        case SQLITE_BUSY_RECOVERY: return "SQLITE_BUSY_RECOVERY";
        case SQLITE_BUSY_SNAPSHOT: return "SQLITE_BUSY_SNAPSHOT";
        case SQLITE_BUSY_TIMEOUT: return "SQLITE_BUSY_TIMEOUT";
        case SQLITE_LOCKED: return "SQLITE_LOCKED";
        case SQLITE_LOCKED_SHAREDCACHE: return "SQLITE_LOCKED_SHAREDCACHE";
        case SQLITE_LOCKED_VTAB: return "SQLITE_LOCKED_VTAB";
        case SQLITE_NOMEM: return "SQLITE_NOMEM";
        case SQLITE_READONLY: return "SQLITE_READONLY";
        case SQLITE_READONLY_RECOVERY: return "SQLITE_READONLY_RECOVERY";
        case SQLITE_READONLY_CANTLOCK: return "SQLITE_READONLY_CANTLOCK";
        case SQLITE_READONLY_ROLLBACK: return "SQLITE_READONLY_ROLLBACK";
        case SQLITE_READONLY_DBMOVED: return "SQLITE_READONLY_DBMOVED";
        case SQLITE_READONLY_CANTINIT: return "SQLITE_READONLY_CANTINIT";
        case SQLITE_READONLY_DIRECTORY: return "SQLITE_READONLY_DIRECTORY";
        case SQLITE_INTERRUPT: return "SQLITE_INTERRUPT";
        case SQLITE_IOERR: return "SQLITE_IOERR";
        case SQLITE_IOERR_READ: return "SQLITE_IOERR_READ";
        case SQLITE_IOERR_SHORT_READ: return "SQLITE_IOERR_SHORT_READ";
        case SQLITE_IOERR_WRITE: return "SQLITE_IOERR_WRITE";
        case SQLITE_IOERR_FSYNC: return "SQLITE_IOERR_FSYNC";
        case SQLITE_IOERR_DIR_FSYNC: return "SQLITE_IOERR_DIR_FSYNC";
        case SQLITE_IOERR_TRUNCATE: return "SQLITE_IOERR_TRUNCATE";
        case SQLITE_IOERR_FSTAT: return "SQLITE_IOERR_FSTAT";
        case SQLITE_IOERR_UNLOCK: return "SQLITE_IOERR_UNLOCK";
        case SQLITE_IOERR_RDLOCK: return "SQLITE_IOERR_RDLOCK";
        case SQLITE_IOERR_DELETE: return "SQLITE_IOERR_DELETE";
        case SQLITE_IOERR_NOMEM: return "SQLITE_IOERR_NOMEM";
        case SQLITE_IOERR_ACCESS: return "SQLITE_IOERR_ACCESS";
        case SQLITE_IOERR_LOCK: return "SQLITE_IOERR_LOCK";
        case SQLITE_IOERR_CLOSE: return "SQLITE_IOERR_CLOSE";
        case SQLITE_IOERR_SHMOPEN: return "SQLITE_IOERR_SHMOPEN";
        case SQLITE_IOERR_SHMSIZE: return "SQLITE_IOERR_SHMSIZE";
        case SQLITE_IOERR_SHMLOCK: return "SQLITE_IOERR_SHMLOCK";
        case SQLITE_IOERR_SHMMAP: return "SQLITE_IOERR_SHMMAP";
        case SQLITE_IOERR_SEEK: return "SQLITE_IOERR_SEEK";
        case SQLITE_IOERR_DELETE_NOENT: return "SQLITE_IOERR_DELETE_NOENT";
        case SQLITE_IOERR_MMAP: return "SQLITE_IOERR_MMAP";
        case SQLITE_IOERR_GETTEMPPATH: return "SQLITE_IOERR_GETTEMPPATH";
        case SQLITE_IOERR_CORRUPTFS: return "SQLITE_IOERR_CORRUPTFS";
        case SQLITE_CORRUPT: return "SQLITE_CORRUPT";
        case SQLITE_CORRUPT_VTAB: return "SQLITE_CORRUPT_VTAB";
        case SQLITE_CORRUPT_SEQUENCE: return "SQLITE_CORRUPT_SEQUENCE";
        case SQLITE_CORRUPT_INDEX: return "SQLITE_CORRUPT_INDEX";
        case SQLITE_NOTFOUND: return "SQLITE_NOTFOUND";
        case SQLITE_FULL: return "SQLITE_FULL";
        case SQLITE_CANTOPEN: return "SQLITE_CANTOPEN";
        case SQLITE_CANTOPEN_NOTEMPDIR: return "SQLITE_CANTOPEN_NOTEMPDIR";
        case SQLITE_CANTOPEN_ISDIR: return "SQLITE_CANTOPEN_ISDIR";
        case SQLITE_CANTOPEN_FULLPATH: return "SQLITE_CANTOPEN_FULLPATH";
        case SQLITE_CANTOPEN_CONVPATH: return "SQLITE_CANTOPEN_CONVPATH";
        case SQLITE_CANTOPEN_SYMLINK: return "SQLITE_CANTOPEN_SYMLINK";
        case SQLITE_PROTOCOL: return "SQLITE_PROTOCOL";
        case SQLITE_EMPTY: return "SQLITE_EMPTY";
        case SQLITE_SCHEMA: return "SQLITE_SCHEMA";
        case SQLITE_TOOBIG: return "SQLITE_TOOBIG";
        case SQLITE_CONSTRAINT: return "SQLITE_CONSTRAINT";
        case SQLITE_CONSTRAINT_CHECK: return "SQLITE_CONSTRAINT_CHECK";
        case SQLITE_CONSTRAINT_COMMITHOOK: return "SQLITE_CONSTRAINT_COMMITHOOK";
        case SQLITE_CONSTRAINT_FOREIGNKEY: return "SQLITE_CONSTRAINT_FOREIGNKEY";
        case SQLITE_CONSTRAINT_FUNCTION: return "SQLITE_CONSTRAINT_FUNCTION";
        case SQLITE_CONSTRAINT_NOTNULL: return "SQLITE_CONSTRAINT_NOTNULL";
        case SQLITE_CONSTRAINT_PRIMARYKEY: return "SQLITE_CONSTRAINT_PRIMARYKEY";
        case SQLITE_CONSTRAINT_TRIGGER: return "SQLITE_CONSTRAINT_TRIGGER";
        case SQLITE_CONSTRAINT_UNIQUE: return "SQLITE_CONSTRAINT_UNIQUE";
        case SQLITE_CONSTRAINT_VTAB: return "SQLITE_CONSTRAINT_VTAB";
        case SQLITE_CONSTRAINT_ROWID: return "SQLITE_CONSTRAINT_ROWID";
        case SQLITE_CONSTRAINT_PINNED: return "SQLITE_CONSTRAINT_PINNED";
        case SQLITE_CONSTRAINT_DATATYPE: return "SQLITE_CONSTRAINT_DATATYPE";
        case SQLITE_MISMATCH: return "SQLITE_MISMATCH";
        case SQLITE_MISUSE: return "SQLITE_MISUSE";
        case SQLITE_NOLFS: return "SQLITE_NOLFS";
        case SQLITE_AUTH: return "SQLITE_AUTH";
        case SQLITE_FORMAT: return "SQLITE_FORMAT";
        case SQLITE_RANGE: return "SQLITE_RANGE";
        case SQLITE_NOTADB: return "SQLITE_NOTADB";
        case SQLITE_NOTICE: return "SQLITE_NOTICE";
        case SQLITE_WARNING: return "SQLITE_WARNING";
        default: {
            const int primary = extended_rc & 0xff;
            if (primary != extended_rc) {
                return error_code_name(primary);
            }
            return "SQLITE_ERROR_" + std::to_string(extended_rc);
        }
    }
}

Database::Database(std::string filename, OpenOptions options)
    : state_(std::make_shared<DatabaseState>()) {
    const bool is_memory = filename.empty() || filename == ":memory:";
    if (options.readonly && is_memory) {
        throw SqliteError(SQLITE_MISUSE, "SQLITE_MISUSE", "Cannot open an in-memory database in readonly mode");
    }

    int flags = 0;
    if (options.readonly) {
        flags = SQLITE_OPEN_READONLY;
    } else if (options.file_must_exist && !is_memory) {
        flags = SQLITE_OPEN_READWRITE;
    } else {
        flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    }

    sqlite3* raw_db = nullptr;
    const int rc = sqlite3_open_v2(filename.c_str(), &raw_db, flags, nullptr);
    if (rc != SQLITE_OK) {
        SqliteError err = make_db_error(raw_db, rc);
        if (raw_db != nullptr) {
            sqlite3_close(raw_db);
        }
        throw err;
    }

    sqlite3_extended_result_codes(raw_db, 1);
    sqlite3_busy_timeout(raw_db, options.timeout_ms);

    state_->db = raw_db;
    state_->name = std::move(filename);
    state_->readonly = options.readonly;
    state_->memory = is_memory;
    state_->timeout_ms = options.timeout_ms;
}

Database::~Database() {
    if (state_) {
        state_->close_internal(true);
    }
}

bool Database::is_open() const noexcept {
    if (!state_) return false;
    std::lock_guard<std::mutex> lock(state_->lifecycle_mutex);
    return state_->db != nullptr;
}

bool Database::is_readonly() const noexcept {
    return state_ ? state_->readonly : false;
}

bool Database::is_memory() const noexcept {
    return state_ ? state_->memory : false;
}

bool Database::in_transaction() const noexcept {
    if (!state_) return false;
    std::lock_guard<std::mutex> lock(state_->lifecycle_mutex);
    return state_->db != nullptr && sqlite3_get_autocommit(state_->db) == 0;
}

const std::string& Database::name() const noexcept {
    static const std::string kEmpty;
    return state_ ? state_->name : kEmpty;
}

void Database::exec(std::string_view sql) {
    if (sql.find('\0') != std::string_view::npos) {
        throw SqliteError(SQLITE_ERROR, "SQLITE_ERROR", "SQL string cannot contain embedded NUL bytes");
    }
    sqlite3* db = nullptr;
    {
        std::lock_guard<std::mutex> lock(state_->lifecycle_mutex);
        db = state_->db;
    }
    if (db == nullptr) {
        throw SqliteError(SQLITE_MISUSE, "SQLITE_MISUSE", "The database connection is not open");
    }

    const char* ptr = sql.data();
    const char* end = ptr + sql.size();
    while (ptr < end) {
        sqlite3_stmt* stmt = nullptr;
        const char* tail = nullptr;
        const int remaining = static_cast<int>(end - ptr);
        int rc = sqlite3_prepare_v2(db, ptr, remaining, &stmt, &tail);
        if (rc != SQLITE_OK) {
            throw make_db_error(db, rc);
        }
        if (stmt != nullptr) {
            while (true) {
                rc = sqlite3_step(stmt);
                if (rc == SQLITE_ROW) {
                    continue;
                }
                if (rc == SQLITE_DONE) {
                    break;
                }
                SqliteError err = make_db_error(db, rc);
                sqlite3_finalize(stmt);
                throw err;
            }
            rc = sqlite3_finalize(stmt);
            if (rc != SQLITE_OK) {
                throw make_db_error(db, rc);
            }
        }
        if (tail == nullptr || tail <= ptr) {
            break;
        }
        ptr = tail;
    }
}

std::shared_ptr<Statement> Database::prepare(std::string_view sql) {
    if (sql.find('\0') != std::string_view::npos) {
        throw SqliteError(SQLITE_ERROR, "SQLITE_ERROR", "SQL string cannot contain embedded NUL bytes");
    }
    std::lock_guard<std::mutex> lock(state_->lifecycle_mutex);
    if (state_->db == nullptr) {
        throw SqliteError(SQLITE_MISUSE, "SQLITE_MISUSE", "The database connection is not open");
    }

    sqlite3_stmt* stmt = nullptr;
    const char* tail = nullptr;
    const int rc = sqlite3_prepare_v2(
        state_->db,
        sql.data(),
        static_cast<int>(sql.size()),
        &stmt,
        &tail
    );
    if (rc != SQLITE_OK) {
        throw make_db_error(state_->db, rc);
    }
    if (stmt == nullptr) {
        throw std::invalid_argument("The supplied SQL string contains no statements");
    }
    if (tail != nullptr) {
        const char* end = sql.data() + sql.size();
        const char* next = skip_sql_trivia(tail, end);
        if (next < end) {
            sqlite3_finalize(stmt);
            throw std::invalid_argument("The supplied SQL string contains more than one statement");
        }
    }

    auto wrapped = std::make_shared<Statement>(state_, stmt, std::string(sql));
    state_->statements.insert(wrapped.get());
    return wrapped;
}

void Database::sync_timeout_from_db() noexcept {
    if (!state_) return;
    std::lock_guard<std::mutex> lock(state_->lifecycle_mutex);
    if (state_->db == nullptr) return;
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(state_->db, "PRAGMA busy_timeout;", -1, &stmt, nullptr) == SQLITE_OK && stmt != nullptr) {
        if (sqlite3_step(stmt) == SQLITE_ROW) {
            const int ms = sqlite3_column_int(stmt, 0);
            if (ms >= 0) {
                state_->timeout_ms = ms;
            }
        }
        sqlite3_finalize(stmt);
    }
}

BackupResult backup_database_state(
    const std::shared_ptr<DatabaseState>& state,
    const std::string& dest_path,
    int pages_per_step
) {
    if (!state) {
        throw SqliteError(SQLITE_MISUSE, "SQLITE_MISUSE", "The database connection is not open");
    }
    sqlite3* src_db = nullptr;
    int timeout_ms = 5000;
    {
        std::lock_guard<std::mutex> lock(state->lifecycle_mutex);
        if (state->db == nullptr) {
            throw SqliteError(SQLITE_MISUSE, "SQLITE_MISUSE", "The database connection is not open");
        }
        src_db = state->db;
        timeout_ms = state->timeout_ms;
        state->active_backups += 1;
    }

    struct BackupGuard {
        std::shared_ptr<DatabaseState> state;
        ~BackupGuard() {
            std::lock_guard<std::mutex> lock(state->lifecycle_mutex);
            state->active_backups -= 1;
            if (state->active_backups == 0) {
                state->backup_cv.notify_all();
            }
        }
    } guard{state};

    sqlite3* dest_db = nullptr;
    int rc = sqlite3_open_v2(
        dest_path.c_str(),
        &dest_db,
        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE,
        nullptr
    );
    if (rc != SQLITE_OK) {
        SqliteError err = make_db_error(dest_db, rc);
        if (dest_db != nullptr) {
            sqlite3_close(dest_db);
        }
        throw err;
    }
    sqlite3_extended_result_codes(dest_db, 1);
    sqlite3_busy_timeout(dest_db, timeout_ms);

    sqlite3_backup* backup = sqlite3_backup_init(dest_db, "main", src_db, "main");
    if (backup == nullptr) {
        SqliteError err = make_db_error(dest_db, sqlite3_extended_errcode(dest_db));
        sqlite3_close(dest_db);
        throw err;
    }

    const int step_pages = pages_per_step > 0 ? pages_per_step : -1;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    int total_pages = 0;
    int remaining_pages = 0;

    while (true) {
        rc = sqlite3_backup_step(backup, step_pages);
        total_pages = sqlite3_backup_pagecount(backup);
        remaining_pages = sqlite3_backup_remaining(backup);
        if (rc == SQLITE_OK) {
            continue;
        }
        if (rc == SQLITE_DONE) {
            break;
        }
        const int primary_rc = rc & 0xFF;
        if (primary_rc == SQLITE_BUSY || primary_rc == SQLITE_LOCKED) {
            if (std::chrono::steady_clock::now() < deadline) {
                sqlite3_sleep(5);
                continue;
            }
        }
        sqlite3_backup_finish(backup);
        SqliteError err = make_db_error(dest_db, rc);
        sqlite3_close(dest_db);
        throw err;
    }

    rc = sqlite3_backup_finish(backup);
    if (rc != SQLITE_OK) {
        SqliteError err = make_db_error(dest_db, rc);
        sqlite3_close(dest_db);
        throw err;
    }

    rc = sqlite3_close(dest_db);
    if (rc != SQLITE_OK) {
        SqliteError err = make_db_error(dest_db, rc);
        sqlite3_close_v2(dest_db);
        throw err;
    }

    return BackupResult{total_pages, remaining_pages};
}

BackupResult Database::backup_to(const std::string& dest_path, int pages_per_step) {
    return backup_database_state(state_, dest_path, pages_per_step);
}

void Database::close() {
    if (state_) {
        state_->close_internal(false);
    }
}

Statement::Statement(std::shared_ptr<DatabaseState> db_state, void* raw_stmt, std::string source)
    : db_state_(std::move(db_state)), raw_stmt_(raw_stmt), source_(std::move(source)) {}

Statement::~Statement() {
    if (!db_state_) {
        return;
    }
    std::lock_guard<std::mutex> lock(db_state_->lifecycle_mutex);
    db_state_->statements.erase(this);
    detach_and_finalize_locked();
}

void Statement::detach_and_finalize_locked() noexcept {
    if (raw_stmt_ != nullptr) {
        sqlite3_finalize(static_cast<sqlite3_stmt*>(raw_stmt_));
        raw_stmt_ = nullptr;
    }
    busy_ = false;
}

bool Statement::is_open() const noexcept {
    return raw_stmt_ != nullptr && db_state_ != nullptr;
}

void Statement::assert_open() const {
    if (raw_stmt_ == nullptr || !db_state_) {
        throw SqliteError(SQLITE_MISUSE, "SQLITE_MISUSE", "The database connection is not open");
    }
}

bool Statement::returns_data() const noexcept {
    if (raw_stmt_ == nullptr) return false;
    return sqlite3_column_count(static_cast<sqlite3_stmt*>(raw_stmt_)) > 0;
}

bool Statement::is_readonly() const noexcept {
    if (raw_stmt_ == nullptr) return false;
    return sqlite3_stmt_readonly(static_cast<sqlite3_stmt*>(raw_stmt_)) != 0;
}

int Statement::bind_parameter_count() const {
    assert_open();
    return sqlite3_bind_parameter_count(static_cast<sqlite3_stmt*>(raw_stmt_));
}

const char* Statement::bind_parameter_name(int index_1based) const {
    assert_open();
    return sqlite3_bind_parameter_name(static_cast<sqlite3_stmt*>(raw_stmt_), index_1based);
}

int Statement::bind_parameter_index(const char* name) const {
    assert_open();
    return sqlite3_bind_parameter_index(static_cast<sqlite3_stmt*>(raw_stmt_), name);
}

int Statement::column_count() const {
    assert_open();
    return sqlite3_column_count(static_cast<sqlite3_stmt*>(raw_stmt_));
}

std::vector<std::string> Statement::column_names() const {
    assert_open();
    auto* stmt = static_cast<sqlite3_stmt*>(raw_stmt_);
    const int count = sqlite3_column_count(stmt);
    std::vector<std::string> names;
    names.reserve(static_cast<size_t>(count));
    for (int i = 0; i < count; ++i) {
        const char* name = sqlite3_column_name(stmt, i);
        names.emplace_back(name != nullptr ? name : "");
    }
    return names;
}

void Statement::clear_bindings() {
    if (raw_stmt_ != nullptr) {
        sqlite3_clear_bindings(static_cast<sqlite3_stmt*>(raw_stmt_));
    }
}

void Statement::reset() {
    if (raw_stmt_ != nullptr) {
        sqlite3_reset(static_cast<sqlite3_stmt*>(raw_stmt_));
    }
}

void Statement::bind_null(int index_1based) {
    assert_open();
    const int rc = sqlite3_bind_null(static_cast<sqlite3_stmt*>(raw_stmt_), index_1based);
    if (rc != SQLITE_OK) {
        throw make_db_error(db_state_->db, rc);
    }
}

void Statement::bind_int64(int index_1based, int64_t value) {
    assert_open();
    const int rc = sqlite3_bind_int64(static_cast<sqlite3_stmt*>(raw_stmt_), index_1based, value);
    if (rc != SQLITE_OK) {
        throw make_db_error(db_state_->db, rc);
    }
}

void Statement::bind_double(int index_1based, double value) {
    assert_open();
    const int rc = sqlite3_bind_double(static_cast<sqlite3_stmt*>(raw_stmt_), index_1based, value);
    if (rc != SQLITE_OK) {
        throw make_db_error(db_state_->db, rc);
    }
}

void Statement::bind_text(int index_1based, const char* data, size_t len) {
    assert_open();
    const int rc = sqlite3_bind_text64(
        static_cast<sqlite3_stmt*>(raw_stmt_),
        index_1based,
        data != nullptr ? data : "",
        static_cast<sqlite3_uint64>(len),
        SQLITE_TRANSIENT,
        SQLITE_UTF8
    );
    if (rc != SQLITE_OK) {
        throw make_db_error(db_state_->db, rc);
    }
}

void Statement::bind_blob(int index_1based, const void* data, size_t len) {
    assert_open();
    static const uint8_t kEmptyByte = 0;
    const int rc = sqlite3_bind_blob64(
        static_cast<sqlite3_stmt*>(raw_stmt_),
        index_1based,
        (data != nullptr && len > 0) ? data : &kEmptyByte,
        static_cast<sqlite3_uint64>(len),
        SQLITE_TRANSIENT
    );
    if (rc != SQLITE_OK) {
        throw make_db_error(db_state_->db, rc);
    }
}

void Statement::bind_value(int index_1based, const Value& value) {
    std::visit(
        [this, index_1based](const auto& item) {
            using T = std::decay_t<decltype(item)>;
            if constexpr (std::is_same_v<T, std::monostate>) {
                bind_null(index_1based);
            } else if constexpr (std::is_same_v<T, int64_t>) {
                bind_int64(index_1based, item);
            } else if constexpr (std::is_same_v<T, double>) {
                bind_double(index_1based, item);
            } else if constexpr (std::is_same_v<T, std::string>) {
                bind_text(index_1based, item.data(), item.size());
            } else if constexpr (std::is_same_v<T, std::vector<uint8_t>>) {
                bind_blob(index_1based, item.data(), item.size());
            }
        },
        value
    );
}

RunResult Statement::run() {
    assert_open();
    auto* stmt = static_cast<sqlite3_stmt*>(raw_stmt_);
    sqlite3* db = db_state_->db;
    const bool readonly = sqlite3_stmt_readonly(stmt) != 0;

    while (true) {
        const int rc = sqlite3_step(stmt);
        if (rc == SQLITE_ROW) {
            continue;
        }
        if (rc == SQLITE_DONE) {
            break;
        }
        SqliteError err = make_db_error(db, rc);
        sqlite3_reset(stmt);
        sqlite3_clear_bindings(stmt);
        throw err;
    }

    RunResult result{};
    if (!readonly) {
        result.changes = static_cast<int64_t>(sqlite3_changes64(db));
        result.last_insert_rowid = static_cast<int64_t>(sqlite3_last_insert_rowid(db));
    }
    sqlite3_reset(stmt);
    sqlite3_clear_bindings(stmt);
    return result;
}

bool Statement::step_row(std::vector<Value>& out_values) {
    assert_open();
    auto* stmt = static_cast<sqlite3_stmt*>(raw_stmt_);
    const int rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) {
        const int col_count = sqlite3_column_count(stmt);
        out_values.clear();
        out_values.reserve(static_cast<size_t>(col_count));
        for (int i = 0; i < col_count; ++i) {
            out_values.push_back(read_column_value(stmt, i));
        }
        return true;
    }
    if (rc == SQLITE_DONE) {
        return false;
    }
    SqliteError err = make_db_error(db_state_->db, rc);
    sqlite3_reset(stmt);
    sqlite3_clear_bindings(stmt);
    throw err;
}

}  // namespace luker::native::sqlite
