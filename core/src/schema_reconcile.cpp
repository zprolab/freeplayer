// FreePlayer core — data-driven schema reconciliation for the tracks database.
//
// Why this exists: the released 1.x shell created tracks.db with
// `CREATE TABLE IF NOT EXISTS` and NEVER wrote PRAGMA user_version, and it grew
// its tracks table over several releases (`lrc_path`, `meta_source`,
// `cover_source`, `lyrics_source`, `loudness_*` were added at different times).
// `schema::applyTracks()` only runs the DDL, which is a no-op against an
// existing table, so an upgraded 1.x database would be stamped as the current
// version while still missing columns: every INSERT that names one of them then
// fails ("no such column") and loudness/lyrics/provenance silently stop
// working.
//
// This pass closes that hole by comparing each table that already exists
// against the DDL the build ships: the expected column set is parsed from
// core/schema/000_tracks.sql (the same string applyTracks executes), never
// hard-coded here, so the reconciliation cannot drift from the schema. Missing
// columns are added with `ALTER TABLE ... ADD COLUMN` using their verbatim DDL
// definition (type + default). The pass is idempotent: on a current database it
// performs no writes at all.
//
// Tables the DDL declares but the database does not have yet are left alone:
// applyTracks() creates them with their indexes afterwards. Indexes need no
// separate handling because applyTracks() re-runs every
// `CREATE INDEX IF NOT EXISTS` after this pass, which now succeeds because the
// referenced columns exist.

#include <algorithm>
#include <cctype>
#include <string>
#include <vector>

#include "fp/log.hpp"
#include "fp/schema.hpp"

