// FreePlayer core — lexical path normalisation and containment.
//
// Pure functions: no filesystem access, no platform headers. The Windows
// grammar is selected by Style, so it is fully exercised by the macOS test
// suite (docs/multi-platform-shell-plan.md §11: "Windows semantics as
// injectable pure functions").

#include "fp/paths.hpp"

#include <cstddef>
#include <vector>

namespace fp {
namespace paths {
namespace {

bool isAsciiAlpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

char asciiUpper(char c) {
  return (c >= 'a' && c <= 'z') ? static_cast<char>(c - 'a' + 'A') : c;
}

char asciiLower(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
}

bool isSeparator(char c, Style style) {
  return c == '/' || (style == Style::Windows && c == '\\');
}

char separatorFor(Style style) {
  return style == Style::Windows ? '\\' : '/';
}

}  // namespace

std::string normalize(const std::string& path, Style style, bool foldCase) {
  if (path.empty()) return std::string();

  const bool windows = style == Style::Windows;
  const char separator = separatorFor(style);
  const std::size_t size = path.size();

  std::string drive;  // "C:" when a Windows drive prefix is present.
  bool absolute = false;
  bool unc = false;
  std::size_t i = 0;

  if (windows) {
    if (size >= 2 && isAsciiAlpha(path[0]) && path[1] == ':') {
      // Drive letter: always upper-cased. A separator after the colon makes it
      // an absolute drive root; "C:foo" is drive-relative (out of contract,
      // kept relative below).
      drive.push_back(asciiUpper(path[0]));
      drive.push_back(':');
      i = 2;
      if (i < size && isSeparator(path[i], style)) {
        absolute = true;
        ++i;  // consume one separator; further ones collapse as empty parts
      }
    } else if (size >= 2 && isSeparator(path[0], style) && isSeparator(path[1], style)) {
      // UNC root ("\\\\server\\share" or "//server/share").
      unc = true;
      absolute = true;
      i = 2;
    } else if (isSeparator(path[0], style)) {
      // Root-relative path ("\\foo"): keep exactly one leading separator.
      absolute = true;
      i = 1;
    }
  } else if (path[0] == '/') {
    // POSIX treats a leading "//" as absolute too; it collapses to a single
    // separator (the implementation-defined "//host" form is not used by the
    // app).
    absolute = true;
    i = 1;
  }

  std::vector<std::string> components;
  std::string current;
  for (; i <= size; ++i) {
    const bool atEnd = i == size;
    if (!atEnd && !isSeparator(path[i], style)) {
      current.push_back(path[i]);
      continue;
    }
    // Separator or end of input: finish the component.
    if (current.empty() || current == ".") {
      current.clear();
      continue;
    }
    if (current == "..") {
      current.clear();
      // Absolute roots clamp at the root; a UNC root stops at the share
      // ("\\\\server\\share" is the top, ".." must not pop the server or the
      // share). Relative paths keep leading ".." they cannot collapse.
      const std::size_t floor = unc ? 2 : 0;
      if (components.size() > floor) {
        components.pop_back();
      } else if (!absolute) {
        components.push_back("..");
      }
      continue;
    }
    components.push_back(current);
    current.clear();
  }

  std::string out;
  if (absolute) {
    if (unc) {
      out = "\\\\";  // "\\\\" — the UNC prefix
    } else if (!drive.empty()) {
      out = drive;
      out.push_back('\\');
    } else {
      out.push_back(separator);
    }
  } else if (!drive.empty()) {
    out = drive;  // drive-relative; no separator is inserted after the colon
  }

  for (std::size_t k = 0; k < components.size(); ++k) {
    if (k != 0) out.push_back(separator);
    out += components[k];
  }

  if (foldCase) {
    const std::size_t firstFoldable =
        (windows && !drive.empty() && out.size() >= 2) ? 2 : 0;
    for (std::size_t k = firstFoldable; k < out.size(); ++k) {
      out[k] = asciiLower(out[k]);
    }
  }
  return out;
}

bool isLexicallyInside(const std::string& root, const std::string& path, Style style) {
  // Windows volumes are case-insensitive; folding both sides is how the policy
  // stays correct on "c:\\music" vs "C:\\Music".
  const bool foldCase = style == Style::Windows;
  const std::string rootNorm = normalize(root, style, foldCase);
  const std::string pathNorm = normalize(path, style, foldCase);
  if (rootNorm.empty() || pathNorm.empty()) return false;
  if (rootNorm == pathNorm) return true;

  const char separator = separatorFor(style);
  if (rootNorm.back() == separator) {
    // Root form ("/", "C:\\", "\\"): everything absolute under it matches.
    return pathNorm.size() > rootNorm.size() &&
           pathNorm.compare(0, rootNorm.size(), rootNorm) == 0;
  }
  // Component boundary, not a raw prefix: "/libx" is not inside "/lib".
  return pathNorm.size() > rootNorm.size() &&
         pathNorm.compare(0, rootNorm.size(), rootNorm) == 0 &&
         pathNorm[rootNorm.size()] == separator;
}

}  // namespace paths
}  // namespace fp
