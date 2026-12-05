#include "fp/json.hpp"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace fp {
namespace {

constexpr int kMaxDepth = 128;
constexpr size_t kMaxStringBytes = 64u * 1024u * 1024u;  // saveCover base64 ~7MiB

bool isValidUtf8(const char* s, size_t n) {
  size_t i = 0;
  while (i < n) {
    const unsigned char c = static_cast<unsigned char>(s[i]);
    if (c < 0x80) {
      ++i;
      continue;
    }
    int extra = 0;
    unsigned int cp = 0;
    if ((c & 0xE0) == 0xC0) {
      extra = 1;
      cp = c & 0x1Fu;
    } else if ((c & 0xF0) == 0xE0) {
      extra = 2;
      cp = c & 0x0Fu;
    } else if ((c & 0xF8) == 0xF0) {
      extra = 3;
      cp = c & 0x07u;
    } else {
      return false;
    }
    if (i + static_cast<size_t>(extra) >= n + 0 && i + extra > n - 1) {
      if (i + static_cast<size_t>(extra) > n - 1) return false;
    }
    for (int k = 1; k <= extra; ++k) {
      const unsigned char cc = static_cast<unsigned char>(s[i + static_cast<size_t>(k)]);
      if ((cc & 0xC0) != 0x80) return false;
      cp = (cp << 6) | (cc & 0x3Fu);
    }
    // Reject overlong encodings, surrogates and out-of-range code points.
    if (extra == 1 && cp < 0x80) return false;
    if (extra == 2 && cp < 0x800) return false;
    if (extra == 3 && cp < 0x10000) return false;
    if (cp > 0x10FFFF) return false;
    if (cp >= 0xD800 && cp <= 0xDFFF) return false;
    i += 1 + static_cast<size_t>(extra);
  }
  return true;
}

void appendUtf8(std::string& out, unsigned int cp) {
  if (cp <= 0x7F) {
    out.push_back(static_cast<char>(cp));
  } else if (cp <= 0x7FF) {
    out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0xFFFF) {
    out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else {
    out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  }
}

void dumpString(std::string& out, const std::string& s) {
  out.push_back('"');
  // A string read from a tag or a file name can carry invalid UTF-8; a raw
  // copy would produce JSON the renderer's JSON.parse rejects, which would
  // break every reply containing that value. Replace bad bytes instead.
  const bool valid = isValidUtf8(s.data(), s.size());
  for (size_t i = 0; i < s.size(); ++i) {
    const unsigned char c = static_cast<unsigned char>(s[i]);
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(c));
          out += buf;
        } else if (c < 0x80) {
          out.push_back(static_cast<char>(c));
        } else if (valid) {
          out.push_back(static_cast<char>(c));
        } else {
          // Skip a whole invalid sequence: emit U+FFFD for the lead byte and
          // let the following continuation bytes be replaced one by one.
          out += "\xEF\xBF\xBD";
        }
    }
  }
  out.push_back('"');
}

void dumpNumber(std::string& out, const Json& v) {
  if (v.isInteger()) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%lld", static_cast<long long>(v.asInt64()));
    out += buf;
    return;
  }
  const double d = v.asDouble();
  if (!std::isfinite(d)) {
    out += "null";  // matches BridgeHandler.swift's non-finite degradation
    return;
  }
  char buf[40];
  std::snprintf(buf, sizeof(buf), "%.17g", d);
  out += buf;
}

class Parser {
 public:
  Parser(const char* data, size_t len, std::string* error)
      : p_(data), end_(data + len), start_(data), error_(error) {}

  bool parse(Json* out) {
    skipWs();
    if (!parseValue(out, 0)) return false;
    skipWs();
    if (p_ != end_) return fail("trailing characters after JSON value");
    return true;
  }

 private:
  bool fail(const char* message) {
    if (error_ && error_->empty()) {
      // Offset relative to the beginning of the buffer. Guarded: subtracting a
      // null pointer is undefined behaviour, and a Parser built without a
      // buffer (or by a future caller that leaves start_ null) must still
      // produce a sane message instead of shifting a null pointer.
      const long long offset =
          start_ != nullptr ? static_cast<long long>(p_ - start_) : 0LL;
      *error_ = std::string(message) + " at offset " + std::to_string(offset);
    }
    return false;
  }
  void skipWs() {
    while (p_ < end_ && (*p_ == ' ' || *p_ == '\t' || *p_ == '\n' || *p_ == '\r')) ++p_;
  }

