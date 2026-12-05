// FreePlayer core — cross-OS safe file names (D6: one library on an external
// drive, read and written by macOS and Windows).
//
// Pure functions: no filesystem access, no platform headers. The rules are the
// portable superset, i.e. a name produced here is valid on both POSIX and
// Windows, so the result does not depend on the current host OS.

#include "fp/paths.hpp"

#include <cstddef>
#include <string>
#include <vector>

namespace fp {
namespace paths {
namespace {

// Windows forbids these characters in a file name; '/' and '\\' are included
// because a component must never smuggle a separator (S4 traversal defence).
// Control bytes and DEL are forbidden as well.
bool isForbiddenNameByte(unsigned char c) {
  if (c < 0x20 || c == 0x7F) return true;
  switch (c) {
    case '<':
    case '>':
    case ':':
    case '"':
    case '/':
    case '\\':
    case '|':
    case '?':
    case '*':
      return true;
    default:
      return false;
  }
}

char asciiLower(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
}

std::string asciiLowerCopy(const std::string& s) {
  std::string out = s;
  for (char& c : out) c = asciiLower(c);
  return out;
}

std::string trimTrailingDotsSpaces(std::string s) {
  while (!s.empty() && (s.back() == '.' || s.back() == ' ')) s.pop_back();
  return s;
}

// CON, PRN, AUX, NUL, COM1-9, LPT1-9. `base` is the part before the first dot,
// lower-cased and with trailing dots/spaces removed ("NUL.txt" and "con " are
// both device names on Windows). Superscript variants (COM¹…) are not
// produced by the app and are intentionally not special-cased.
bool isReservedDeviceName(const std::string& base) {
  if (base.empty()) return false;
  if (base == "con" || base == "prn" || base == "aux" || base == "nul") return true;
  if (base.size() == 4) {
    const bool com = base.compare(0, 3, "com") == 0;
    const bool lpt = base.compare(0, 3, "lpt") == 0;
    if ((com || lpt) && base[3] >= '1' && base[3] <= '9') return true;
  }
  return false;
}

// Decode one UTF-8 code point at `i`. Returns its byte length and stores the
// code point; invalid bytes are treated as a single one-byte/one-unit sequence
// so truncation never splits a valid sequence nor drops invalid input.
std::size_t decodeUtf8(const std::string& s, std::size_t i, unsigned& codePoint) {
  const unsigned char lead = static_cast<unsigned char>(s[i]);
  codePoint = lead;
  if (lead < 0x80) return 1;
  const std::size_t remaining = s.size() - i;
  auto continuation = [&](std::size_t k) {
    return (static_cast<unsigned char>(s[i + k]) & 0xC0) == 0x80;
  };
  if ((lead & 0xE0) == 0xC0 && remaining >= 2 && continuation(1)) {
    codePoint = ((lead & 0x1Fu) << 6) | (static_cast<unsigned char>(s[i + 1]) & 0x3Fu);
    return 2;
  }
  if ((lead & 0xF0) == 0xE0 && remaining >= 3 && continuation(1) && continuation(2)) {
    codePoint = ((lead & 0x0Fu) << 12) |
                ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 6) |
                (static_cast<unsigned char>(s[i + 2]) & 0x3Fu);
    return 3;
  }
  if ((lead & 0xF8) == 0xF0 && remaining >= 4 && continuation(1) && continuation(2) &&
      continuation(3)) {
    codePoint = ((lead & 0x07u) << 18) |
                ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 12) |
                ((static_cast<unsigned char>(s[i + 2]) & 0x3Fu) << 6) |
                (static_cast<unsigned char>(s[i + 3]) & 0x3Fu);
    return 4;
  }
  return 1;  // invalid/truncated sequence: count the byte, never merge it
}

// Length of `s` in UTF-16 code units. The D6 limits are stated in characters
// and Windows counts UTF-16 code units (MAX_PATH); non-BMP code points count 2.
std::size_t utf16Units(const std::string& s) {
  std::size_t units = 0;
  for (std::size_t i = 0; i < s.size();) {
    unsigned codePoint = 0;
    i += decodeUtf8(s, i, codePoint);
    units += codePoint >= 0x10000 ? 2 : 1;
  }
  return units;
}

std::string truncateToUtf16Units(const std::string& s, std::size_t maxUnits) {
  std::size_t used = 0;
  std::size_t i = 0;
  while (i < s.size()) {
    unsigned codePoint = 0;
    const std::size_t length = decodeUtf8(s, i, codePoint);
    const std::size_t units = codePoint >= 0x10000 ? 2 : 1;
    if (used + units > maxUnits) break;
    used += units;
    i += length;
  }
  return s.substr(0, i);
}

// Cap in UTF-8 bytes without splitting a multi-byte sequence: step back from
// the cut point while it would land on a continuation byte.
std::string truncateToUtf8Bytes(const std::string& s, std::size_t maxBytes) {
  if (s.size() <= maxBytes) return s;
  std::size_t cut = maxBytes;
  while (cut > 0 && (static_cast<unsigned char>(s[cut]) & 0xC0) == 0x80) --cut;
  return s.substr(0, cut);
}

constexpr std::size_t kMaxComponentBytes = 255;
constexpr std::size_t kMaxRelativeUnits = 240;

}  // namespace

