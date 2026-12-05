// FreePlayer fp_devhost — host-provided platform services.
//
// The portable core owns policy, not platform I/O. Anything platform-specific
// arrives through `fp_host_services` (fp/core.h): PCM decode, text decode, image
// transcode and the HTTP transport. A host installs only what it can implement;
// zeroed entries disable that feature, and the core degrades honestly (e.g. a
// track's LRC file is served only when the host can decode its bytes).
//
// The headless dev host installs exactly one service:
//
//   * text_decoder — UTF-8 passthrough with validation. The shipped macOS host
//     chains UTF-8 -> GB18030 -> Shift_JIS -> EUC-KR -> Big5 via CoreFoundation;
//     a dev host has no such dependency, so a file that is not valid UTF-8 is
//     rejected (the core then replies JSON null, same as an undecodable file on
//     a real host). This is what makes `getLrc` work for the smoke fixture and
//     for the app's own UTF-8 lyrics.
//
// Deliberately absent (documented limitations, not silent stubs):
//   * decoder     — no AVFoundation/Media Foundation: analyzeLoudness cannot
//                   measure anything and reports zero analyzed rows.
//   * image_codec — no ImageIO/WIC: saveCover returns its failure shape.
//   * http_client — a smoke run must never depend on the network: httpGetJson /
//                   httpGetBase64 report "http transport not available".
#pragma once

namespace devhost {

/// Install the dev host's platform services into the core. Call once after
/// fp_core_start() (the C ABI documents the service table as replaceable; the
/// core reads it lazily per call).
void installHostServices();

}  // namespace devhost