  bool parseValue(Json* out, int depth) {
    if (depth > kMaxDepth) return fail("JSON nesting too deep");
    if (p_ >= end_) return fail("unexpected end of JSON");
    switch (*p_) {
      case 'n':
        if (!literal("null")) return false;
        *out = Json();
        return true;
      case 't':
        if (!literal("true")) return false;
        *out = Json::boolean(true);
        return true;
      case 'f':
        if (!literal("false")) return false;
        *out = Json::boolean(false);
        return true;
      case '"': {
        std::string s;
        if (!parseString(&s)) return false;
        *out = Json::string(std::move(s));
        return true;
      }
      case '[': return parseArray(out, depth);
      case '{': return parseObject(out, depth);
      default: return parseNumber(out);
    }
  }

  bool literal(const char* text) {
    const size_t n = std::strlen(text);
    if (static_cast<size_t>(end_ - p_) < n) return fail("truncated literal");
    if (std::memcmp(p_, text, n) != 0) return fail("invalid literal");
    p_ += n;
    return true;
  }

  bool parseArray(Json* out, int depth) {
    ++p_;  // '['
    Json arr = Json::array();
    skipWs();
    if (p_ < end_ && *p_ == ']') {
      ++p_;
      *out = std::move(arr);
      return true;
    }
    while (true) {
      skipWs();
      Json item;
      if (!parseValue(&item, depth + 1)) return false;
      arr.push(std::move(item));
      skipWs();
      if (p_ >= end_) return fail("unterminated array");
      if (*p_ == ',') {
        ++p_;
        continue;
      }
      if (*p_ == ']') {
        ++p_;
        *out = std::move(arr);
        return true;
      }
      return fail("expected ',' or ']' in array");
    }
  }

  bool parseObject(Json* out, int depth) {
    ++p_;  // '{'
    Json obj = Json::object();
    skipWs();
    if (p_ < end_ && *p_ == '}') {
      ++p_;
      *out = std::move(obj);
      return true;
    }
    while (true) {
      skipWs();
      if (p_ >= end_ || *p_ != '"') return fail("expected object key string");
      std::string key;
      if (!parseString(&key)) return false;
      skipWs();
      if (p_ >= end_ || *p_ != ':') return fail("expected ':' after object key");
      ++p_;
      skipWs();
      Json value;
      if (!parseValue(&value, depth + 1)) return false;
      obj.set(std::move(key), std::move(value));
      skipWs();
      if (p_ >= end_) return fail("unterminated object");
      if (*p_ == ',') {
        ++p_;
        continue;
      }
      if (*p_ == '}') {
        ++p_;
        *out = std::move(obj);
        return true;
      }
      return fail("expected ',' or '}' in object");
    }
  }

  static int hexValue(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
  }

  bool parseHex4(unsigned int* out) {
    if (end_ - p_ < 4) return fail("truncated \\u escape");
    unsigned int v = 0;
    for (int i = 0; i < 4; ++i) {
      const int h = hexValue(p_[i]);
      if (h < 0) return fail("invalid \\u escape");
      v = (v << 4) | static_cast<unsigned int>(h);
    }
    p_ += 4;
    *out = v;
    return true;
  }