std::string sanitizeName(const std::string& name, Style /*style*/) {
  std::string sanitized;
  sanitized.reserve(name.size());
  for (const unsigned char c : name) {
    sanitized.push_back(isForbiddenNameByte(c) ? '_' : static_cast<char>(c));
  }

  sanitized = trimTrailingDotsSpaces(std::move(sanitized));
  if (sanitized.empty()) return "unknown";

  // Device-name check on the part before the first dot, with the same trailing
  // dot/space trimming Windows applies ("CON .txt" is still CON).
  const std::size_t dot = sanitized.find('.');
  std::string devicePart =
      sanitized.substr(0, dot == std::string::npos ? sanitized.size() : dot);
  devicePart = asciiLowerCopy(trimTrailingDotsSpaces(std::move(devicePart)));
  if (isReservedDeviceName(devicePart)) sanitized.insert(sanitized.begin(), '_');

  sanitized = truncateToUtf8Bytes(sanitized, kMaxComponentBytes);
  sanitized = trimTrailingDotsSpaces(std::move(sanitized));
  if (sanitized.empty()) return "unknown";
  return sanitized;
}

std::string sanitizeRelativePath(const std::string& relative, Style style) {
  std::vector<std::string> parts;
  std::string current;
  parts.reserve(8);
  // Both separators are split for both styles: sanitizeName() would replace
  // either of them with '_' anyway, and a path produced on Windows must be
  // accepted when the library moves to macOS.
  for (std::size_t i = 0; i <= relative.size(); ++i) {
    if (i == relative.size() || relative[i] == '/' || relative[i] == '\\') {
      if (!current.empty() && current != ".") parts.push_back(current);
      current.clear();
      continue;
    }
    current.push_back(relative[i]);
  }
  if (parts.empty()) return "unknown";

  const char separator = style == Style::Windows ? '\\' : '/';
  std::string out;
  std::size_t usedUnits = 0;
  for (const std::string& part : parts) {
    const std::string clean = sanitizeName(part, style);
    const std::size_t separatorUnits = out.empty() ? 0 : 1;
    const std::size_t partUnits = utf16Units(clean);
    if (usedUnits + separatorUnits + partUnits <= kMaxRelativeUnits) {
      if (!out.empty()) out.push_back(separator);
      out += clean;
      usedUnits += separatorUnits + partUnits;
      continue;
    }
    // The path budget is exhausted inside this component: truncate it to what
    // is left and stop. Truncating can expose a trailing dot/space, so trim
    // once more; anything left empty ends the path there.
    const std::size_t available =
        kMaxRelativeUnits > usedUnits + separatorUnits
            ? kMaxRelativeUnits - usedUnits - separatorUnits
            : 0;
    if (available == 0) break;
    std::string cut = trimTrailingDotsSpaces(truncateToUtf16Units(clean, available));
    if (!cut.empty()) {
      if (!out.empty()) out.push_back(separator);
      out += cut;
    }
    break;
  }
  return out.empty() ? std::string("unknown") : out;
}

}  // namespace paths
}  // namespace fp
