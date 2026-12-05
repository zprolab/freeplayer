// FreePlayer core — platform-neutral URL-scheme serving (C ABI implementation).
//
// Every host serves the same two URL schemes:
//   • app://<path>   — bundled web assets (the UI)
//   • media://<path> — library audio with HTTP Range support
// The WebKit scheme handler, a WebView2 resource filter and the headless dev
// host differ only in how they hand bytes to the web engine, so the lookup,
// MIME table, library containment, Range parsing and the navigation lockdown
// policy live here (and are unit-tested) instead of in each host.

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>

#include "fp/core.h"
#include "fp/core.hpp"
#include "fp/platform.hpp"

namespace {

constexpr int64_t kMaxAssetBytes = 32 * 1024 * 1024;

const char* mimeForExtension(const std::string& path) {
  const size_t dot = path.find_last_of('.');
  if (dot == std::string::npos) return "application/octet-stream";
  std::string ext = path.substr(dot + 1);
  for (char& c : ext) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  // Keep this table in sync with the web bundle's asset types; it is the one
  // copy every host uses now.
  if (ext == "html" || ext == "htm") return "text/html; charset=utf-8";
  if (ext == "js" || ext == "mjs") return "text/javascript";
  if (ext == "css") return "text/css";
  if (ext == "json" || ext == "map") return "application/json";
  if (ext == "svg") return "image/svg+xml";
  if (ext == "woff2") return "font/woff2";
  if (ext == "woff") return "font/woff";
  if (ext == "ttf") return "font/ttf";
  if (ext == "ico") return "image/x-icon";
  if (ext == "flac") return "audio/flac";
  if (ext == "mp3") return "audio/mpeg";
  if (ext == "m4a" || ext == "mp4") return "audio/mp4";
  if (ext == "ogg" || ext == "oga" || ext == "opus") return "audio/ogg";
  if (ext == "wav") return "audio/wav";
  if (ext == "aac") return "audio/aac";
  if (ext == "webm") return "video/webm";
  if (ext == "m4v") return "video/mp4";
  if (ext == "jpg" || ext == "jpeg") return "image/jpeg";
  if (ext == "png") return "image/png";
  if (ext == "webp") return "image/webp";
  if (ext == "gif") return "image/gif";
  if (ext == "lrc" || ext == "txt") return "text/plain; charset=utf-8";
  if (ext == "ape") return "audio/x-ape";
  if (ext == "wv") return "audio/x-wavpack";
  if (ext == "tak") return "audio/x-tak";
  if (ext == "ac3") return "audio/ac3";
  if (ext == "dts") return "audio/vnd.dts";
  if (ext == "amr") return "audio/amr";
  return "application/octet-stream";
}

std::string percentDecode(const std::string& input) {
  std::string out;
  out.reserve(input.size());
  for (size_t i = 0; i < input.size(); ++i) {
    if (input[i] == '%') {
      if (i + 2 >= input.size()) return std::string();
      auto hex = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
      };
      const int hi = hex(input[i + 1]);
      const int lo = hex(input[i + 2]);
      if (hi < 0 || lo < 0) return std::string();
      out.push_back(static_cast<char>((hi << 4) | lo));
      i += 2;
    } else {
      out.push_back(input[i]);
    }
  }
  return out;
}

/// Strip scheme, query and fragment; decode percent escapes; return the
/// relative path without a leading slash.
std::string assetRelativePath(const std::string& url) {
  std::string text = url;
  const size_t scheme = text.find("://");
  if (scheme != std::string::npos) text = text.substr(scheme + 3);
  // Drop "host" part: app:///assets/x → /assets/x and app://assets/x → assets/x.
  const size_t query = text.find_first_of("?#");
  if (query != std::string::npos) text = text.substr(0, query);
  text = percentDecode(text);
  while (!text.empty() && (text.front() == '/' || text.front() == '\\')) {
    text.erase(text.begin());
  }
  if (text.empty()) text = "index.html";
  return text;
}