  bool parseString(std::string* out) {
    ++p_;  // opening quote
    out->clear();
    while (p_ < end_) {
      const unsigned char c = static_cast<unsigned char>(*p_);
      if (c == '"') {
        ++p_;
        if (!isValidUtf8(out->data(), out->size())) return fail("invalid UTF-8 in string");
        return true;
      }
      if (c == '\\') {
        ++p_;
        if (p_ >= end_) return fail("truncated escape");
        const char e = *p_++;
        switch (e) {
          case '"': out->push_back('"'); break;
          case '\\': out->push_back('\\'); break;
          case '/': out->push_back('/'); break;
          case 'b': out->push_back('\b'); break;
          case 'f': out->push_back('\f'); break;
          case 'n': out->push_back('\n'); break;
          case 'r': out->push_back('\r'); break;
          case 't': out->push_back('\t'); break;
          case 'u': {
            unsigned int cp = 0;
            if (!parseHex4(&cp)) return false;
            if (cp >= 0xD800 && cp <= 0xDBFF) {
              // High surrogate: a low surrogate must follow.
              if (end_ - p_ < 2 || p_[0] != '\\' || p_[1] != 'u') {
                return fail("unpaired high surrogate");
              }
              p_ += 2;
              unsigned int low = 0;
              if (!parseHex4(&low)) return false;
              if (low < 0xDC00 || low > 0xDFFF) return fail("invalid low surrogate");
              cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
            } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
              return fail("unpaired low surrogate");
            }
            appendUtf8(*out, cp);
            break;
          }
          default: return fail("invalid escape character");
        }
        continue;
      }
      if (c < 0x20) return fail("raw control character in string");
      out->push_back(static_cast<char>(c));
      if (out->size() > kMaxStringBytes) return fail("string value too large");
      ++p_;
    }
    return fail("unterminated string");
  }

  bool parseNumber(Json* out) {
    const char* begin = p_;
    bool negative = false;
    if (p_ < end_ && *p_ == '-') {
      negative = true;
      ++p_;
    }
    if (p_ >= end_) return fail("truncated number");
    if (*p_ == '0') {
      ++p_;
    } else if (*p_ >= '1' && *p_ <= '9') {
      while (p_ < end_ && *p_ >= '0' && *p_ <= '9') ++p_;
    } else {
      return fail("invalid number");
    }
    bool integral = true;
    if (p_ < end_ && *p_ == '.') {
      integral = false;
      ++p_;
      if (p_ >= end_ || *p_ < '0' || *p_ > '9') return fail("invalid fractional part");
      while (p_ < end_ && *p_ >= '0' && *p_ <= '9') ++p_;
    }
    if (p_ < end_ && (*p_ == 'e' || *p_ == 'E')) {
      integral = false;
      ++p_;
      if (p_ < end_ && (*p_ == '+' || *p_ == '-')) ++p_;
      if (p_ >= end_ || *p_ < '0' || *p_ > '9') return fail("invalid exponent");
      while (p_ < end_ && *p_ >= '0' && *p_ <= '9') ++p_;
    }
    const std::string text(begin, static_cast<size_t>(p_ - begin));
    if (integral) {
      errno = 0;
      char* endp = nullptr;
      const long long v = std::strtoll(text.c_str(), &endp, 10);
      if (errno == 0 && endp && *endp == '\0') {
        *out = Json::integer(static_cast<int64_t>(v));
        return true;
      }
    }
    errno = 0;
    char* endp = nullptr;
    const double d = std::strtod(text.c_str(), &endp);
    if (endp == nullptr || *endp != '\0' || !std::isfinite(d)) {
      return fail("number out of range");
    }
    (void)negative;
    *out = Json::real(d);
    return true;
  }

  const char* p_;
  const char* const end_;
  const char* start_ = nullptr;
  std::string* error_;
};

}  // namespace

Json Json::boolean(bool v) {
  Json j;
  j.type_ = Type::Bool;
  j.bool_ = v;
  return j;
}

Json Json::integer(int64_t v) {
  Json j;
  j.type_ = Type::Number;
  j.isInt_ = true;
  j.int_ = v;
  return j;
}

Json Json::real(double v) {
  Json j;
  j.type_ = Type::Number;
  j.isInt_ = false;
  j.real_ = v;
  return j;
}

Json Json::string(std::string v) {
  Json j;
  j.type_ = Type::String;
  j.str_ = std::move(v);
  return j;
}

Json Json::array() {
  Json j;
  j.type_ = Type::Array;
  return j;
}

Json Json::object() {
  Json j;
  j.type_ = Type::Object;
  return j;
}

bool Json::asBool(bool fallback) const {
  if (type_ == Type::Bool) return bool_;
  if (type_ == Type::Number) return int_ != 0 || real_ != 0.0;
  return fallback;
}

int64_t Json::asInt64(int64_t fallback) const {
  if (type_ != Type::Number) return fallback;
  if (isInt_) return int_;
  return static_cast<int64_t>(real_);
}

double Json::asDouble(double fallback) const {
  if (type_ != Type::Number) return fallback;
  return isInt_ ? static_cast<double>(int_) : real_;
}

