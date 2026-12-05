// FreePlayer core — SQLite wrapper.
//
// Thin, explicit wrapper over the sqlite3 C API. It exists so the library layer
// can port Database.swift without re-implementing statement lifetime, error
// mapping and the row -> Json conversion in every query.
//
// Connection policy: WAL, synchronous=NORMAL, busy_timeout=5000,
// foreign_keys=ON — identical to Database.swift:215-221/254-260. One
// connection per database file; the owning class serializes access.
#pragma once

#include <sqlite3.h>

#include <memory>
#include <string>
#include <vector>

#include "fp/json.hpp"

namespace fp {

class Db {
 public:
  Db() = default;
  ~Db();
  Db(const Db&) = delete;
  Db& operator=(const Db&) = delete;
  Db(Db&&) = delete;
  Db& operator=(Db&&) = delete;

  bool open(const std::string& path, std::string* error);
  void close();
  bool isOpen() const { return db_ != nullptr; }
  const std::string& path() const { return path_; }
  sqlite3* handle() const { return db_; }

  bool exec(const std::string& sql, std::string* error);
  int64_t lastInsertRowid() const;
  int changes() const;

  // ── prepared statements ──
  class Stmt {
   public:
    Stmt() = default;
    ~Stmt();
    Stmt(const Stmt&) = delete;
    Stmt& operator=(const Stmt&) = delete;

    bool prepare(Db& db, const std::string& sql, std::string* error);
    bool ok() const { return st_ != nullptr; }
    void reset();

    // Binding is 1-based, like sqlite3_bind_*.
    Stmt& bindNull(int index);
    Stmt& bind(int index, int64_t value);
    Stmt& bind(int index, double value);
    Stmt& bind(int index, const std::string& value);
    Stmt& bind(int index, const char* value);
    Stmt& bind(int index, bool value);
    Stmt& bindBlob(int index, const void* data, size_t len);
    /// Bind by Json type (bridge method arguments). A null Json binds NULL.
    Stmt& bindJson(int index, const Json& value);

    /// true = SQLITE_ROW, false = SQLITE_DONE or error (see *error).
    bool step(std::string* error);
    /// Execute to completion and return the number of changed rows.
    bool run(std::string* error);

    int columnCount() const;
    std::string columnName(int index) const;
    bool columnIsNull(int index) const;
    int64_t columnInt64(int index) const;
    double columnDouble(int index) const;
    std::string columnText(int index) const;
    /// Dynamic-typed column as Json, the way the Swift bridge reproduced
    /// `SELECT *` rows: INTEGER -> integer, FLOAT -> real, TEXT -> string,
    /// BLOB -> string (raw bytes; the schema stores no blobs), NULL -> null.
    Json columnJson(int index) const;
    /// One row -> object keyed by column name (preserves SELECT order).
    Json rowJson() const;

   private:
    sqlite3_stmt* st_ = nullptr;
  };

  std::unique_ptr<Stmt> prepare(const std::string& sql, std::string* error);

  /// RAII transaction; rolls back unless commit() succeeds.
  class Transaction {
   public:
    explicit Transaction(Db& db);
    ~Transaction();
    Transaction(const Transaction&) = delete;
    Transaction& operator=(const Transaction&) = delete;
    bool begin(std::string* error);
    bool commit(std::string* error);
    void rollback();

   private:
    Db& db_;
    bool active_ = false;
  };

 private:
  sqlite3* db_ = nullptr;
  std::string path_;
};

}  // namespace fp