/// Resolve the asset under `web_root` and reject escapes. Returns the absolute
/// file path, or an empty string when the path is invalid/denied.
std::string resolveAsset(const std::string& webRoot, const std::string& url) {
  if (webRoot.empty()) return std::string();
  const std::string root = fp::platform::canonicalize(webRoot);
  if (root.empty()) return std::string();
  const std::string relative = assetRelativePath(url);
  std::filesystem::path candidate = std::filesystem::path(relative).lexically_normal();
  if (candidate.empty() || candidate.is_absolute()) return std::string();
  for (const auto& part : candidate) {
    if (part == "..") return std::string();  // traversal
  }
  const std::string joined = (std::filesystem::path(root) / candidate).string();
  const std::string resolved = fp::platform::canonicalize(joined);
  if (resolved.empty()) return std::string();
  const char separator = fp::platform::separator();
  if (resolved != root && resolved.rfind(root + separator, 0) != 0) return std::string();
  std::error_code ec;
  if (!std::filesystem::is_regular_file(resolved, ec) || ec) return std::string();
  const auto size = std::filesystem::file_size(resolved, ec);
  if (ec || size > static_cast<uint64_t>(kMaxAssetBytes)) return std::string();
  return resolved;
}

void copyText(const std::string& text, char* out, size_t cap) {
  if (out == nullptr || cap == 0) return;
  const size_t length = std::min(text.size(), cap - 1);
  std::memcpy(out, text.data(), length);
  out[length] = '\0';
}

/// Parsed HTTP Range. `valid=false` means the header was syntactically
/// unsupported/unsatisfiable (RFC 7233 → 416).
struct RangeSpec {
  bool present = false;
  bool valid = true;
  int64_t start = 0;
  int64_t end = 0;  // inclusive
};

bool parseNonNegative(const std::string& text, int64_t* value) {
  if (text.empty()) return false;
  int64_t result = 0;
  for (char c : text) {
    if (c < '0' || c > '9') return false;
    if (result > (INT64_MAX - (c - '0')) / 10) return false;
    result = result * 10 + (c - '0');
  }
  *value = result;
  return true;
}

RangeSpec parseRange(const std::string& header, int64_t fileSize) {
  RangeSpec spec;
  if (header.empty()) return spec;
  if (fileSize <= 0) {
    // A present range can never be satisfied on an empty file; the old suffix
    // branch happened to reject -N but "bytes=0-" would have built an invalid
    // Content-Range (bytes 0--1/0).
    spec.present = true;
    spec.valid = false;
    return spec;
  }
  std::string lower = header;
  for (char& c : lower) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  if (lower.rfind("bytes=", 0) != 0) {
    spec.valid = false;
    return spec;
  }
  std::string rest = header.substr(6);
  while (!rest.empty() && rest.back() == ' ') rest.pop_back();
  spec.present = true;
  spec.end = fileSize > 0 ? fileSize - 1 : 0;
  if (!rest.empty() && rest.front() == '-') {
    // Suffix range: the last N bytes.
    int64_t suffix = 0;
    if (!parseNonNegative(rest.substr(1), &suffix) || suffix <= 0 || fileSize <= 0) {
      spec.valid = false;
      return spec;
    }
    spec.start = suffix >= fileSize ? 0 : fileSize - suffix;
    spec.end = fileSize - 1;
    return spec;
  }
  const size_t dash = rest.find('-');
  if (dash == std::string::npos) {
    spec.valid = false;
    return spec;
  }
  int64_t start = 0;
  if (!parseNonNegative(rest.substr(0, dash), &start)) {
    spec.valid = false;
    return spec;
  }
  spec.start = start;
  const std::string endText = rest.substr(dash + 1);
  if (!endText.empty()) {
    int64_t end = 0;
    if (!parseNonNegative(endText, &end) || end < start) {
      spec.valid = false;
      return spec;
    }
    spec.end = end;
  }
  if (spec.end >= fileSize) spec.end = fileSize > 0 ? fileSize - 1 : 0;
  if (spec.end < spec.start) {
    spec.valid = false;
    return spec;
  }
  return spec;
}

