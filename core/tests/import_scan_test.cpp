// FreePlayer core — import scan + safe album component tests.
//
// Ports shell/Tests/UnitTests/ImportPipelineTests.swift (the S7 caps, hidden
// entries and the audio allowlist) and the S4 safePathComponent rule from
// ImportPipeline.swift:52-59.

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

#include "fp/import.hpp"
#include "test_util.hpp"

namespace fs = std::filesystem;
namespace fimport = fp::import;

namespace {

using Bytes = std::string;

std::string writeBytes(const std::string& dir, const std::string& name,
                       const Bytes& bytes) {
  const fs::path path = fs::path(dir) / name;
  std::error_code ec;
  fs::create_directories(path.parent_path(), ec);
  std::ofstream out(path.string(), std::ios::binary | std::ios::trunc);
  out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  out.close();
  return path.string();
}

/// Minimal RIFF/WAVE file: only the structure matters for the scan.
Bytes wavBytes(uint32_t sampleRate, uint16_t channels, uint16_t bits,
               uint32_t dataBytes) {
  auto le16 = [](uint16_t v) {
    Bytes out(2, '\0');
    out[0] = static_cast<char>(v & 0xff);
    out[1] = static_cast<char>((v >> 8) & 0xff);
    return out;
  };
  auto le32 = [](uint32_t v) {
    Bytes out(4, '\0');
    out[0] = static_cast<char>(v & 0xff);
    out[1] = static_cast<char>((v >> 8) & 0xff);
    out[2] = static_cast<char>((v >> 16) & 0xff);
    out[3] = static_cast<char>((v >> 24) & 0xff);
    return out;
  };
  const uint32_t blockAlign = static_cast<uint32_t>(channels) * (bits / 8);
  const uint32_t byteRate = sampleRate * blockAlign;
  Bytes fmt = "fmt ";
  fmt += le32(16);
  fmt += le16(1) + le16(channels) + le32(sampleRate) + le32(byteRate) +
         le16(static_cast<uint16_t>(blockAlign)) + le16(bits);
  Bytes data = "data";
  data += le32(dataBytes);
  data += Bytes(dataBytes, '\0');
  Bytes out = "RIFF";
  out += le32(static_cast<uint32_t>(4 + fmt.size() + data.size()));
  out += "WAVE";
  out += fmt;
  out += data;
  return out;
}

std::vector<std::string> sorted(std::vector<std::string> values) {
  std::sort(values.begin(), values.end());
  return values;
}

std::vector<std::string> relativeTo(const std::vector<std::string>& paths,
                                    const std::string& root) {
  std::vector<std::string> names;
  for (const std::string& path : paths) {
    // generic_string(): the assertions below spell nested names with '/', the
    // one spelling that is the same on every host (a Windows scan reports '\').
    names.push_back(fs::path(path).lexically_relative(root).generic_string());
  }
  return names;
}

}  // namespace

// ── recursive collection ───────────────────────────────────────────────────

FP_TEST(import_scan_recursive_collects_audio_files) {
  const std::string root = fptest::tempDir("scan_recursive");
  writeBytes(root, "a.wav", wavBytes(8000, 1, 16, 16));
  writeBytes(root, "sub/b.mp3", "not really audio, scan only looks at names");
  writeBytes(root, "sub/deep/c.flac", "x");

  const fimport::ScanResult result = fimport::scanAudioFiles(root);
  FP_CHECK(!result.truncated);
  FP_CHECK_EQ(result.files.size(), static_cast<size_t>(3));
  const std::vector<std::string> names = sorted(relativeTo(result.files, root));
  FP_CHECK_EQ(names[0], std::string("a.wav"));
  FP_CHECK_EQ(names[1], std::string("sub/b.mp3"));
  FP_CHECK_EQ(names[2], std::string("sub/deep/c.flac"));
  // Every entry is counted, directories included.
  FP_CHECK(result.scannedCount >= 5);
  fptest::removeDir(root);
}

FP_TEST(import_scan_skips_hidden_files_and_dirs) {
  const std::string root = fptest::tempDir("scan_hidden");
  writeBytes(root, "visible.wav", "x");
  writeBytes(root, ".hidden.wav", "x");
  writeBytes(root, ".hiddendir/inside.wav", "x");
  writeBytes(root, "visible/kept.wav", "x");
  writeBytes(root, "visible/.hidden2.wav", "x");

  const fimport::ScanResult result = fimport::scanAudioFiles(root);
  // ".hiddendir" must NOT be descended into: inside.wav never appears.
  const std::vector<std::string> names = sorted(relativeTo(result.files, root));
  FP_CHECK_EQ(names.size(), static_cast<size_t>(2));
  FP_CHECK_EQ(names[0], std::string("visible.wav"));
  FP_CHECK_EQ(names[1], std::string("visible/kept.wav"));
  // Hidden entries are still enumerated (and therefore counted) before being
  // dropped: visible.wav, .hidden.wav, .hiddendir, visible(+3 entries).
  FP_CHECK_EQ(result.scannedCount, static_cast<int64_t>(6));
  fptest::removeDir(root);
}

FP_TEST(import_scan_filters_non_audio_extensions) {
  const std::string root = fptest::tempDir("scan_filter");
  writeBytes(root, "song.wav", "x");
  writeBytes(root, "notes.txt", "x");
  writeBytes(root, "track.wma", "x");   // deliberately not in the allowlist
  writeBytes(root, "no-extension", "x");
  writeBytes(root, "cover.jpg", "x");

  const fimport::ScanResult result = fimport::scanAudioFiles(root);
  const std::vector<std::string> names = sorted(relativeTo(result.files, root));
  FP_CHECK_EQ(names.size(), static_cast<size_t>(1));
  FP_CHECK_EQ(names[0], std::string("song.wav"));
  fptest::removeDir(root);
}

