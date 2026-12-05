// FreePlayer portable core — audio metadata extraction.
//
// Port of shell/Sources/Core/Metadata.swift without AVFoundation: every field
// is read from the file bytes by the parsers in core/src/meta, so the core
// compiles on Windows/Linux where no Apple framework exists.
//
// The Swift extractor produced an untyped dictionary that the import pipeline
// and the bridge wrote straight into `tracks` (core/schema/000_tracks.sql).
// TrackMeta is that dictionary, typed. Conventions, all inherited from Swift:
//
//   * empty string / negative integer / 0 mean "not present". In particular
//     `artist` and `album` stay EMPTY when the file carries no tag; the Swift
//     dictionary substituted "Unknown Artist"/"Unknown Album", which are also
//     the DB column defaults, so the import layer applies those defaults when
//     it builds the row (Metadata.swift:676-677).
//   * `metaSource` is "file" when the file itself carried at least one readable
//     tag (the Swift `hasFileTags` test, Metadata.swift:610-614) and "filename"
//     for the filename-derived fallback. A valid audio file with no tags is
//     never an error.
//   * `duration`/`bitrate` are 0 when the container does not say.
//   * `coverSource` is "file" only when encoded artwork bytes were found.
#pragma once

#include <cstdint>
#include <string>

namespace fp {
namespace meta {

/// Encoded artwork exactly as stored in the file (no transcoding: the platform
/// cover writer decides what ImageIO/WIC can do with it).
struct Artwork {
  std::string bytes;  // encoded image bytes exactly as stored in the file
  std::string mime;   // "image/jpeg", "image/png", or empty when unknown
};

struct TrackMeta {
  // Column-compatible fields: empty string / negative / 0 mean "not present"
  // in the same way the Swift extractor omitted them.
  std::string title, artist, album, genre;
  int trackNumber = -1, discNumber = -1, year = -1;
  double duration = 0.0;
  int64_t bitrate = 0;  // bps (average), 0 when unknown
  int sampleRate = 0;
  int channels = 0;
  int64_t fileSize = 0;
  std::string fileFormat;  // lowercase extension, e.g. "flac"
  std::string fileName;    // last path component
  double replayGainGain = 0.0, replayGainPeak = 0.0;
  bool hasReplayGain = false;
  std::string lyrics;        // embedded lyrics text ("" when absent)
  std::string lyricsSource;  // "file" when embedded, "" otherwise
  std::string metaSource;    // "file" or "filename" (filename fallback)
  Artwork artwork;
  std::string coverSource;  // "" or the same vocabulary Metadata.swift used
};

/// Parse one file. Returns false + error only for I/O or unusable-container
/// failures; a valid audio file with no tags still returns true with
/// metaSource="filename" and best-effort fields. `out` is reset before parsing.
///
/// Thread-safety: no shared state, safe to call concurrently for distinct
/// files (the import pipeline extracts with bounded parallelism).
bool extract(const std::string& path, TrackMeta* out, std::string* error);

/// The sidecar .lrc lookup (Metadata.swift:48-73): same directory, same stem,
/// tolerant of downloader suffixes and prefix-style names. Returns "" when not
/// found. A numeric-suffixed stem ("song.12345.lrc", written by the host's
/// autoLrcPath) never prefix-matches a sibling track.
std::string findSidecarLrc(const std::string& audioPath);

/// Filename stem cleanup used by the import pipeline and autoLrcPath
/// (Metadata.swift cleanAudioStem, lines 34-44): strips a trailing
/// `_[A-Za-z]{1,4}` downloader suffix ("Artist - Title_EM" -> "Artist - Title").
std::string cleanAudioStem(const std::string& stem);

/// True when `ext` (with or without a leading dot, case-insensitive) is one the
/// app treats as audio. Kept here as a private copy of Paths.audioExtensions
/// (Paths.swift:15-18) because another module owns Paths; keep the two in sync.
bool isAudioExtension(const std::string& ext);

/// Convenience: isAudioExtension() of `path`'s extension.
bool isAudioFile(const std::string& path);

}  // namespace meta
}  // namespace fp