bool Json::isInteger() const { return type_ == Type::Number && isInt_; }

const std::string& Json::asString() const {
  static const std::string kEmpty;
  return type_ == Type::String ? str_ : kEmpty;
}

size_t Json::size() const {
  if (type_ == Type::Array) return arr_.size();
  if (type_ == Type::Object) return obj_.size();
  return 0;
}

const Json& Json::at(size_t index) const {
  static const Json kNull;
  if (type_ != Type::Array || index >= arr_.size()) return kNull;
  return arr_[index];
}

Json& Json::push(Json value) {
  if (type_ != Type::Array) {
    type_ = Type::Array;
    arr_.clear();
  }
  arr_.push_back(std::move(value));
  return arr_.back();
}

bool Json::has(const std::string& key) const { return findMember(key) != nullptr; }

const Json& Json::operator[](const std::string& key) const {
  const Json* found = findMember(key);
  static const Json kNull;
  return found != nullptr ? *found : kNull;
}

Json& Json::set(std::string key, Json value) {
  if (type_ != Type::Object) {
    type_ = Type::Object;
    obj_.clear();
  }
  for (auto& kv : obj_) {
    if (kv.first == key) {
      kv.second = std::move(value);
      return kv.second;
    }
  }
  obj_.emplace_back(std::move(key), std::move(value));
  return obj_.back().second;
}

void Json::erase(const std::string& key) {
  for (auto it = obj_.begin(); it != obj_.end(); ++it) {
    if (it->first == key) {
      obj_.erase(it);
      return;
    }
  }
}

const Json* Json::findMember(const std::string& key) const {
  if (type_ != Type::Object) return nullptr;
  for (const auto& kv : obj_) {
    if (kv.first == key) return &kv.second;
  }
  return nullptr;
}

std::vector<std::string> Json::keys() const {
  std::vector<std::string> out;
  out.reserve(obj_.size());
  for (const auto& kv : obj_) out.push_back(kv.first);
  return out;
}

std::string Json::getString(const std::string& key, const std::string& fallback) const {
  const Json* v = findMember(key);
  if (v == nullptr || v->type_ != Type::String) return fallback;
  return v->str_;
}

int64_t Json::getInt64(const std::string& key, int64_t fallback) const {
  const Json* v = findMember(key);
  return v == nullptr ? fallback : v->asInt64(fallback);
}

double Json::getDouble(const std::string& key, double fallback) const {
  const Json* v = findMember(key);
  return v == nullptr ? fallback : v->asDouble(fallback);
}

bool Json::getBool(const std::string& key, bool fallback) const {
  const Json* v = findMember(key);
  return v == nullptr ? fallback : v->asBool(fallback);
}

std::string Json::dump() const {
  std::string out;
  out.reserve(64);
  dumpTo(out);
  return out;
}

void Json::dumpTo(std::string& out) const {
  switch (type_) {
    case Type::Null: out += "null"; break;
    case Type::Bool: out += bool_ ? "true" : "false"; break;
    case Type::Number: dumpNumber(out, *this); break;
    case Type::String: dumpString(out, str_); break;
    case Type::Array: {
      out.push_back('[');
      for (size_t i = 0; i < arr_.size(); ++i) {
        if (i != 0) out.push_back(',');
        arr_[i].dumpTo(out);
      }
      out.push_back(']');
      break;
    }
    case Type::Object: {
      out.push_back('{');
      bool first = true;
      for (const auto& kv : obj_) {
        if (!first) out.push_back(',');
        first = false;
        dumpString(out, kv.first);
        out.push_back(':');
        kv.second.dumpTo(out);
      }
      out.push_back('}');
      break;
    }
  }
}

Json Json::parse(const std::string& text, std::string* error) {
  Parser p(text.data(), text.size(), error);
  Json out;
  if (!p.parse(&out)) return Json();
  return out;
}

Json Json::parse(const char* data, size_t len, std::string* error) {
  if (data == nullptr) {
    if (error) *error = "null input";
    return Json();
  }
  return parse(std::string(data, len), error);
}

Json errorObject(const std::string& message) {
  Json obj = Json::object();
  obj.set("error", Json::string(message));
  return obj;
}

}  // namespace fp