FP_TEST(import_scan_does_not_follow_symlinks) {
  const std::string root = fptest::tempDir("scan_links");
  const std::string outside = fptest::tempDir("scan_links_outside");
  writeBytes(outside, "outside.wav", "x");
  writeBytes(root, "local.wav", "x");
  std::error_code ec;
  fs::create_directory_symlink(outside, fs::path(root) / "linkdir", ec);
  FP_CHECK(!ec);
  fs::create_symlink(fs::path(root) / "local.wav", fs::path(root) / "linkfile.wav", ec);
  FP_CHECK(!ec);

  // FileManager.enumerator never descends a symlinked directory and
  // attributesOfItem reports the link itself, not its target.
  const fimport::ScanResult result = fimport::scanAudioFiles(root);
  const std::vector<std::string> names = sorted(relativeTo(result.files, root));
  FP_CHECK_EQ(names.size(), static_cast<size_t>(2));
  FP_CHECK_EQ(names[0], std::string("linkfile.wav"));
  FP_CHECK_EQ(names[1], std::string("local.wav"));
  for (const std::string& name : names) {
    FP_CHECK(name.find("outside.wav") == std::string::npos);
  }
  fptest::removeDir(root);
  fptest::removeDir(outside);
}

// ── caps ───────────────────────────────────────────────────────────────────

FP_TEST(import_scan_entry_cap_truncates) {
  const std::string root = fptest::tempDir("scan_cap");
  for (int i = 0; i < 12; ++i) {
    writeBytes(root, "track" + std::to_string(i) + ".wav", "x");
  }
  fimport::detail::ScanLimits limits;
  limits.maxEntries = 10;
  const fimport::ScanResult result =
      fimport::detail::scanAudioFilesWithLimits(root, limits);
  // The entry that trips the cap is not processed (ImportPipeline.swift:33).
  FP_CHECK(result.truncated);
  FP_CHECK_EQ(result.scannedCount, static_cast<int64_t>(10));
  FP_CHECK_EQ(result.files.size(), static_cast<size_t>(9));
  fptest::removeDir(root);
}

FP_TEST(import_scan_deadline_truncates) {
  const std::string root = fptest::tempDir("scan_deadline");
  writeBytes(root, "a.wav", "x");
  writeBytes(root, "b.wav", "x");
  fimport::detail::ScanLimits limits;
  limits.deadlineMillis = 0;  // deterministic "already out of time" seam
  const fimport::ScanResult result =
      fimport::detail::scanAudioFilesWithLimits(root, limits);
  FP_CHECK(result.truncated);
  FP_CHECK_EQ(result.scannedCount, static_cast<int64_t>(1));
  FP_CHECK(result.files.empty());
  fptest::removeDir(root);
}

FP_TEST(import_scan_empty_and_missing_roots) {
  const std::string empty = fptest::tempDir("scan_empty");
  const fimport::ScanResult emptyResult = fimport::scanAudioFiles(empty);
  FP_CHECK(emptyResult.files.empty());
  FP_CHECK_EQ(emptyResult.scannedCount, static_cast<int64_t>(0));
  FP_CHECK(!emptyResult.truncated);

  const fimport::ScanResult missing = fimport::scanAudioFiles(empty + "/nope");
  FP_CHECK(missing.files.empty());
  FP_CHECK_EQ(missing.scannedCount, static_cast<int64_t>(0));

  // FileManager.enumerator(atPath:) on a plain file yields nothing.
  const std::string file = writeBytes(empty, "a.wav", "x");
  const fimport::ScanResult onFile = fimport::scanAudioFiles(file);
  FP_CHECK(onFile.files.empty());
  FP_CHECK_EQ(onFile.scannedCount, static_cast<int64_t>(0));
  fptest::removeDir(empty);
}

// ── S4 safe album component ────────────────────────────────────────────────
// Legacy seam: the import pipeline itself now builds directory names with
// paths::sanitizeName() (see import_run_test.cpp for the production behaviour,
// including backslashes and Windows device names). This test pins the old
// helper's documented split-on-'/' contract so it cannot silently change while
// the declaration is still part of fp/import.hpp.

FP_TEST(import_safe_path_component_replaces_separators_and_dotdot) {
  using fimport::detail::safePathComponent;
  FP_CHECK_EQ(safePathComponent(""), std::string(""));
  FP_CHECK_EQ(safePathComponent("Artist"), std::string("Artist"));
  FP_CHECK_EQ(safePathComponent("."), std::string("_"));
  FP_CHECK_EQ(safePathComponent(".."), std::string("_"));
  // Split on '/', map "."/".." components to "_", re-join with "_".
  FP_CHECK_EQ(safePathComponent("a/b"), std::string("a_b"));
  FP_CHECK_EQ(safePathComponent("a/../b"), std::string("a___b"));
  FP_CHECK_EQ(safePathComponent("../../etc"), std::string("____etc"));
  FP_CHECK_EQ(safePathComponent("/"), std::string("_"));
  FP_CHECK_EQ(safePathComponent("AC/DC"), std::string("AC_DC"));
  // Backslashes are not separators on POSIX; Swift split on "/" only.
  FP_CHECK_EQ(safePathComponent("a\\b"), std::string("a\\b"));
}