namespace fp {
namespace schema {
namespace {

struct ColumnDef {
  std::string name;
  std::string definition;  // verbatim DDL text: name + type + constraints
};

struct TableDef {
  std::string name;
  std::vector<ColumnDef> columns;
};

bool isSpace(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
}

std::string trim(const std::string& text) {
  size_t begin = 0;
  size_t end = text.size();
  while (begin < end && isSpace(text[begin])) ++begin;
  while (end > begin && isSpace(text[end - 1])) --end;
  return text.substr(begin, end - begin);
}

std::string toUpper(std::string text) {
  for (char& c : text) c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
  return text;
}

/// Replace `-- ...` line comments with whitespace, leaving string literals
/// untouched, so statement splitting never trips over comment text.
std::string stripLineComments(const std::string& sql) {
  std::string out;
  out.reserve(sql.size());
  bool inLiteral = false;
  for (size_t i = 0; i < sql.size(); ++i) {
    const char c = sql[i];
    if (inLiteral) {
      out.push_back(c);
      if (c == '\'') {
        if (i + 1 < sql.size() && sql[i + 1] == '\'') {
          out.push_back(sql[++i]);  // escaped quote stays inside the literal
        } else {
          inLiteral = false;
        }
      }
      continue;
    }
    if (c == '\'') {
      inLiteral = true;
      out.push_back(c);
      continue;
    }
    if (c == '-' && i + 1 < sql.size() && sql[i + 1] == '-') {
      while (i < sql.size() && sql[i] != '\n') ++i;
      out.push_back('\n');
      continue;
    }
    out.push_back(c);
  }
  return out;
}

/// Split a script into statements on top-level ';' (string literals respected).
std::vector<std::string> splitStatements(const std::string& sql) {
  std::vector<std::string> statements;
  std::string current;
  bool inLiteral = false;
  for (size_t i = 0; i < sql.size(); ++i) {
    const char c = sql[i];
    if (inLiteral) {
      current.push_back(c);
      if (c == '\'') {
        if (i + 1 < sql.size() && sql[i + 1] == '\'') {
          current.push_back(sql[++i]);
        } else {
          inLiteral = false;
        }
      }
      continue;
    }
    if (c == '\'') {
      inLiteral = true;
      current.push_back(c);
      continue;
    }
    if (c == ';') {
      statements.push_back(current);
      current.clear();
      continue;
    }
    current.push_back(c);
  }
  statements.push_back(current);
  return statements;
}

/// Split a parenthesised table body on top-level commas.
std::vector<std::string> splitTopLevel(const std::string& body) {
  std::vector<std::string> parts;
  std::string current;
  int depth = 0;
  bool inLiteral = false;
  for (size_t i = 0; i < body.size(); ++i) {
    const char c = body[i];
    if (inLiteral) {
      current.push_back(c);
      if (c == '\'') {
        if (i + 1 < body.size() && body[i + 1] == '\'') {
          current.push_back(body[++i]);
        } else {
          inLiteral = false;
        }
      }
      continue;
    }
    if (c == '\'') {
      inLiteral = true;
      current.push_back(c);
      continue;
    }
    if (c == '(') ++depth;
    if (c == ')') --depth;
    if (c == ',' && depth == 0) {
      parts.push_back(current);
      current.clear();
      continue;
    }
    current.push_back(c);
  }
  if (!trim(current).empty()) parts.push_back(current);
  return parts;
}

std::string unquoteIdentifier(const std::string& token) {
  if (token.size() < 2) return token;
  const char first = token.front();
  const char last = token.back();
  if ((first == '"' && last == '"') || (first == '`' && last == '`') ||
      (first == '[' && last == ']')) {
    return token.substr(1, token.size() - 2);
  }
  return token;
}

/// Parse every `CREATE TABLE ...` statement in a DDL script into its ordered
/// column definitions. Table-level constraints (PRIMARY KEY/UNIQUE/CHECK/
/// FOREIGN KEY/CONSTRAINT) are skipped: SQLite cannot add them with ALTER TABLE,
/// and the historical releases never changed them.
std::vector<TableDef> parseTables(const std::string& ddl) {
  std::vector<TableDef> tables;
  for (const std::string& raw : splitStatements(stripLineComments(ddl))) {
    const std::string statement = trim(raw);
    if (statement.empty()) continue;
    const std::string upper = toUpper(statement);
    if (upper.compare(0, 6, "CREATE") != 0) continue;
    const size_t tableKeyword = upper.find("TABLE");
    if (tableKeyword == std::string::npos) continue;
    size_t pos = tableKeyword + 5;
    const auto skipSpace = [&](size_t at) {
      while (at < statement.size() && isSpace(statement[at])) ++at;
      return at;
    };
    pos = skipSpace(pos);
    // Optional "IF NOT EXISTS".
    if (upper.compare(pos, 2, "IF") == 0) {
      const size_t exists = upper.find("EXISTS", pos);
      if (exists == std::string::npos) continue;
      pos = skipSpace(exists + 6);
    }
    const size_t nameBegin = pos;
    while (pos < statement.size() && !isSpace(statement[pos]) && statement[pos] != '(') {
      ++pos;
    }
    if (pos == nameBegin) continue;
    TableDef table;
    table.name = unquoteIdentifier(statement.substr(nameBegin, pos - nameBegin));
    pos = skipSpace(pos);
    if (pos >= statement.size() || statement[pos] != '(') continue;
    // Find the matching close paren of the table body.
    int depth = 1;
    bool inLiteral = false;
    size_t end = pos + 1;
    for (; end < statement.size() && depth > 0; ++end) {
      const char c = statement[end];
      if (inLiteral) {
        if (c == '\'') {
          if (end + 1 < statement.size() && statement[end + 1] == '\'') {
            ++end;
          } else {
            inLiteral = false;
          }
        }
        continue;
      }
      if (c == '\'') {
        inLiteral = true;
        continue;
      }
      if (c == '(') ++depth;
      if (c == ')') --depth;
    }
    if (depth != 0) continue;
    const std::string body = statement.substr(pos + 1, (end - 1) - (pos + 1));
    for (const std::string& part : splitTopLevel(body)) {
      const std::string definition = trim(part);
      if (definition.empty()) continue;
      // First token (handles quoted identifiers) decides whether this is a
      // column or a table constraint.
      std::string token;
      if (definition.front() == '"' || definition.front() == '`' ||
          definition.front() == '[') {
        const char close = definition.front() == '[' ? ']' : definition.front();
        const size_t closePos = definition.find(close, 1);
        token = closePos == std::string::npos
                    ? definition
                    : definition.substr(0, closePos + 1);
      } else {
        size_t at = 0;
        // Stop at whitespace AND at '(' so a table constraint written without
        // a space ("UNIQUE(playlist_id, track_id)") is recognised by its
        // keyword instead of being mistaken for a column.
        while (at < definition.size() && !isSpace(definition[at]) &&
               definition[at] != '(') {
          ++at;
        }
        token = definition.substr(0, at);
      }
      const std::string keyword = toUpper(token);
      if (keyword == "PRIMARY" || keyword == "UNIQUE" || keyword == "CHECK" ||
          keyword == "FOREIGN" || keyword == "CONSTRAINT") {
        continue;
      }
      table.columns.push_back(ColumnDef{unquoteIdentifier(token), definition});
    }
    tables.push_back(std::move(table));
  }
  return tables;
}

/// Names of the columns of `table`, or an empty vector when it does not exist.
std::vector<std::string> tableColumns(Db& db, const std::string& table) {
  std::vector<std::string> names;
  std::string error;
  auto stmt = db.prepare("PRAGMA table_info(\"" + table + "\")", &error);
  if (!stmt) return names;
  while (stmt->step(&error)) names.push_back(stmt->columnText(1));
  return names;
}

bool tableExists(Db& db, const std::string& table) {
  std::string error;
  auto stmt = db.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?",
      &error);
  if (!stmt) return false;
  stmt->bind(1, table);
  if (!stmt->step(&error)) return false;
  return stmt->columnInt64(0) > 0;
}

bool containsColumn(const std::vector<std::string>& columns,
                    const std::string& name) {
  return std::find(columns.begin(), columns.end(), name) != columns.end();
}

/// SQLite refuses `ALTER TABLE ADD COLUMN ... DEFAULT CURRENT_TIMESTAMP`
/// ("Cannot add a column with non-constant default"). The shipped DDL uses that
/// default only for timestamp columns that every historical release already
/// has, so this is a safety net for a foreign/very old database: retry the add
/// without the clause rather than refusing to open the whole library.
bool stripNonConstantDefault(std::string* definition) {
  const std::string upper = toUpper(*definition);
  size_t at = upper.find("DEFAULT CURRENT_");
  if (at == std::string::npos) return false;
  size_t end = at + std::string("DEFAULT ").size();
  while (end < definition->size() && !isSpace((*definition)[end])) ++end;
  definition->erase(at, end - at);
  return true;
}

}  // namespace

bool reconcileTracks(Db& db, int* columnsAdded, std::string* error) {
  if (columnsAdded != nullptr) *columnsAdded = 0;
  const std::vector<TableDef> expected = parseTables(kTracksSql);
  if (expected.empty()) {
    if (error != nullptr) {
      *error = "tracks schema reconciliation: could not parse the declared DDL";
    }
    return false;
  }

  // Read phase (no writes, so a current database takes no write lock).
  struct PendingAdd {
    std::string table;
    ColumnDef column;
  };
  std::vector<PendingAdd> pending;
  for (const TableDef& table : expected) {
    // A missing table is created by applyTracks() with its full definition,
    // including the constraints ALTER TABLE cannot express.
    if (!tableExists(db, table.name)) continue;
    const std::vector<std::string> present = tableColumns(db, table.name);
    for (const ColumnDef& column : table.columns) {
      if (!containsColumn(present, column.name)) {
        pending.push_back(PendingAdd{table.name, column});
      }
    }
  }
  if (pending.empty()) return true;

  Db::Transaction tx(db);
  std::string localError;
  if (!tx.begin(&localError)) {
    if (error != nullptr) *error = "tracks schema reconciliation: " + localError;
    return false;
  }
  int added = 0;
  for (const PendingAdd& add : pending) {
    std::string sql = "ALTER TABLE \"" + add.table + "\" ADD COLUMN " +
                      add.column.definition;
    if (!db.exec(sql, &localError)) {
      // The only DDL feature ALTER cannot express that the shipped schema uses
      // is a non-constant default; retry once without it.
      std::string fallback = add.column.definition;
      if (stripNonConstantDefault(&fallback)) {
        const std::string retry = "ALTER TABLE \"" + add.table + "\" ADD COLUMN " +
                                  fallback;
        if (db.exec(retry, &localError)) {
          log::line("db", "schema reconcile: added " + add.table + "." +
                              add.column.name + " without its non-constant default");
          ++added;
          continue;
        }
      }
      tx.rollback();
      if (error != nullptr) {
        *error = "tracks schema reconciliation failed adding " + add.table + "." +
                 add.column.name + ": " + localError;
      }
      return false;
    }
    ++added;
  }
  if (!tx.commit(&localError)) {
    if (error != nullptr) *error = "tracks schema reconciliation commit failed: " +
                                   localError;
    return false;
  }
  log::line("db", "tracks.db schema reconciled: added " + std::to_string(added) +
                      " missing column(s)");
  if (columnsAdded != nullptr) *columnsAdded = added;
  return true;
}

}  // namespace schema
}  // namespace fp
