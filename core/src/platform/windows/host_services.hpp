// FreePlayer Windows host — fp_host_services mechanisms.
//
// The portable core owns the *semantics* (BS.1770 metering and gating, LRC
// encoding order, cover validation policy, HTTP/SSRF policy); this file supplies
// the Windows mechanisms through fp_core_set_host_services():
//   • fp_decoder      — Media Foundation SourceReader -> interleaved float32 PCM;
//   • fp_text_decoder — MultiByteToWideChar encoding chain for .lrc files;
//   • fp_image_codec  — WIC decode + JPEG re-encode for plugin covers;
//   • fp_http_client  — WinHTTP GET (no redirects, no cookies, bounded body).
#pragma once

namespace fp {
namespace win {

/// Install (or reinstall) the host service table. Call after fp_core_start().
void InstallHostServices();

}  // namespace win
}  // namespace fp
