// FreePlayer core — minimal JSON value + parser + serializer.
//
// Why hand-written: the core must not grow a third-party runtime dependency
// (D9 in docs/multi-platform-shell-plan.md) and the bridge only needs a small,
// strict subset. Two behaviours are load-bearing and must match what the Swift
// host did with JSONSerialization:
//   * integral numbers stay integers (rowids are int64, JS must not see 1.0);
//   * non-finite numbers serialize as null instead of aborting the process
//     (BridgeHandler.swift degrades NaN/Infinity to null for exactly this
//     reason).
#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace fp {

class Json {
 public:
  enum class Type { Null, Bool, Number, String, Array, Object };

  Json() = default;

  static Json null() { return Json(); }
  static Json boolean(bool v);
  static Json integer(int64_t v);
  static Json real(double v);
  static Json string(std::string v);
  static Json array();
  static Json object();

  Type type() const { return type_; }
  bool isNull() const { return type_ == Type::Null; }
  bool isBool() const { return type_ == Type::Bool; }
  bool isNumber() const { return type_ == Type::Number; }
  bool isString() const { return type_ == Type::String; }
  bool isArray() const { return type_ == Type::Array; }
  bool isObject() const { return type_ == Type::Object; }

  bool asBool(bool fallback = false) const;
  /// Number as int64; integral doubles are truncated. Non-numbers -> fallback.
  int64_t asInt64(int64_t fallback = 0) const;
  /// Number as double; integers are widened exactly up to 2^53.
  double asDouble(double fallback = 0.0) const;
  /// True when the value is a number stored as an integer.
  bool isInteger() const;

  /// String payload. Returns an empty string for non-strings (callers that
  /// need to distinguish must check isString() first).
  const std::string& asString() const;

  // ── array ──
  size_t size() const;  // array -> element count, object -> key count, else 0
  const Json& at(size_t index) const;
  Json& push(Json value);
  const std::vector<Json>& elements() const { return arr_; }

  // ── object ──
  bool has(const std::string& key) const;
  /// Missing key -> a shared null value.
  const Json& operator[](const std::string& key) const;
  Json& set(std::string key, Json value);
  void erase(const std::string& key);
  const std::vector<std::pair<std::string, Json>>& members() const { return obj_; }
  std::vector<std::string> keys() const;

  // Typed helpers with defaults (the bridge reads most arguments this way).
  std::string getString(const std::string& key, const std::string& fallback = "") const;
  int64_t getInt64(const std::string& key, int64_t fallback = 0) const;
  double getDouble(const std::string& key, double fallback = 0.0) const;
  bool getBool(const std::string& key, bool fallback = false) const;

  /// Serialize. Never produces invalid JSON: invalid UTF-8 in strings is
  /// replaced, control characters are escaped, non-finite numbers become null.
  std::string dump() const;
  void dumpTo(std::string& out) const;

  /// Parse. Returns a null Json on failure and fills *error when non-null.
  static Json parse(const std::string& text, std::string* error = nullptr);
  static Json parse(const char* data, size_t len, std::string* error = nullptr);

 private:
  const Json* findMember(const std::string& key) const;

  Type type_ = Type::Null;
  bool bool_ = false;
  bool isInt_ = false;
  int64_t int_ = 0;
  double real_ = 0.0;
  std::string str_;
  std::vector<Json> arr_;
  std::vector<std::pair<std::string, Json>> obj_;
};

/// Convenience: build an error reply object `{"error": message}`.
Json errorObject(const std::string& message);

}  // namespace fp