std::string parseScheme(const std::string& url) {
  const size_t pos = url.find("://");
  if (pos == std::string::npos) return std::string();
  std::string scheme = url.substr(0, pos);
  for (char& c : scheme) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return scheme;
}

void parseAuthority(const std::string& url, std::string* host, int* port) {
  host->clear();
  *port = -1;
  const size_t pos = url.find("://");
  if (pos == std::string::npos) return;
  std::string rest = url.substr(pos + 3);
  const size_t slash = rest.find('/');
  if (slash != std::string::npos) rest = rest.substr(0, slash);
  const size_t at = rest.rfind('@');
  if (at != std::string::npos) rest = rest.substr(at + 1);
  if (!rest.empty() && rest.front() == '[') {
    // IPv6 literal.
    const size_t close = rest.find(']');
    if (close == std::string::npos) return;
    *host = rest.substr(1, close - 1);
    if (close + 1 < rest.size() && rest[close + 1] == ':') {
      int64_t value = 0;
      if (parseNonNegative(rest.substr(close + 2), &value)) *port = static_cast<int>(value);
    }
    return;
  }
  const size_t colon = rest.rfind(':');
  if (colon != std::string::npos) {
    int64_t value = 0;
    if (parseNonNegative(rest.substr(colon + 1), &value)) *port = static_cast<int>(value);
    rest = rest.substr(0, colon);
  }
  *host = rest;
}

bool sameOrigin(const std::string& a, const std::string& b) {
  const std::string schemeA = parseScheme(a);
  const std::string schemeB = parseScheme(b);
  if (schemeA.empty() || schemeA != schemeB) return false;
  std::string hostA;
  std::string hostB;
  int portA = -1;
  int portB = -1;
  parseAuthority(a, &hostA, &portA);
  parseAuthority(b, &hostB, &portB);
  if (hostA.empty() || hostA != hostB) return false;
  const int defaultPort = schemeA == "https" ? 443 : 80;
  return (portA < 0 ? defaultPort : portA) == (portB < 0 ? defaultPort : portB);
}

}  // namespace

struct fp_media_stream {
  std::ifstream file;
  int64_t remaining = 0;
};

