// FreePlayer core — cover-art and lyrics-file helpers (port of
// shell/Sources/Bridge/FPBridge+Media.swift and the reset-from-file flow in
// FPBridge+Tracks.swift:86-147).
//
// These are the media side effects of the library: the album's shared
// `.covers/cover.jpg`, the `data:` URL the renderer loads cover art from, and
// the `<stem>.<id>.lrc` slot the host writes lyrics into. Path decisions are
// policy decisions, so every function that writes or trusts a path takes the
// host's paths::LibraryPolicy (Core::makePolicy()).
//
// The platform-dependent side effects are injected through fp_host_services
// (core/src/host.hpp): reading a lyrics file needs the text decoder
// (UTF-8 -> GB18030 -> Shift_JIS -> EUC-KR -> Big5), saving a downloaded cover
// needs the image codec (ImageIO / WIC). The core owns the policy here — which
// path may be read, which bytes are acceptable, where the file goes — and the
// host owns the codec implementations.
#pragma once

#include <cstdint>
#include <string>

#include "fp/json.hpp"
#include "fp/library.hpp"
#include "fp/paths.hpp"

namespace fp {
namespace media {

/// Materialize embedded artwork at the album's shared `<albumDir>/.covers/
/// cover.jpg` and return the path to record (Metadata.swift:519-541).
///
/// The file is shared by every track in the album directory, so an existing
/// cover is reused only when it is byte-identical to the artwork being written:
/// "exists -> return" pinned the first artwork ever written for a directory, so
/// a re-import could not refresh it and every "Unknown Album" track in the
/// library showed one track's cover. A present-but-unreadable cover is treated
/// as different and replaced, so a corrupt cover can still be repaired.
///
/// Returns "" when the cover could not be written (the caller then records no
/// cover source). The `.covers` directory is created when missing and a
/// creation failure is not fatal on its own — the write decides.
std::string writeEmbeddedCover(const std::string& artworkBytes,
                               const std::string& audioPath);

/// `data:<mime>;base64,<...>` for a cover file, "" when it cannot be read
/// (FPBridge+Media.swift:12-28). MIME comes from the extension: `png` ->
/// image/png, `webp` -> image/webp, everything else (including jpg/jpeg) ->
/// image/jpeg, exactly like the Swift `getCover` handler.
std::string coverDataUrl(const std::string& coverPath);

/// Save a plugin-downloaded cover: base64 image -> validated JPEG at the
/// album's `<albumDir>/.covers/cover-<trackId>.jpg`, recorded with source
/// "plugin" (FPBridge+Media.swift:113-163).
///
/// Reply: `{"success":true,"coverPath":<abs>}` or `{"success":false}`
/// (no error message, exactly like the Swift handler).
///
/// Guards, in order: the track must exist with a `file_path`; the base64 text
/// is capped at 7 MiB BEFORE decoding (the Swift comment explains why: the
/// decoder allocates ~3/4 of the input length first), then the decoded image
/// at 5 MiB; the host image codec must accept the type (JPEG/PNG/WebP/HEIC in
/// the Swift version — the host owns that allowlist) and re-encodes it as JPEG
/// (the host owns the quality, WIC/ImageIO q0.85 today). The `.covers`
/// directory is created and the write is atomic, like writeEmbeddedCover();
/// the cover path goes through the path policy before anything is written.
Json saveCover(Library& library, const paths::LibraryPolicy& policy,
               int64_t trackId, const std::string& base64);

/// Re-apply the file's own tags/artwork/lyrics as the track baseline
/// (FPBridge+Tracks.swift:86-147).
///
/// Embedded tags replace whatever a plugin fetch or an earlier edit left
/// behind; embedded artwork replaces the stored cover (and clears it when the
/// file carries none); embedded lyrics are written into the host's
/// `<stem>.<id>.lrc` slot unless a `.lrc` already sits next to the audio, which
/// is a file baseline of its own.
///
/// Reply: `{"success":true,"meta_source":..,"cover_source":..|null,
/// "lyrics_source":..|null}` or `{"success":false,"error":".."}` where the
/// error is "track not found" (unknown id, no file_path, or a path outside the
/// library) or "unreadable audio file".
Json resetTrackFromFile(Library& library, const paths::LibraryPolicy& policy,
                        int64_t trackId);

/// Read the lyrics of a track for the renderer (FPBridge+Media.swift:31-60).
///
/// Order, exactly like the Swift handler: the DB-recorded `lrc_path` wins and
/// is never replaced by disk discovery, even when the recorded file is gone;
/// only when nothing is recorded does the sidecar next to the audio
/// (meta::findSidecarLrc, Metadata.swift:48-73) count, and then only when the
/// DB carries no source, as "sidecar". A path outside the library is never
/// read. The raw bytes are decoded by the host's text decoder (the encoding
/// chain UTF-8 -> GB18030 -> Shift_JIS -> EUC-KR -> Big5 lives there, see
/// fp/core.h); no decoder installed or an undecodable file means JSON null.
///
/// Reply: `{"content":<text>,"path":<abs>,"source":<string|null>}` or JSON
/// null ("source" is the recorded provenance vocabulary: "sidecar", "plugin",
/// "file", null when unknown).
Json getLrc(Library& library, const paths::LibraryPolicy& policy,
            int64_t trackId);

/// Write plugin/online lyrics into the track's `<stem>.<id>.lrc` slot and
/// record it with source "plugin" (FPBridge+Media.swift:70-87).
///
/// Reply: `{"success":true,"lrcPath":..}` or `{"success":false}`. Empty
/// content, an unknown track, a path outside the library or a failed write all
/// produce the failure shape.
Json saveLrcContent(Library& library, const paths::LibraryPolicy& policy,
                    int64_t trackId, const std::string& content);

/// Validate + record a sidecar path as the track's lyrics (source "sidecar"),
/// the port of the `setLrc` handler (FPBridge+Media.swift:62-68). Returns false
/// when the path is outside the library; the DB update result is returned as-is
/// (like the Swift handler, which does not pre-check the track id).
bool setLrcPath(Library& library, const paths::LibraryPolicy& policy,
                int64_t trackId, const std::string& lrcPath);

/// Clear the recorded lyrics reference (and its provenance source), the port of
/// `removeLrc` (FPBridge+Media.swift:93-95).
bool removeLrc(Library& library, int64_t trackId);

}  // namespace media
}  // namespace fp
