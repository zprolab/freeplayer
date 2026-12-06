#include "fp/db.hpp"

#include <utility>

namespace fp {
namespace {

std::string sqliteError(sqlite3* db, const std::string& fallback) {
  if (db == nullptr) return fallback;
  const char* message = sqlite3_errmsg(db);
  return message != nullptr ? std::string(message) : fallback;
}

}  // namespace

Db::~Db() { close(); }

bool Db::open(const std::string& path, std::string* error) {
  if (db_ != nullptr) close();
  path_ = path;
  // FULLMUTEX matches Database.swift: the same connection is touched from the
  // bridge (main thread) and background workers (import, loudness sweep).
  const int rc = sqlite3_open_v2(
      path.c_str(), &db_,
      SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nullptr);
  if (rc != SQLITE_OK) {
    if (error != nullptr) {
      *error = "open " + path + ": " + sqliteError(db_, "unknown error");
    }
    sqlite3_close(db_);
    db_ = nullptr;
    return false;
  }
  // Same pragmas as the Swift shell (Database.swift:215-221 / 254-260). WAL
  // lets the host and the core hold concurrent connections without blocking
  // each other's reads while a background import commits.
  std::string pragmaError;
  if (!exec("PRAGMA journal_mode=WAL;", &pragmaError) ||
      !exec("PRAGMA synchronous=NORMAL;", &pragmaError) ||
      !exec("PRAGMA busy_timeout=5000;", &pragmaError) ||
      !exec("PRAGMA foreign_keys=ON;", &pragmaError)) {
    if (error != nullptr) *error = pragmaError;
    close();
    return false;
  }
  return true;
}

void Db::close() {
  if (db_ == nullptr) return;
  // sqlite3_close() returns SQLITE_BUSY whenever a prepared statement is still
  // alive, so a helper that reads a row and closes the handle (many tests do:
  // `json row = stmt->rowJson(); db.close();`, with the statement destructed
  // afterwards) used to burn the full 50 x 100ms retry loop — 5 seconds per
  // query, which made the migration tests look hung on Windows. close_v2() is
  // the API built for this: it returns OK and defers the actual release until
  // the last statement is finalized. An in-flight worker statement keeps the
  // connection usable until it finishes, which is at least as safe as the old
  // retry loop.
  sqlite3_close_v2(db_);
  db_ = nullptr;
}

bool Db::exec(const std::string& sql, std::string* error) {
  if (db_ == nullptr) {
    if (error != nullptr) *error = "database not open";
    return false;
  }
  char* message = nullptr;
  const int rc = sqlite3_exec(db_, sql.c_str(), nullptr, nullptr, &message);
  if (rc != SQLITE_OK) {
    if (error != nullptr) {
      *error = message != nullptr ? std::string(message) : sqliteError(db_, "exec failed");
    }
    if (message != nullptr) sqlite3_free(message);
    return false;
  }
  if (message != nullptr) sqlite3_free(message);
  return true;
}

int64_t Db::lastInsertRowid() const {
  return db_ != nullptr ? static_cast<int64_t>(sqlite3_last_insert_rowid(db_)) : 0;
}

int Db::changes() const { return db_ != nullptr ? sqlite3_changes(db_) : 0; }

Db::Stmt::~Stmt() {
  if (st_ != nullptr) sqlite3_finalize(st_);
}

bool Db::Stmt::prepare(Db& db, const std::string& sql, std::string* error) {
  if (st_ != nullptr) {
    sqlite3_finalize(st_);
    st_ = nullptr;
  }
  const int rc = sqlite3_prepare_v2(db.handle(), sql.c_str(),
                                   static_cast<int>(sql.size()), &st_, nullptr);
  if (rc != SQLITE_OK) {
    if (error != nullptr) *error = sqliteError(db.handle(), "prepare failed: " + sql);
    st_ = nullptr;
    return false;
  }
  return true;
}

void Db::Stmt::reset() {
  if (st_ != nullptr) {
    sqlite3_reset(st_);
    sqlite3_clear_bindings(st_);
  }
}

Db::Stmt& Db::Stmt::bindNull(int index) {
  sqlite3_bind_null(st_, index);
  return *this;
}

Db::Stmt& Db::Stmt::bind(int index, int64_t value) {
  sqlite3_bind_int64(st_, index, value);
  return *this;
}

Db::Stmt& Db::Stmt::bind(int index, double value) {
  sqlite3_bind_double(st_, index, value);
  return *this;
}

Db::Stmt& Db::Stmt::bind(int index, const std::string& value) {
  sqlite3_bind_text(st_, index, value.data(), static_cast<int>(value.size()),
                    SQLITE_TRANSIENT);
  return *this;
}

Db::Stmt& Db::Stmt::bind(int index, const char* value) {
  if (value == nullptr) return bindNull(index);
  sqlite3_bind_text(st_, index, value, -1, SQLITE_TRANSIENT);
  return *this;
}

Db::Stmt& Db::Stmt::bind(int index, bool value) {
  sqlite3_bind_int64(st_, index, value ? 1 : 0);
  return *this;
}

Db::Stmt& Db::Stmt::bindBlob(int index, const void* data, size_t len) {
  if (data == nullptr) return bindNull(index);
  sqlite3_bind_blob(st_, index, data, static_cast<int>(len), SQLITE_TRANSIENT);
  return *this;
}

Db::Stmt& Db::Stmt::bindJson(int index, const Json& value) {
  switch (value.type()) {
    case Json::Type::Null: return bindNull(index);
    case Json::Type::Bool: return bind(index, value.asBool());
    case Json::Type::Number:
      if (value.isInteger()) return bind(index, value.asInt64());
      return bind(index, value.asDouble());
    case Json::Type::String: return bind(index, value.asString());
    case Json::Type::Array:
    case Json::Type::Object: return bind(index, value.dump());
  }
  return *this;
}

bool Db::Stmt::step(std::string* error) {
  if (st_ == nullptr) {
    if (error != nullptr) *error = "statement not prepared";
    return false;
  }
  const int rc = sqlite3_step(st_);
  if (rc == SQLITE_ROW) return true;
  if (rc == SQLITE_DONE) return false;
  if (error != nullptr) {
    const char* message = sqlite3_errmsg(sqlite3_db_handle(st_));
    *error = message != nullptr ? message : "step failed";
  }
  return false;
}

bool Db::Stmt::run(std::string* error) {
  if (st_ == nullptr) {
    if (error != nullptr) *error = "statement not prepared";
    return false;
  }
  for (;;) {
    const int rc = sqlite3_step(st_);
    if (rc == SQLITE_ROW) continue;
    if (rc == SQLITE_DONE) return true;
    if (error != nullptr) {
      const char* message = sqlite3_errmsg(sqlite3_db_handle(st_));
      *error = message != nullptr ? message : "execution failed";
    }
    return false;
  }
}

int Db::Stmt::columnCount() const {
  return st_ != nullptr ? sqlite3_column_count(st_) : 0;
}

std::string Db::Stmt::columnName(int index) const {
  const char* name = st_ != nullptr ? sqlite3_column_name(st_, index) : nullptr;
  return name != nullptr ? std::string(name) : std::string();
}

bool Db::Stmt::columnIsNull(int index) const {
  return st_ == nullptr || sqlite3_column_type(st_, index) == SQLITE_NULL;
}

int64_t Db::Stmt::columnInt64(int index) const {
  return st_ != nullptr ? static_cast<int64_t>(sqlite3_column_int64(st_, index)) : 0;
}

double Db::Stmt::columnDouble(int index) const {
  return st_ != nullptr ? sqlite3_column_double(st_, index) : 0.0;
}

std::string Db::Stmt::columnText(int index) const {
  if (st_ == nullptr) return std::string();
  const unsigned char* text = sqlite3_column_text(st_, index);
  if (text == nullptr) return std::string();
  return std::string(reinterpret_cast<const char*>(text),
                     static_cast<size_t>(sqlite3_column_bytes(st_, index)));
}

Json Db::Stmt::columnJson(int index) const {
  if (st_ == nullptr) return Json();
  switch (sqlite3_column_type(st_, index)) {
    case SQLITE_NULL: return Json();
    case SQLITE_INTEGER: return Json::integer(columnInt64(index));
    case SQLITE_FLOAT: return Json::real(columnDouble(index));
    case SQLITE_TEXT: return Json::string(columnText(index));
    case SQLITE_BLOB: {
      // The schema stores no blobs (artwork is stripped before insert and
      // lives on disk), so a blob here means a foreign/legacy row: expose it
      // as text rather than inventing a base64 shape the JS side never had.
      if (st_ == nullptr) return Json();
      const void* data = sqlite3_column_blob(st_, index);
      const int bytes = sqlite3_column_bytes(st_, index);
      if (data == nullptr || bytes <= 0) return Json::string(std::string());
      return Json::string(std::string(reinterpret_cast<const char*>(data),
                                      static_cast<size_t>(bytes)));
    }
    default: return Json();
  }
}

Json Db::Stmt::rowJson() const {
  Json row = Json::object();
  const int count = columnCount();
  for (int i = 0; i < count; ++i) row.set(columnName(i), columnJson(i));
  return row;
}

std::unique_ptr<Db::Stmt> Db::prepare(const std::string& sql, std::string* error) {
  auto stmt = std::make_unique<Stmt>();
  if (!stmt->prepare(*this, sql, error)) return nullptr;
  return stmt;
}

Db::Transaction::Transaction(Db& db) : db_(db) {}
Db::Transaction::~Transaction() {
  if (active_) rollback();
}

bool Db::Transaction::begin(std::string* error) {
  // IMMEDIATE takes the write lock up front, which is what the Swift side got
  // implicitly: a deferred transaction that upgrades mid-way can fail with
  // SQLITE_BUSY under WAL when the host connection commits concurrently.
  if (!db_.exec("BEGIN IMMEDIATE;", error)) return false;
  active_ = true;
  return true;
}

bool Db::Transaction::commit(std::string* error) {
  if (!active_) {
    if (error != nullptr) *error = "transaction not active";
    return false;
  }
  if (!db_.exec("COMMIT;", error)) return false;
  active_ = false;
  return true;
}

void Db::Transaction::rollback() {
  if (!active_) return;
  std::string ignored;
  db_.exec("ROLLBACK;", &ignored);
  active_ = false;
}

}  // namespace fp