extern "C" {

int fp_core_asset_lookup(const char* webRoot, const char* url, char* mimeOut,
                         size_t mimeCap, int64_t* sizeOut) {
  if (webRoot == nullptr || url == nullptr) return 0;
  const std::string file = resolveAsset(webRoot, url);
  if (file.empty()) return 0;
  std::error_code ec;
  const auto size = std::filesystem::file_size(file, ec);
  if (ec) return 0;
  if (sizeOut != nullptr) *sizeOut = static_cast<int64_t>(size);
  if (mimeOut != nullptr) copyText(mimeForExtension(file), mimeOut, mimeCap);
  return 1;
}

int fp_core_asset_read(const char* webRoot, const char* url, char* out, size_t cap,
                       int64_t* sizeOut) {
  if (webRoot == nullptr || url == nullptr) return 0;
  const std::string file = resolveAsset(webRoot, url);
  if (file.empty()) return 0;
  std::ifstream in(file, std::ios::binary);
  if (!in) return 0;
  in.seekg(0, std::ios::end);
  const std::streamoff length = in.tellg();
  if (length < 0) return 0;
  if (sizeOut != nullptr) *sizeOut = static_cast<int64_t>(length);
  if (out == nullptr) return 1;
  if (static_cast<int64_t>(cap) < length) return -1;
  in.seekg(0, std::ios::beg);
  in.read(out, length);
  if (!in) return 0;
  return 1;
}

int fp_core_media_open(const char* path, const char* rangeHeader,
                       fp_media_stream** streamOut, int64_t* totalOut,
                       int64_t* offsetOut, int64_t* lengthOut, int* partialOut,
                       char* mimeOut, size_t mimeCap) {
  if (path == nullptr || streamOut == nullptr) return 0;
  *streamOut = nullptr;
  const std::string file(path);
  if (file.empty()) return 0;
  // The same policy the scheme handler used to re-implement in Swift: a file
  // may only stream when it is inside the library and an allowed audio type.
  if (!fp::Core::instance().isPathInLibrary(file)) return -3;
  if (!fp::Core::instance().isAudioPath(file)) return -3;
  std::error_code ec;
  if (!std::filesystem::is_regular_file(file, ec) || ec) return 0;
  const auto fileSize = static_cast<int64_t>(std::filesystem::file_size(file, ec));
  if (ec) return 0;

  const RangeSpec spec = parseRange(rangeHeader != nullptr ? rangeHeader : "", fileSize);
  if (totalOut != nullptr) *totalOut = fileSize;
  if (mimeOut != nullptr) copyText(mimeForExtension(file), mimeOut, mimeCap);
  if (!spec.valid) return -2;  // unsatisfiable → host answers 416

  const int64_t start = spec.present ? spec.start : 0;
  const int64_t end = spec.present ? spec.end : fileSize - 1;
  const int64_t length = fileSize == 0 ? 0 : end - start + 1;
  if (offsetOut != nullptr) *offsetOut = start;
  if (lengthOut != nullptr) *lengthOut = length;
  if (partialOut != nullptr) *partialOut = spec.present ? 1 : 0;

  auto* stream = new fp_media_stream();
  stream->file.open(file, std::ios::binary);
  if (!stream->file) {
    delete stream;
    return 0;
  }
  stream->file.seekg(static_cast<std::streamoff>(start), std::ios::beg);
  if (!stream->file) {
    delete stream;
    return 0;
  }
  stream->remaining = length;
  *streamOut = stream;
  return 1;
}

int64_t fp_core_media_read(fp_media_stream* stream, void* buffer, int64_t capacity) {
  if (stream == nullptr || buffer == nullptr || capacity <= 0) return -1;
  if (stream->remaining <= 0) return 0;
  const int64_t want = std::min(capacity, stream->remaining);
  stream->file.read(static_cast<char*>(buffer), static_cast<std::streamsize>(want));
  const std::streamsize got = stream->file.gcount();
  if (got <= 0) return stream->file.eof() ? 0 : -1;
  stream->remaining -= static_cast<int64_t>(got);
  return static_cast<int64_t>(got);
}

void fp_core_media_close(fp_media_stream* stream) {
  if (stream == nullptr) return;
  if (stream->file.is_open()) stream->file.close();
  delete stream;
}

int fp_core_navigation_allowed(const char* url, const char* mainUrl,
                               const char* uiSchemes, int bundled) {
  if (url == nullptr || *url == '\0') return 0;
  const std::string target(url);
  const std::string scheme = parseScheme(target);
  if (scheme.empty()) return 0;

  if (uiSchemes != nullptr) {
    std::string list(uiSchemes);
    size_t start = 0;
    while (start <= list.size()) {
      const size_t comma = list.find(',', start);
      std::string item = list.substr(start, comma == std::string::npos
                                               ? std::string::npos
                                               : comma - start);
      while (!item.empty() && item.front() == ' ') item.erase(item.begin());
      while (!item.empty() && item.back() == ' ') item.pop_back();
      for (char& c : item) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
      if (!item.empty() && item == scheme) return 1;
      if (comma == std::string::npos) break;
      start = comma + 1;
    }
  }
  if (bundled != 0 || mainUrl == nullptr || *mainUrl == '\0') return 0;
  return sameOrigin(target, std::string(mainUrl)) ? 1 : 0;
}

void fp_core_diagnostic_channel(const char* channel, const char* message) {
  fp::Core::instance().diagnosticChannel(channel != nullptr ? channel : "",
                                        message != nullptr ? message : "");
}

}  // extern "C"
